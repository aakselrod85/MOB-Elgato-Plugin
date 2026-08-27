import { action, SingletonAction, type KeyDownEvent, type WillAppearEvent } from "@elgato/streamdeck";

import { wrapTitle } from "../keyTitle";
import { deck } from "../services/deck";

type SceneEventSettings = {
	/** Stable SceneEventName; the label is display only and may be renamed upstream. */
	eventName?: string;
};

const STATE_OK = 0;
const STATE_OFFLINE = 1;
/** Latching event the page has told us is currently ON. */
const STATE_ON = 2;

/**
 * One action, placed once per event the operator wants on the deck. The choice of event comes from
 * the controls page's live vocabulary, so adding a fourth scene event is a frontend-only change.
 * See `elgato-plugin-plan.md` §E2.2.
 */
@action({ UUID: "com.saloeater.mount-olympus-system-integration.scene-event" })
export class SceneEvent extends SingletonAction<SceneEventSettings> {
	override onWillAppear(ev: WillAppearEvent<SceneEventSettings>): Promise<void> | void {
		if (ev.action.isKey()) {
			return this.paint();
		}
	}

	override onDidReceiveSettings(): Promise<void> {
		return this.paint();
	}

	override async onKeyDown(ev: KeyDownEvent<SceneEventSettings>): Promise<void> {
		const name = ev.payload.settings.eventName;
		if (name === undefined || name === "") {
			await ev.action.showAlert(); // Never configured.
			return;
		}

		if (!this.isKnown(name)) {
			// The event was removed from the vocabulary — sending it would be a no-op nothing
			// handles, so say so rather than pretending it worked.
			await ev.action.showAlert();
			return;
		}

		// Deliberately NOT an optimistic flip: the transport has no ordering or delivery ack, so a
		// locally-guessed state can disagree with the page. The key repaints from the next
		// HeadState via deck.onChange — a touch laggier, never wrong.
		const sent = await deck.send("scene_event", name);
		if (sent && deck.isLive()) {
			await ev.action.showOk();
		} else {
			await ev.action.showAlert();
		}
	}

	async paint(): Promise<void> {
		for await (const a of this.actions) {
			if (!a.isKey()) {
				continue;
			}

			const { eventName } = await a.getSettings<SceneEventSettings>();
			// The ON state has its own art now, so the title carries the label only — a suffix
			// would be a second signal for the same fact.
			const on = this.isOn(eventName);
			await a.setTitle(wrapTitle(this.label(eventName)));

			if (!deck.isLive()) {
				await a.setState(STATE_OFFLINE);
			} else {
				await a.setState(on ? STATE_ON : STATE_OK);
			}
		}
	}

	/**
	 * Lit only when the page has TOLD us this latching event is on.
	 *
	 * Three things are kept apart on purpose: a momentary event (never lit), a latching event
	 * reported off, and a latching event we know nothing about — `active` absent means a page
	 * older than that field, which is UNKNOWN, not off. All three paint the base state; none of
	 * them claims lit. Guessing would put a confidently wrong key in front of the operator.
	 */
	private isOn(name: string | undefined): boolean {
		if (name === undefined || name === "") {
			return false;
		}

		if (!this.isLatching(name)) {
			return false;
		}

		return deck.getState()?.active?.[name] === true;
	}

	/** Momentary until the vocabulary says otherwise — so an un-synced plugin never renders a toggle. */
	private isLatching(name: string): boolean {
		return deck.getSceneEvents().find((e) => e.name === name)?.latching === true;
	}

	private isKnown(name: string): boolean {
		const known = deck.getSceneEvents();
		// Before the first vocab sync we know nothing, so we must not claim the event is invalid.
		return known.length === 0 || known.some((e) => e.name === name);
	}

	private label(name: string | undefined): string {
		if (name === undefined || name === "") {
			return "Set up";
		}

		const match = deck.getSceneEvents().find((e) => e.name === name);
		if (match !== undefined) {
			return match.label;
		}

		// Known vocabulary that does not contain it => it was removed upstream.
		return deck.getSceneEvents().length === 0 ? name : `? ${name}`;
	}
}
