# Does the Stream Deck plugin leak over long uptimes?

Research for TaskBoard issue #5. Code as of commit `f5fb989`; measured 2026-12-28.

## Verdict

**The plugin has a runaway request loop, and it is very likely the cause of the lag.**

Whenever at least one **Scene Event** key is on the visible Stream Deck page, the plugin and the
Stream Deck app send each other messages as fast as they can, forever, with nothing happening on
stream. With one such key the plugin's memory stays flat but both processes burn CPU and the app
is asked to redraw the key non-stop. With two or more, the backlog also grows without limit: in the
test harness the plugin went from 37 MB to 724 MB of heap (1.8 GB RSS) in 20 seconds.

The loop starts when a Scene Event key appears and stops when the last one leaves the screen
(profile or page switch). That fits "sometimes after hours, sometimes after days, fine after a
restart": it depends on which page the deck is showing, not on uptime as such.

Apart from that loop, **no leak was found**: several hundred OBS reconnects, 3000 failed dials with
OBS closed, 400 appear/disappear cycles, 400 property-inspector cycles and 2000 state changes all
left heap, handles, timers and listener counts flat.

One smaller, bounded leak is confirmed (unanswered OBS requests while OBS is frozen); it is not
enough to explain the report.

What this does **not** prove: the loop was reproduced against a stand-in for the Stream Deck app,
not the real app on the streaming PC. The plugin side of it is certain from the code; how fast the
real app answers, and how badly it copes, has to be confirmed on the machine. Section 6 says how,
in about five minutes.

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
| 12 | One-shot SDK listener per settings read | `getGlobalSettings` (`src/services/settings.ts:33`, called from `obs.ts:124`, `deck.ts:44`, `settings.ts:58`); `getSettings` (`src/actions/scene-event.ts:64`) | Removed when the reply arrives; `getSettings` also has a 15 s timeout that removes it. Measured: SDK listener count constant (26-27). |
| 13 | SDK action store (map keyed by key context) | SDK, filled on `willAppear` | Entry deleted on `willDisappear`. Measured with 200 cycles of never-repeated contexts: no growth. |
| 14 | Cached state: `lastState`, `vocab`, `lastSignature` | `src/services/deck.ts:34-39` | Single slots, overwritten, not appended. `vocab` is also written to global settings (`settings.ts:57-60`), again overwriting. |
| 15 | `StageButton.paintRun`, `Deck.nextId` counters | `src/actions/stage-button.ts:26`, `src/services/deck.ts:33` | Plain numbers. |
| 16 | Log file | SDK `FileTarget`, level set at `src/plugin.ts:11` | No open stream: each line opens, appends and closes the file. Rotated at 50 MB, 10 files kept, so at most ~500 MB on disk. A new file is started on every plugin start. |

The plugin never calls `setImage`; keys change through `setTitle` (short text) and `setState`
(an index). There are no base64 payloads anywhere.

## 2. Suspected leaks

### A. Scene Event repaint loop — confirmed in the harness, to be confirmed on the PC

`src/actions/scene-event.ts:29-31` and `:64`.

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

### E. Reconnect storm after editing the OBS URL/password — unlikely (not reproduced)

`src/services/obs.ts:78-103`. Reading the code suggested that `applyConnection` could leave a
stray reconnect timer that tears down a healthy connection every 5 s. It does not happen: after an
edit the plugin dials twice in a row (the settings read inside `tryConnect` re-triggers
`applyConnection` once, hence two "obs target changed" log lines), then stays on one connection.
25 minutes of plugin time after the edit: one extra OBS session in total.

### F. Listeners added per `willAppear` / PI open — unlikely (none exist, measured clean)

No listener is registered outside start-up. 400 appear/disappear and 400 PI cycles: listener
counts constant.

### G. Key updates at a high rate during normal use — unlikely

Repaints are gated on an actual change (`deck.ts:268-282`). An idle live stream produced **zero**
messages to the Stream Deck app in 10 minutes. A real change costs one `setTitle` + one `setState`
per visible key (about 12 small messages for 6 keys). This holds only while no Scene Event key is
visible; see A.

### H. Logging — unlikely

Log level is `debug` (`plugin.ts:11`). That adds one ~110-byte `repaint` line per real change and
~360 bytes per OBS reconnect; the "OBS unreachable" line is written once per outage, not per dial.
The loop in A writes nothing to the log. Files are rotated (row 16).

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

### Leak A: Scene Event keys, real time, OBS closed, nothing happening

| | 1 Scene Event key | 2 Scene Event keys |
|---|---|---|
| `getSettings` sent in ~20 s | 327 681 | 1 028 256 |
| All messages to the Stream Deck app, average | ~54 000 /s | ~146 000 /s |
| Heap used at 2 s → 10 s → 20 s | 8.7 → 7.4 → 7.4 MB | 36.8 → 413.3 → 723.8 MB |
| RSS at 2 s → 10 s → 20 s | 114 → 181 → 82 MB | 210 → 1307 → 1808 MB |
| Pending `getSettings` timeouts | 2 | 397 → 281 → 528 |
| Handles, listeners | unchanged | unchanged |

For comparison, the same plugin with six other keys and no Scene Event key sent 138 messages in
10 minutes.

The rates are an upper bound: the stub answers instantly, the real app will be slower. The loop
itself does not depend on the stub's speed, only on the app answering `getSettings`, which it must.

### Leak B: OBS connected but not answering (x50)

| | after 100 pings | after 600 | after 1100 | after OBS closed |
|---|---|---|---|---|
| Heap used | 8178 KB | 9209 KB | 10 086 KB | 8294 KB |
| ee3 listeners on the OBS client | 105 | 605 | 1106 | 3 |
| Handles | 4 | 4 | 4 | 3 |

## 4. What was not tested

- The real Stream Deck app, real OBS, Windows, and the Node 24 runtime Stream Deck ships. Whether
  the Stream Deck app itself grows or only burns CPU under loop A is unknown.
- Real uptimes of days. The longest real-time runs were 10 minutes; the rest used compressed time.
- PC sleep/resume, network drops that leave a half-open socket, a wrong OBS password.
- Several Stream Deck devices, keys inside multi-actions, more than six keys.
- The property inspector pages themselves (they run inside the Stream Deck app, not the plugin).
- The RSS rise in the state-churn run (above).
- The other end of the bus: the controls page in the browser and what OBS does with the events.

## 5. Recommended fixes

**A (do this one).** Stop reading settings inside `paint()`. Keep each Scene Event key's
`eventName` in a small map filled from the `settings` already carried by `willAppear` and
`didReceiveSettings` events and emptied on `willDisappear`; `paint()` then needs no round-trip at
all, which also removes a request per key from every legitimate repaint. As a second guard, set
`streamDeck.settings.useExperimentalMessageIdentifiers = true` after connecting (the manifest
already requires Stream Deck 7.1, which is what that flag needs) so replies to the plugin's own
reads never reach `onDidReceiveSettings`.

**B.** Give the liveness ping a timeout, or skip a ping while the previous one is unanswered, and
after a few unanswered pings close the socket so the normal reconnect path takes over. That also
turns a frozen OBS into a visible "offline" key instead of a silently dead connection.

**Worth doing alongside, not leaks:** remember the connection settings instead of re-reading them
from the Stream Deck app on every 5-second dial (`obs.ts:124`); make `applyConnection` dial once
per edit instead of twice; drop the log level from `debug` to `info` for the shipped build.

## 6. Confirming it on the streaming PC

Five minutes, no tools beyond Task Manager. OBS can be closed.

1. Open Task Manager → Details. Right-click a column header → Select columns → add **CPU**,
   **Memory (private working set)**, **Handles** and **Command line**.
2. Find `StreamDeck.exe` and the plugin's Node process: the row whose command line contains
   `com.saloeater.mount-olympus-system-integration`.
3. Switch the Stream Deck to a page that has **no** Scene Event key. Wait a minute. Note CPU and
   memory of both processes. Expected: both near 0 % CPU.
4. Switch to a page that shows **one** Scene Event key. Watch for a minute. If the diagnosis is
   right, CPU of both processes jumps and stays up for as long as that page is showing, and drops
   back within seconds of switching away.
5. If your usual page has **two or more** Scene Event keys, show it for one minute only and watch
   the memory of both processes; expect it to climb steadily. Switch away afterwards.

If step 4 shows nothing, loop A is not what is happening on this PC, and the plugin as tested here
is not the cause. In that case measure instead: after a fresh start of everything, and again after
a day (or when the lag is back), write down CPU, private working set and handle count for
`StreamDeck.exe`, the plugin's Node process, `obs64.exe`, and the browser that holds the controls
page. The one whose numbers have grown is where to look next. This PowerShell line prints them:

```
Get-Process StreamDeck, node*, obs64, chrome, msedge -ErrorAction SilentlyContinue | Sort-Object WS -Descending | Format-Table Name, Id, CPU, @{n='PrivateMB';e={[int]($_.PrivateMemorySize64/1MB)}}, HandleCount
```

## About the harness

`mount-olympus-system-integration/scripts/leak-harness/` (`run.mjs`, `stubs.mjs`, `probe.mjs`).
It reads the bundle from `bin/` and copies it to a temporary folder to run it; it changes nothing
in `src/`, the build, the manifest or `package.json`, and is not part of the zip the release
workflow packages. It uses the `ws` package that is already installed as a dependency of the
Stream Deck SDK. Because the release workflow triggers on any change under
`mount-olympus-system-integration/`, merging these scripts will publish a rebuilt (identical)
plugin.
