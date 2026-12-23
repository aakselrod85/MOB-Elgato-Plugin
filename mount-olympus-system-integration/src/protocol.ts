/**
 * Wire contract between this plugin and the OBS layout controls page.
 *
 * MIRROR OF: `Whatnot-Frontend/src/app/obs/controls/deckProtocol.ts` — keep the two in step by
 * hand; they live in separate git submodules with no shared build. See `elgato-plugin-plan.md`
 * ("Message contract") for the design.
 *
 * Transport is obs-websocket's `BroadcastCustomEvent` / `CustomEvent` pair, which reaches every
 * identified+subscribed client — including the sender, hence `src`. Order is not preserved and
 * there is no delivery acknowledgement, hence `id` and the heartbeat in `services/deck.ts`.
 */

export const MOB = "mob-deck-v1";

/**
 * Bumped whenever the meaning of a message changes in a way the other side must understand.
 *
 * The plugin and the controls page ship separately — the page is hosted and deployed on its own
 * schedule, the plugin is pulled onto the streaming PC — so the two WILL be out of step sometimes.
 * `MOB` stays fixed as the namespace (changing it would make each side silently ignore the other,
 * which is exactly the un-diagnosable failure this guards against); this number is what they
 * compare and report on. See `elgato-plugin-plan.md` §E4.
 */
export const PROTOCOL_VERSION = 1;

/** Commands travel plugin -> controls page. Unknown values must be ignored, not treated as errors. */
/**
 * `ping` asks the page to re-send its state NOW. It exists because the page's own heartbeat is a
 * browser timer, and Chrome clamps timers in a hidden tab to roughly once a minute — so a page
 * that is perfectly alive can look dead for 54s of every 60. An inbound websocket message is not
 * throttled, so asking works when waiting does not. See `services/deck.ts`.
 */
export type DeckCmd = "next_stage" | "prev_stage" | "scene_event" | "describe" | "ping" | "button";

export type DeckCommand = {
	mob: typeof MOB;
	kind: "cmd";
	/** Per-process id of the sender; a receiver ignores its own messages. */
	src: string;
	/** Monotonic per sender. Receivers de-dupe on it, because the transport may deliver twice. */
	id: number;
	cmd: DeckCmd;
	/**
	 * `scene_event`: a SceneEventName from the controls page's vocabulary.
	 * `button`: a `ButtonItem.id` from the page's current `HeadState.buttons`.
	 */
	name?: string;
};

/**
 * One button the current stage offers, for a Stage Button key. Stateless on purpose: the key shows
 * a name and sends a press, nothing is reported back.
 */
export type ButtonItem = {
	/** Stable, e.g. "faceCam:swap" — this is what a `button` command carries in `name`. */
	id: string;
	/** Key title. */
	label: string;
};

/** State travels controls page -> plugin, on every change and on a heartbeat. */
export type HeadState = {
	mob: typeof MOB;
	kind: "state";
	src: string;
	/** Absent means a page older than this field — treated as a mismatch, not as an error. */
	protocol?: number;
	seq: number;
	phase: string;
	transitioning: boolean;
	obsConnected: boolean;
	/**
	 * On/off state of every LATCHING scene event, keyed by scene-event name.
	 *
	 * ABSENT IS NOT OFF — a page older than this field sends nothing at all, which is
	 * indistinguishable from "everything is off" unless kept apart. Treat absent as UNKNOWN and
	 * paint neutral, exactly as `protocol?` is treated above.
	 */
	active?: Record<string, boolean>;
	/**
	 * Buttons available on the current stage, already sorted by label then id by the sender.
	 * ABSENT = a page older than this field (unknown), [] = none on this stage.
	 *
	 * NOT validated by `isDeckMessage` (same policy as `active`) — read it through
	 * `deck.getButtons()`, which sanitises it.
	 */
	buttons?: ButtonItem[];
};

export type VocabItem = {
	/** Present and true only for latching events — i.e. the keys that should render as toggles. */
	latching?: boolean;
	/** Stable id — this is what a key's settings store. */
	name: string;
	/** Display only; may be renamed freely without breaking configured keys. */
	label: string;
};

/**
 * The controls page's live vocabulary, broadcast on mount, on OBS connect, and in reply to
 * `describe`. This is why the plugin hardcodes no stage list and no scene-event list.
 */
export type DeckVocab = {
	mob: typeof MOB;
	kind: "vocab";
	src: string;
	protocol?: number;
	/** Bumped when the contents change; lets a receiver skip redundant work. */
	rev: number;
	stages: VocabItem[];
	sceneEvents: VocabItem[];
};

export type DeckMessage = DeckCommand | HeadState | DeckVocab;

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null;
}

function isVocabItems(v: unknown): v is VocabItem[] {
	return Array.isArray(v) && v.every((i) => isRecord(i) && typeof i.name === "string" && typeof i.label === "string");
}

/** Narrows anything arriving on the shared bus. Everything not ours is ignored silently. */
export function isDeckMessage(v: unknown): v is DeckMessage {
	if (!isRecord(v) || v.mob !== MOB || typeof v.src !== "string") {
		return false;
	}

	switch (v.kind) {
		case "cmd":
			return typeof v.id === "number" && typeof v.cmd === "string";
		case "state":
			return typeof v.seq === "number" && typeof v.phase === "string";
		case "vocab":
			return typeof v.rev === "number" && isVocabItems(v.stages) && isVocabItems(v.sceneEvents);
		default:
			return false;
	}
}

/** Random enough to distinguish this process from the controls page and any other deck. */
export function newSrc(): string {
	return `deck-${Math.random().toString(36).slice(2, 10)}`;
}
