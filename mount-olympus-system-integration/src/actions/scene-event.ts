import { action, SingletonAction, type KeyDownEvent, type WillAppearEvent } from "@elgato/streamdeck";

import { wrapTitle } from "../keyTitle";
import { deck } from "../services/deck";

type SceneEventSettings = {
	/** Stable SceneEventName; the label is display only and may be renamed upstream. */
	eventName?: string;
};

const STATE_OK = 0;
const STATE_OFFLINE = 1;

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
			await a.setTitle(wrapTitle(this.label(eventName)));
			await a.setState(deck.isLive() ? STATE_OK : STATE_OFFLINE);
		}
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
