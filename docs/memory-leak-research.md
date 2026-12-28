# Does the Stream Deck plugin leak over long uptimes?

Research for TaskBoard issue #5, measured 2026-12-28. The findings describe the code as of commit
`f5fb989`, and `file:line` references in sections 1 and 2 are to that commit unless marked
"after the fix". The fix for leak A is part of this pull request.

## Verdict

**The plugin had a runaway request loop, and it is very likely the cause of the lag. It is fixed in
this pull request.**

Before the fix, whenever at least one **Scene Event** key was on the visible Stream Deck page, the
plugin and the Stream Deck app sent each other messages as fast as they could, forever, with
nothing happening on stream. With one such key the plugin's memory stayed flat but both processes
burned CPU and the app was asked to redraw the key non-stop. With two or more, the backlog also
grew without limit: in the test harness the plugin went from 37 MB to 724 MB of heap (1.8 GB RSS)
in 20 seconds.

The loop started when a Scene Event key appeared and stopped when the last one left the screen
(profile or page switch). That fits "sometimes after hours, sometimes after days, fine after a
restart": it depended on which page the deck was showing, not on uptime as such.

After the fix the same scenarios send no settings requests at all and the heap is flat
(section 3, "Leak A").

Apart from that loop, **no leak was found**: several hundred OBS reconnects, 3000 failed dials with
OBS closed, 400 appear/disappear cycles, 400 property-inspector cycles and 2000 state changes all
left heap, handles, timers and listener counts flat, before and after the fix.

Still open, both described below and not fixed here:

- a small, bounded leak while OBS is connected but frozen (leak B);
- a reconnect storm that is dormant today but appears if the SDK's message-identifier flag is
  switched on (leak E). That flag was meant to be a second guard for the fix; it is left out for
  this reason.

What this does **not** prove: the loop was reproduced, and the fix verified, against a stand-in
for the Stream Deck app, not the real app on the streaming PC. Section 6 is the check to run
there.

## 1. Long-lived resources the plugin creates

Paths are relative to `mount-olympus-system-integration/`.

| # | Resource | Where created | Released? |
|---|---|---|---|
| 1 | WebSocket to the Stream Deck app (one) | `src/plugin.ts:43` (`streamDeck.connect()`, SDK `connection.js`) | Never, by design: it lives as long as the process. Created once; the SDK guards against a second. |
| 2 | `OBSWebSocket` client object (one) | `src/services/obs.ts:20` | Never; one instance per process. |
| 3 | TCP/WebSocket to OBS, a new one per dial | `src/services/obs.ts:130` (`socket.connect`) | Yes. `obs-websocket-js` closes any previous socket at the start of `connect()`, and on close its `cleanup()` nulls the socket's handlers and drops it. Measured: handle count returns to baseline after every cycle. |
| 4 | Reconnect timer, 5 s `setTimeout` | `src/services/obs.ts:158` | Yes. Single-slot: `scheduleReconnect` refuses to arm while one is pending (`obs.ts:154`), the callback clears the slot (`obs.ts:159`), `clearTimer` cancels it on a settings change (`obs.ts:96`, `165`). Measured: never more than 1 pending. |
| 5 | Liveness timer, 2 s `setInterval` | `src/services/deck.ts:50` | Never cleared, but created exactly once in `Deck.start()`, which runs once (`plugin.ts:44`). Measured: always exactly 1. |
| 6 | Listeners on the OBS client: `CustomEvent`, `ConnectionClosed`, `ConnectionError` | `src/services/obs.ts:33`, `44`, `45` | Never removed, registered once in the constructor. Not per connection. |
| 7 | `obs-websocket-js` internal one-shot listeners (`ConnectionOpened`, `Hello`, `Identified`, `ConnectionClosed`, `ConnectionError`, and one `res:<id>` per request) | inside `socket.connect` (`obs.ts:130`) and `socket.call` (`obs.ts:111`) | Removed when their event fires, and all of them by `removeAllListeners()` when the socket closes. **Not released while the socket stays open and no answer comes** — see leak B. |
| 8 | `ObsBus.listeners` / `statusListeners` sets | `src/services/obs.ts:21-22`, filled at `deck.ts:46-47` | Never removed; one entry each, added once. |
| 9 | `Deck.changeListeners` set | `src/services/deck.ts:31`, filled at `plugin.ts:28` and `propertyInspector.ts:56` | Never removed; two entries, added once at start-up. |
| 10 | SDK listeners for the five actions (one per handler each action defines) | `src/plugin.ts:19-23` (`registerAction`) | Never removed; registered once. Nothing is registered per key or per `willAppear`. |
| 11 | SDK listeners: global settings, `sendToPlugin`, PI appear | `src/plugin.ts:39`, `src/services/propertyInspector.ts:35`, `46` | Never removed; registered once. |
| 12 | One-shot SDK listener per settings read | `getGlobalSettings` (`src/services/settings.ts:33`, called from `obs.ts:124`, `deck.ts:44`, `settings.ts:58`); `getSettings` (`src/actions/scene-event.ts:64`, removed by the fix) | Removed when the reply arrives; `getSettings` also has a 15 s timeout that removes it. Measured: SDK listener count constant (26-27). |
| 12a | Added by the fix: `SceneEvent.eventNames`, a map of visible Scene Event key → its event name | `src/actions/scene-event.ts:32` (after the fix) | Entry set on `willAppear` (`:36`) and on a settings edit (`:47`), deleted on `willDisappear` (`:42`). Bounded by the number of keys on screen. |
| 13 | SDK action store (map keyed by key context) | SDK, filled on `willAppear` | Entry deleted on `willDisappear`. Measured with 200 cycles of never-repeated contexts: no growth. |
| 14 | Cached state: `lastState`, `vocab`, `lastSignature` | `src/services/deck.ts:34-39` | Single slots, overwritten, not appended. `vocab` is also written to global settings (`settings.ts:57-60`), again overwriting. |
| 15 | `StageButton.paintRun`, `Deck.nextId` counters | `src/actions/stage-button.ts:26`, `src/services/deck.ts:33` | Plain numbers. |
| 16 | Log file | SDK `FileTarget`, level set at `src/plugin.ts:11` | No open stream: each line opens, appends and closes the file. Rotated at 50 MB, 10 files kept, so at most ~500 MB on disk. A new file is started on every plugin start. |

The plugin never calls `setImage`; keys change through `setTitle` (short text) and `setState`
(an index). There are no base64 payloads anywhere.

## 2. Suspected leaks

### A. Scene Event repaint loop — confirmed in the harness, fixed in this pull request

`src/actions/scene-event.ts:29-31` and `:64` (before the fix).

1. A Scene Event key appears → `onWillAppear` → `paint()` (`scene-event.ts:23-26`).
2. `paint()` asks the Stream Deck app for each Scene Event key's settings: `a.getSettings()` (`:64`).
3. The app answers with a `didReceiveSettings` event. That is the same event it sends when the
   user edits the key in the property inspector, and SDK 2.1.2 delivers it to
   `onDidReceiveSettings` either way (the SDK only tells the two apart when
   `streamDeck.settings.useExperimentalMessageIdentifiers` is switched on; it is off by default and
   the plugin does not switch it on).
4. `onDidReceiveSettings` calls `paint()` (`:29-31`). Back to step 2.

Every lap also sends a `setTitle` and a `setState` (`:68-73`). Nothing ends it except the key
leaving the screen. OBS does not need to be running.

With two or more Scene Event keys every reply starts a paint that sends one request *per key*, so
requests outnumber replies and the queue grows until something gives.

This is the same shape as the global-settings loop already fixed in `obs.ts:78-93` (the comment
there describes "~400 round-trips/second ... which is what made the app lag"); the per-key variant
was missed.

The steps above describe the code before the fix; what changed is in section 5 and the
before/after numbers are in section 3.

### B. Unanswered OBS requests pile up while OBS is frozen — confirmed, minor

`src/services/deck.ts:242-243` → `src/services/obs.ts:111`.

While OBS is connected but the controls page is silent, `checkStale` sends a `ping` every 2 s and
does not wait for it. Each call registers a one-shot listener for its reply. If OBS accepts the
socket but stops answering (frozen, modal dialog, shutting down slowly), those listeners and their
promises stay until the socket closes. Measured: +1 listener and about 1.9 KB of heap per ping,
all freed the moment the socket closes. A full day of a frozen-but-connected OBS would cost about
80 MB in the plugin. Real, bounded, and not a plausible cause of a laggy PC.

### C. Reconnect loop while OBS is closed — unlikely (measured clean)

`src/services/obs.ts:119-163`. One dial every 5 s. 3000 consecutive failed dials: handles,
timers and listeners constant, heap settles after the first few hundred (table in section 3).
Each dial does read the global settings from the Stream Deck app (`obs.ts:124`), so the app sees
one small request every 5 s all day. Wasteful, not a leak.

### D. OBS connect/disconnect churn — unlikely (measured clean)

300 cycles, clean closes and killed sockets alternating: no growth in anything.

### E. Reconnect storm after editing the OBS URL/password — dormant today, confirmed once the SDK's message-identifier flag is on

`src/services/obs.ts:78-103`, with `:145-151` and `:153-163`.

1. The OBS URL or password is edited in a property inspector while OBS is connected.
2. `applyConnection` cancels the reconnect timer (`obs.ts:96`), then disconnects (`:98`). The
   disconnect raises `ConnectionClosed`, whose handler arms a **new** 5 s reconnect timer
   (`:44` → `:150`).
3. `applyConnection` dials straight away (`:102`) and connects, with that timer still pending.
4. Five seconds later the timer dials again. `obs-websocket-js` closes the healthy connection
   first, which arms the next timer. This repeats every 5 s for as long as OBS stays up.

Today this does not happen, by accident: the dial in step 3 reads the global settings
(`obs.ts:124`), the reply re-enters `applyConnection` before the new target is recorded, and that
second pass aborts the first dial and leaves exactly one timer chain behind. Measured: one extra
OBS session after an edit, then stable for 25 minutes of plugin time.

Setting `streamDeck.settings.useExperimentalMessageIdentifiers = true` removes that accident,
because the SDK then stops delivering replies to the plugin's own reads. Measured with the flag on:
**291 OBS sessions in the 25 minutes after one edit** (one every 5 s), each one flipping every key
to offline and back. No memory growth in the plugin, but constant churn for OBS and the Stream
Deck app. This is why the flag is not enabled (section 5).

### F. Listeners added per `willAppear` / PI open — unlikely (none exist, measured clean)

No listener is registered outside start-up. 400 appear/disappear and 400 PI cycles: listener
counts constant.

### G. Key updates at a high rate during normal use — unlikely

Repaints are gated on an actual change (`deck.ts:268-282`). An idle live stream produced **zero**
messages to the Stream Deck app in 10 minutes. A real change costs one `setTitle` + one `setState`
per visible key (about 12 small messages for 6 keys). Before the fix this held only while no Scene
Event key was visible; see A.

### H. Logging — unlikely

Log level is `debug` (`plugin.ts:11`). That adds one ~110-byte `repaint` line per real change and
~360 bytes per OBS reconnect; the "OBS unreachable" line is written once per outage, not per dial.
The loop in A wrote nothing to the log. Files are rotated (row 16).

### I. Requests to OBS at a high rate — unlikely

At most one `BroadcastCustomEvent` every 2 s (the ping), and only while OBS is up and the controls
page is silent. With the page alive: 2 requests in 10 minutes.

## 3. Measurements

### How they were taken

The harness runs the **built bundle** (`bin/plugin.js`, minified, exactly what ships) as a child
process the way Stream Deck starts it, against a stub Stream Deck app and a stub OBS (with a
simulated controls page). A preload script samples the process on request: five forced GCs, then
`process.memoryUsage()`, active handles, pending timers and `node:events` listener counts.
Listeners inside the bundle (the OBS client's and the SDK connection's) are counted from heap
snapshots in a second run, because writing a snapshot permanently inflates RSS.

```
cd mount-olympus-system-integration
npm ci
npm run build
node scripts/leak-harness/run.mjs                # all scenarios below except the last three
node scripts/leak-harness/run.mjs --snapshots obs-down obs-flap appear-disappear pi-open-close state-churn obs-hung settings-edit scene-event-1
node scripts/leak-harness/run.mjs obs-down-long  # ~1 min
node scripts/leak-harness/run.mjs soak-obs-down  # 10 min, real time
node scripts/leak-harness/run.mjs soak-live      # 10 min, real time
node scripts/leak-harness/run.mjs --list
```

Run on Node v25.1.0, macOS arm64. Scenarios marked x50 run with time compressed 50-fold inside
the plugin process (timer delays divided by 50, `Date.now()` 50 times faster) so that 5-second
reconnects fit in a test; the two soaks and the Scene Event runs use real time.

"Handles" below always includes 1 harness pipe and 1 Stream Deck socket (plus stdio); 3 means OBS
disconnected, 4 means connected. "ee3" is the listener count on the OBS client, "SDK" on the
Stream Deck connection.

### Clean scenarios

| Scenario | Cycles (first → last sample) | Heap used | RSS | Handles | Pending timeouts / intervals | node listeners | ee3 | SDK |
|---|---|---|---|---|---|---|---|---|
| OBS closed, failed dials (x50) | 60 → 660 | 8439 → 9031 KB | 62.2 → 61.7 MB | 3 → 3 | 1/1 → 1/1 | 28 → 28 | 3 → 3 | 27 → 27 |
| same, longer (x50, = 4 h 10 min) | 60 → 3060 | 8439 → 9190 KB (9139 at 660, then flat) | 66.3 → 64.4 MB | 3 → 3 | 1/1 → 1/1 | 28 → 28 | – | – |
| OBS connect/disconnect (x50) | 30 → 330 | 8822 → 9283 KB | 72.9 → 65.7 MB | 3 → 3 | 1/1 → 1/1 | 37 → 28 | 3 → 3 | 27 → 27 |
| 6 keys appear/disappear (x50) | 40 → 440 | 8222 → 8403 KB | 71.3 → 75.9 MB | 4 → 4 | 0/1 → 0/1 | 43 → 43 | 5 → 5 | 26 → 26 |
| PI open / datasource / close (x50) | 40 → 440 | 8163 → 8418 KB | 69.5 → 68.4 MB | 4 → 4 | 0/1 → 0/1 | 43 → 43 | 5 → 5 | 26 → 26 |
| State changes from controls page (x50) | 200 → 2200 | 8259 → 8562 KB (flat from 1200) | 72.6 → 86.0 MB | 4 → 4 | 0/1 → 0/1 | 43 → 43 | 5 → 5 | 26 → 27 |
| Settings edit, then 25 min (x50) | – | 8069 → 8527 KB | 64.6 → 61.5 MB | 4 → 4 | 0/1 → 0/1 | 43 → 43 | 5 → 5 | 26 → 26 |
| Real time 10 min, OBS closed | min 1 → min 10 | 8338 → 8537 KB | 56.3 → 55.1 MB | 3 → 3 | 1/1 → 1/1 | 28 → 28 | – | – |
| Real time 10 min, live stream idle | min 1 → min 10 | 8061 → 8116 KB | 56.3 → 53.0 MB | 4 → 4 | 0/1 → 0/1 | 43 → 43 | – | – |

Notes on the two rows that are not perfectly flat:

- Heap rises by a few hundred KB early in every run and then stops (the 3000-dial run gained
  700 KB in the first 600 dials and 51 KB in the next 2400). That is a warming-up runtime, not a
  leak. In the snapshot runs no object type grew by 20 or more instances in any clean scenario.
- RSS in the state-churn run went 72.6 → 79.1 → 86.0 MB while heap stayed flat at 8.56 MB. That
  run pushed ~27 000 messages through in a few seconds; the rise was not seen in any other
  scenario and was not chased further. Listed under "not tested".

Traffic the plugin generated in these runs:

| Situation | Messages to the Stream Deck app | Requests to OBS | Log growth |
|---|---|---|---|
| OBS closed, idle (real time) | 0.2 /s (one settings read per dial) | none | none (one line per outage) |
| Live stream, nothing changing (real time) | 0 in 10 min | 2 in 10 min | none |
| One real state change, 6 keys | ~12 | 0 | ~110 bytes |
| One OBS reconnect, 6 keys | ~17 | under 1 | ~360 bytes |
| OBS up, controls page closed | 0 | 0.5 /s (ping) | none |

### Leak A: Scene Event keys, real time, OBS closed, nothing happening — before and after the fix

```
node scripts/leak-harness/run.mjs scene-event-1 scene-event-2 scene-event-edit
```

One Scene Event key:

| | before the fix (`f5fb989`) | after the fix |
|---|---|---|
| `getSettings` sent in ~20 s | 327 681 | 0 |
| All messages to the Stream Deck app in ~20 s | 983 047 (~54 000 /s) | 8 (register, 5 reconnect settings reads, 1 `setTitle`, 1 `setState`) |
| Heap used at 2 s → 10 s → 20 s | 8.7 → 7.4 → 7.4 MB | 7.9 → 8.0 → 8.0 MB |
| RSS at 2 s → 10 s → 20 s | 114 → 181 → 82 MB | 60.5 → 61.1 → 61.2 MB |
| Pending timeouts | 2 | 1 (the reconnect timer) |

Two Scene Event keys:

| | before the fix (`f5fb989`) | after the fix |
|---|---|---|
| `getSettings` sent in ~20 s | 1 028 256 | 0 |
| All messages to the Stream Deck app in ~20 s | 3 084 117 (~146 000 /s) | 14 |
| Heap used at 2 s → 10 s → 20 s | 36.8 → 413.3 → 723.8 MB | 7.9 → 8.0 → 8.0 MB |
| RSS at 2 s → 10 s → 20 s | 210 → 1307 → 1808 MB | 60.9 → 61.6 → 61.7 MB |
| Pending timeouts | 397 → 281 → 528 | 1 |

Handles and listener counts were unchanged in every run.

The "before" rates are an upper bound: the stub answers instantly, the real app will be slower.
The loop itself did not depend on the stub's speed, only on the app answering `getSettings`, which
it must.

Editing still works after the fix (`scene-event-edit`): 300 changes of a key's event in its
property inspector, each one checked to repaint the key with the new name; 0 `getSettings` sent,
one `setTitle` + one `setState` per edit, heap 8070 → 8242 KB, handles and listeners constant.

All clean scenarios were re-run on the fixed build with the same outcome as in the table above
(for example: OBS closed 8441 → 9032 KB, OBS connect/disconnect 8774 → 9306 KB, appear/disappear
8230 → 8426 KB, PI cycles 8169 → 8419 KB, state changes 8261 → 8561 KB, settings edit 2 OBS
sessions in total; handles, timers and listeners identical to the first run).

### Leak B: OBS connected but not answering (x50)

| | after 100 pings | after 600 | after 1100 | after OBS closed |
|---|---|---|---|---|
| Heap used | 8178 KB | 9209 KB | 10 086 KB | 8294 KB |
| ee3 listeners on the OBS client | 105 | 605 | 1106 | 3 |
| Handles | 4 | 4 | 4 | 3 |

## 4. What was not tested

- Whether the message-identifier flag on its own would have stopped loop A (it was only run
  together with the map fix).
- The real Stream Deck app, real OBS, Windows, and the Node 24 runtime Stream Deck ships. Whether
  the Stream Deck app itself grows or only burns CPU under loop A is unknown.
- Real uptimes of days. The longest real-time runs were 10 minutes; the rest used compressed time.
- PC sleep/resume, network drops that leave a half-open socket, a wrong OBS password.
- Several Stream Deck devices, keys inside multi-actions, more than six keys.
- The property inspector pages themselves (they run inside the Stream Deck app, not the plugin).
- The RSS rise in the state-churn run (above).
- The other end of the bus: the controls page in the browser and what OBS does with the events.

## 5. Fixes

**A — implemented in this pull request.** `paint()` no longer reads settings from the Stream Deck
app. `SceneEvent` keeps each visible key's `eventName` in a map
(`src/actions/scene-event.ts:32`), filled from the settings that `willAppear` and
`didReceiveSettings` events already carry and emptied on `willDisappear`. Nothing `paint()` sends
produces a `didReceiveSettings` reply any more, and every repaint is one request per key cheaper.
Picking another event in the property inspector still repaints the key.

**A, second guard — tried and deliberately left out.** The plan was to also set
`streamDeck.settings.useExperimentalMessageIdentifiers = true` after connecting. The flag exists
in the installed SDK (2.1.2) and does what it says, but switching it on wakes leak E: one edit of
the OBS URL or password while connected then causes a reconnect every 5 s (291 OBS sessions in 25
minutes in the harness, against 2 without the flag). Curing that means changing
`ObsBus.applyConnection`, which is outside this change. `src/plugin.ts` carries a comment saying
why the flag is off. Recommended order for a follow-up: fix E first, then enable the flag.

**E — not implemented.** In `applyConnection`, make the deliberate disconnect not arm a reconnect
timer (or cancel the timer again after the disconnect and before dialling), so one edit means one
dial. Verify with `node scripts/leak-harness/run.mjs settings-edit` with the flag on: the OBS
session count must stay at 2.

**B — not implemented.** Give the liveness ping a timeout, or skip a ping while the previous one is
unanswered, and after a few unanswered pings close the socket so the normal reconnect path takes
over. That also turns a frozen OBS into a visible "offline" key instead of a silently dead
connection.

**Worth doing alongside, not leaks, not implemented:** remember the connection settings instead
of re-reading them from the Stream Deck app on every 5-second dial (`obs.ts:124`); drop the log
level from `debug` to `info` for the shipped build.

## 6. Confirming the fix on the streaming PC

Five minutes, no tools beyond Task Manager. OBS can be closed.

1. Install the build from this pull request (`update-plugin.bat` once it is merged and built) and
   start Stream Deck.
2. Open Task Manager → Details. Right-click a column header → Select columns → add **CPU**,
   **Memory (private working set)** and **Command line**.
3. Find `StreamDeck.exe` and the plugin's Node process: the row whose command line contains
   `com.saloeater.mount-olympus-system-integration`.
4. Switch the Stream Deck to the page with your Scene Event keys and leave it there for two
   minutes without pressing anything.
5. **Pass:** CPU of both processes stays near 0 % and their memory does not climb.
   **Fail:** either process sits at a steady CPU load for as long as that page is showing and
   drops when you switch to a page without Scene Event keys. That would mean the loop is still
   there; report it with the plugin version shown in the Stream Deck app.
6. Change one Scene Event key's event in its settings pane and check the key shows the new name.

To see the old behaviour for comparison, do step 4 with the previous plugin version: with one
Scene Event key expect a steady CPU load on both processes; with two or more, show the page for
one minute only and expect their memory to climb.

If the fixed build passes but the PC still gets laggy over the following days, the plugin as
tested here is not the cause. Then measure: after a fresh start of everything, and again when the
lag is back, write down CPU, private working set and handle count for `StreamDeck.exe`, the
plugin's Node process, `obs64.exe`, and the browser that holds the controls page. The one whose
numbers have grown is where to look next. This PowerShell line prints them:

```
Get-Process StreamDeck, node*, obs64, chrome, msedge -ErrorAction SilentlyContinue | Sort-Object WS -Descending | Format-Table Name, Id, CPU, @{n='PrivateMB';e={[int]($_.PrivateMemorySize64/1MB)}}, HandleCount
```

## About the harness

`mount-olympus-system-integration/scripts/leak-harness/` (`run.mjs`, `stubs.mjs`, `probe.mjs`).
It reads the bundle from `bin/` and copies it to a temporary folder to run it; the harness itself
changes nothing in `src/`, the build, the manifest or `package.json`, and is not part of the zip the release
workflow packages. It uses the `ws` package that is already installed as a dependency of the
Stream Deck SDK. Because the release workflow triggers on any change under
`mount-olympus-system-integration/`, merging this pull request publishes a new plugin build, this time
with the fix for leak A in it.
