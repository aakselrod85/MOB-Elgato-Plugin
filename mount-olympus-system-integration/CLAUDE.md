# Mount Olympus Stream Deck Plugin — API reference notes

Distilled 2026-08-26 from the vendored type definitions and the official docs, so this is not
re-derived every session. **The `.d.ts` files on disk are the spec** — prefer them over anything
written here or on the web when the two disagree.

## Where the authoritative knowledge lives (all local)

| What | Path |
|---|---|
| Stream Deck SDK v2.1.2 — full typed surface (54 `.d.ts`, ~2 300 lines) | `node_modules/@elgato/streamdeck/dist/**/*.d.ts` |
| Every outbound command | `node_modules/@elgato/streamdeck/dist/api/command.d.ts` |
| Every inbound event payload | `node_modules/@elgato/streamdeck/dist/api/events/*.d.ts` |
| Public plugin API (`streamDeck.*`) | `node_modules/@elgato/streamdeck/dist/plugin/index.d.ts` |
| `manifest.json` JSON Schema — authoritative field list | `node_modules/@elgato/schemas/streamdeck/plugins/manifest.json` |
| SD+ dial layout schema | `node_modules/@elgato/schemas/streamdeck/plugins/layout.json` |
| obs-websocket protocol, fully typed (3 294 lines) | `../../Whatnot-Frontend/node_modules/obs-websocket-js/dist/types.d.ts` |
| Working OBS client to port from | `../../Whatnot-Frontend/src/app/entity/my_obs_websocket.ts` |

## Stream Deck SDK v2 essentials

**Entry point.** Register every action *before* `streamDeck.connect()`:

```ts
import streamDeck from "@elgato/streamdeck";
streamDeck.logger.setLevel("trace");
streamDeck.actions.registerAction(new NextStage());
streamDeck.connect();
```

**Action shape.** One class per action, `@action({ UUID })` must match a `UUID` in the manifest's
`Actions[]`, reverse-DNS prefixed by the plugin UUID. Never change a published UUID — it silently
removes the action from users' profiles.

```ts
@action({ UUID: "com.saloeater.mount-olympus-system-integration.next-stage" })
export class NextStage extends SingletonAction<Settings> {
  override onWillAppear(ev: WillAppearEvent<Settings>) { ... }
  override async onKeyDown(ev: KeyDownEvent<Settings>) { ... }
}
```

`SingletonAction` is one instance serving **every** placement of that action on every device;
`ev.action` identifies the specific key. Lifecycle order: `onWillAppear` → `onKeyDown`/`onKeyUp` →
`onWillDisappear`; plus `onDidReceiveSettings`, `onPropertyInspectorDidAppear`/`DidDisappear`.

**Pushing state onto keys from background work** (this is what makes a plugin better than a web
page — the key can display live state):

```ts
streamDeck.actions.forEach((a) => a.setTitle("selling"));   // async iterator over visible actions
// or, per action class:
this.actions.forEach(...)
```

Key methods on a `KeyAction`: `setTitle`, `setImage` (path or base64 data URI), `setState(n)`
(index into manifest `States[]`), `showOk()`, `showAlert()`, `setSettings`, `getSettings`,
`sendToPropertyInspector`.

**Settings.** Two scopes, both JSON:
- *Action settings* — per key placement. `ev.action.getSettings()` / `setSettings()`. Stored plain
  text, travels in profile exports.
- *Global settings* — plugin-wide, encrypted on disk. `streamDeck.settings.getGlobalSettings<T>()` /
  `setGlobalSettings()`, plus `onDidReceiveGlobalSettings`. **Connection config belongs here**
  (backend host, channel id, OBS url/password) so it is entered once, not per key.

Writing settings from either side notifies the other; the PI and the plugin are separate processes
with separate WebSockets to the Stream Deck app.

## Property Inspector

Declared per action via `"PropertyInspectorPath": "ui/<name>.html"` (or plugin-level as a fallback).
The template loads `sdpi-components` from a CDN — **vendor it locally** (`ui/sdpi-components.js`)
before shipping; a PI that needs the internet to render is a liability mid-stream.

Components (`https://sdpi-components.dev/docs/components`): `sdpi-item` (the label wrapper),
`sdpi-textfield`, `sdpi-password`, `sdpi-select`, `sdpi-checkbox`, `sdpi-checkbox-list`,
`sdpi-radio`, `sdpi-range`, `sdpi-textarea`, `sdpi-button`, `sdpi-color`, `sdpi-file`,
`sdpi-calendar`, `sdpi-delegate`.

Binding attributes (shared by all inputs):

| Attribute | Effect |
|---|---|
| `setting="foo.bar"` | Persists to action settings at that dot path |
| `global` | Persist to **global** settings instead |
| `default="x"` | Value when nothing is persisted yet |
| `value-type="string\|number\|boolean"` | Coercion; default `string` |
| `datasource="myRoute"` | Populate options from the plugin (below) |
| `show-refresh` | Adds a refresh button beside the input |
| `loading="…"` | Placeholder text while the datasource resolves |
| `hot-reload` | Re-read options whenever the plugin pushes to the PI |

**Datasource round-trip** — how a `<sdpi-select>` gets its options from the plugin:

1. PI sends `sendToPlugin` with `{ event: "<datasource name>" }`.
2. Plugin handles it and replies to that action's PI:

```ts
streamDeck.ui.onSendToPlugin<{ event: string }>(async (ev) => {
  if (ev.payload.event !== "getStages") return;
  await streamDeck.ui.sendToPropertyInspector({
    event: "getStages",
    items: [{ label: "Selling", value: "selling" }, { label: "Results", value: "results" }],
  });
});
```

**`sendToPropertyInspector` lives on `streamDeck.ui`, not on `ev.action`** — verified in
`dist/plugin/ui.d.ts:47`; the doc comment in `dist/plugin/actions/singleton-action.d.ts:73` that
says `Action.sendToPropertyInspector` is stale for v2.1.2. It delivers only while that action's PI is
visible, so also push on `streamDeck.ui.onDidAppear` (and read `streamDeck.ui.action` to know whose
PI is open). A `<sdpi-select hot-reload>` re-reads whatever is pushed later, which is what makes an
asynchronously-fetched option list work.

Verified against the vendored bundle (sdpi-components **v4.0.1**), not just the docs:

- The PI sends `{ event: "<datasource>" }`, plus `isRefresh: true` on a refresh.
- The reply is matched **only** on `payload.event === <datasource>`, and options are read from
  `payload.items`. `datasource_id` is *not* used in v4 — ignore older material that mentions it.
- An item is anything with a `value` (`{ label, value, disabled? }`); a group is anything with an
  array `children`.
- The component `await`s the first reply, so **the plugin must always answer** — an empty
  `items: []` renders the placeholder, whereas no reply leaves the select stuck on "Loading…"
  forever.
- `hot-reload` re-reads pushes that arrive *after* the first reply, which is what lets the plugin
  answer instantly from cache and correct itself later.

PI-side JS API is `SDPIComponents.streamDeckClient`: `getSettings` / `setSettings`,
`getGlobalSettings` / `setGlobalSettings`, `getConnectionInfo`, `send(event, payload)`, and
observables `didReceiveSettings`, `didReceiveGlobalSettings`, `sendToPropertyInspector`
(`.subscribe(fn)`).

## Dev loop

```
npm run watch      # rollup -w + `streamdeck restart <uuid>` on every rebuild
npx streamdeck dev            # enable developer mode
npx streamdeck link .         # register this folder with Stream Deck
npx streamdeck validate       # lint the manifest against the schema
npx streamdeck pack           # build a .streamDeckPlugin
```

`streamdeck dev` also exposes a CDP debugger at `http://localhost:23654/` for the **property
inspector** page (only while the PI is visible in the Stream Deck app). Plugin-side logs go to
`com.saloeater.mount-olympus-system-integration.sdPlugin/logs/` — `streamDeck.logger` writes there;
`console.log` is not a reliable channel.

Manifest changes require a plugin restart; `npm run watch` handles both because
`rollup.config.mjs` adds `manifest.json` as a watch file.

## obs-websocket: the two broadcast channels (they are NOT the same)

This is the single most important distinction for this plugin.

| | `CallVendorRequest` → `emit_event` | `BroadcastCustomEvent` |
|---|---|---|
| Reaches | **OBS browser sources only** (a DOM `CustomEvent`) | **every connected obs-websocket client** (an `CustomEvent` protocol event) |
| Used for | Driving the layout page (`/obs/layout/[id]`) | Keeping the *heads* (controls page, this plugin) in sync |
| Reaches a plain Chrome tab? | **No** | Yes, if that tab has an obs-websocket connection |

```ts
// → layout page (browser source)
obs.call("CallVendorRequest", {
  vendorName: "obs-browser",
  requestType: "emit_event",
  requestData: { event_name: "mob:trigger", event_data: payload },
});

// → other heads (controls page, other Stream Decks)
obs.call("BroadcastCustomEvent", { eventData: payload });
obs.on("CustomEvent", (d) => { /* d is the eventData */ });
```

Both need `EventSubscription.All` (or at least `General`) on connect. Constraints carried over from
`obs-browser-event-bus.md` §6 apply to both: **objects only** (a bare string arrives as `{}`),
**order is not preserved** (hence the `seq` guard), no replay, no delivery acknowledgement, keys are
re-serialized alphabetically, ~20 KB payloads are fine.

Other calls this plugin needs, all already typed in `obs-websocket-js`:
`TriggerMediaInputAction` (`OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART`) to play the transition video,
and the `MediaInputPlaybackEnded` event to know when it finished.

## Backend — not this plugin's job

The plugin makes **no HTTP calls at all**. It sends a command over `BroadcastCustomEvent` and the
already-open controls tab (`/obs/controls/[id]`) does the backend work through its existing
handlers: `POST /api/layout/state/update` allocates `seq`, then the page emits to the layout page
and broadcasts state back for key feedback. See `../../elgato-plugin-plan.md`.

Consequences worth remembering: the plugin has no `seq`, no schema, and no config; **OBS must be
running** and the controls tab must be awake for any key to do anything; and `BroadcastCustomEvent`
reaches the sender too, so every payload carries a `src` id that a receiver uses to ignore its own
messages.

`CustomEvent` is in the **General** event category, so `EventSubscription.General` (or `All`, which
the controls page already uses) is required to receive it.
