import { action, SingletonAction, type KeyDownEvent, type WillAppearEvent } from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";

import { wrapTitle } from "../keyTitle";
import { deck } from "../services/deck";

/** Display-only: the key carries no configuration of its own. */
type CurrentStageSettings = JsonObject;

const STATE_OK = 0;
const STATE_OFFLINE = 1;

/**
 * Shows the stage the overlay is actually in.
 *
 * The next/prev keys show where a press would *go*, not where you *are*, so a deck with only those
 * two never states the current stage. This one reads and never writes: it renders whatever the
 * controls page last heartbeated. See `elgato-plugin-plan.md` §E2.3.
 */
@action({ UUID: "com.saloeater.mount-olympus-system-integration.current-stage" })
export class CurrentStage extends SingletonAction<CurrentStageSettings> {
	override onWillAppear(ev: WillAppearEvent<CurrentStageSettings>): Promise<void> | void {
		if (ev.action.isKey()) {
			return this.paint();
		}
	}

	override async onKeyDown(ev: KeyDownEvent<CurrentStageSettings>): Promise<void> {
		// Display-only, but deliberately not inert: a press asks the controls page to describe
		// itself again, so an operator who thinks the key looks wrong can poke it. A key that does
		// nothing at all on press reads as broken.
		if (!deck.isLive()) {
			await ev.action.showAlert();
			return;
		}

		await deck.refreshVocab();
	}

	/** Repaints every visible instance; driven by `deck.onChange` in plugin.ts. */
	async paint(): Promise<void> {
		const title = this.title();
		const state = deck.isLive() ? STATE_OK : STATE_OFFLINE;

		for await (const a of this.actions) {
			if (!a.isKey()) {
				continue;
			}
			await a.setTitle(title);
			await a.setState(state);
		}
	}

	private title(): string {
		// Never assert a stale stage. Unknown is unknown.
		if (!deck.isLive()) {
			return "?";
		}

		const stage = deck.currentStage();
		if (stage === undefined) {
			return "?";
		}

		const label = wrapTitle(stage.label);

		// The plugin cannot know a transition's destination — the controls page applies the new
		// phase only when the video ends — so report motion rather than guess at the target.
		return deck.getState()?.transitioning === true ? `${label}\n…` : label;
	}
}
