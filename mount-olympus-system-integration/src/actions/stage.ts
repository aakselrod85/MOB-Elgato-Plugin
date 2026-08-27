import { action, SingletonAction, type KeyDownEvent, type WillAppearEvent } from "@elgato/streamdeck";
import type { JsonObject } from "@elgato/utils";

import { stageTitle, wrapTitle } from "../keyTitle";
import { deck } from "../services/deck";

/** Keys have no settings of their own — the direction is baked into the action. */
type StageSettings = JsonObject;

/** State indices into the manifest's `States[]`. */
const STATE_OK = 0;
const STATE_OFFLINE = 1;

/**
 * Shared behaviour for the two stage keys. Two separate actions rather than one with a direction
 * setting, so a deck layout is unambiguous at a glance. See `elgato-plugin-plan.md` §E2.1.
 */
abstract class StageAction extends SingletonAction<StageSettings> {
	protected abstract readonly direction: 1 | -1;
	protected abstract readonly fallbackTitle: string;

	override onWillAppear(ev: WillAppearEvent<StageSettings>): Promise<void> | void {
		if (ev.action.isKey()) {
			return this.paint();
		}
	}

	override async onKeyDown(ev: KeyDownEvent<StageSettings>): Promise<void> {
		const sent = await deck.send(this.direction === 1 ? "next_stage" : "prev_stage");
		if (!sent || !deck.isLive()) {
			// Either OBS refused it, or nothing is listening. Either way it did not happen.
			await ev.action.showAlert();
		}
	}

	/** Repaints every visible instance of this action; driven by `deck.onChange`. */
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
		if (!deck.isLive()) {
			return wrapTitle(this.fallbackTitle);
		}

		if (deck.getState()?.transitioning === true) {
			return "…";
		}

		// Real data from the controls page's vocabulary, not a hardcoded cycle.
		const next = deck.peekStage(this.direction);
		if (next === undefined) {
			return wrapTitle(this.fallbackTitle);
		}

		return stageTitle(this.direction === 1 ? "→" : "←", next.label);
	}
}

@action({ UUID: "com.saloeater.mount-olympus-system-integration.next-stage" })
export class NextStage extends StageAction {
	protected readonly direction = 1 as const;
	protected readonly fallbackTitle = "Next";
}

@action({ UUID: "com.saloeater.mount-olympus-system-integration.prev-stage" })
export class PrevStage extends StageAction {
	protected readonly direction = -1 as const;
	protected readonly fallbackTitle = "Prev";
}
