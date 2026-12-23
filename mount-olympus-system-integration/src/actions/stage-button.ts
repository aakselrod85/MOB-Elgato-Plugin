import { action, SingletonAction, type KeyAction, type KeyDownEvent, type WillAppearEvent, type WillDisappearEvent } from "@elgato/streamdeck";

import { wrapTitle } from "../keyTitle";
import type { ButtonItem } from "../protocol";
import { deck } from "../services/deck";

const STATE_OK = 0;
const STATE_OFFLINE = 1;

/**
 * A key with no configuration at all: the controls page says which buttons the current stage
 * offers, and the placed Stage Button keys are filled with them in order. The operator decides
 * only HOW MANY keys to give up; what lands on them follows the stage.
 *
 * Slots are positional, not pinned: the n-th key (by device, then row, then column) gets the n-th
 * button of the page's list. The page sorts that list, so the same stage always fills the same
 * keys the same way. Buttons are stateless — the key shows a name and nothing else.
 */
@action({ UUID: "com.saloeater.mount-olympus-system-integration.stage-button" })
export class StageButton extends SingletonAction {
	/**
	 * Bumped by every paint. A paint awaits between keys, and a slot shift (a key added, a stage
	 * changed) can start a second paint before the first finishes; without this the older one could
	 * write its outdated titles last.
	 */
	private paintRun = 0;

	override onWillAppear(ev: WillAppearEvent): Promise<void> | void {
		if (ev.action.isKey()) {
			// Not just this key: a new key takes a slot, which shifts every key after it.
			return this.paint();
		}
	}

	override onWillDisappear(ev: WillDisappearEvent): Promise<void> {
		// The leaving key may still be listed in `this.actions` while this event runs. Counting it
		// would leave the remaining keys one slot short until the next unrelated repaint.
		return this.paint(ev.action.id);
	}

	override async onKeyDown(ev: KeyDownEvent): Promise<void> {
		const slot = this.orderedKeys().findIndex((k) => k.id === ev.action.id);
		const button = slot < 0 ? undefined : deck.getButtons()?.[slot];
		if (button === undefined) {
			// An empty slot, or a page we know nothing about — nothing to send.
			await ev.action.showAlert();
			return;
		}

		const sent = await deck.send("button", button.id);
		if (sent && deck.isLive()) {
			await ev.action.showOk();
		} else {
			await ev.action.showAlert();
		}
	}

	/** Repaints EVERY Stage Button key, because any one change can move the others' slots. */
	async paint(excludeId?: string): Promise<void> {
		const run = ++this.paintRun;
		// Both read up front, before any await, so one paint works from one consistent picture.
		const keys = this.orderedKeys(excludeId);
		const buttons = deck.getButtons();

		for (const [slot, key] of keys.entries()) {
			if (run !== this.paintRun) {
				return; // A newer paint has started and owns the key faces now.
			}

			const button: ButtonItem | undefined = buttons?.[slot];
			await key.setTitle(button === undefined ? "" : wrapTitle(button.label));
			// Unknown list (page silent, or older than the field) is kept apart from a known-empty
			// slot: the first is "cannot tell", the second is "nothing here on this stage".
			await key.setState(buttons === undefined ? STATE_OFFLINE : STATE_OK);
		}
	}

	/**
	 * The visible Stage Button keys in slot order: device id, then row, then column. Keys without
	 * coordinates (inside a multi-action) go last, so they never push a real key out of its slot.
	 * The sort is stable, so such keys keep a consistent order among themselves.
	 */
	private orderedKeys(excludeId?: string): KeyAction[] {
		const keys: KeyAction[] = [];
		for (const a of this.actions) {
			if (a.isKey() && a.id !== excludeId) {
				keys.push(a);
			}
		}

		return keys.sort((a, b) => {
			const ca = a.coordinates;
			const cb = b.coordinates;
			if (ca === undefined || cb === undefined) {
				return ca === cb ? 0 : ca === undefined ? 1 : -1;
			}

			if (a.device.id !== b.device.id) {
				return a.device.id < b.device.id ? -1 : 1;
			}

			return ca.row - cb.row || ca.column - cb.column;
		});
	}
}
