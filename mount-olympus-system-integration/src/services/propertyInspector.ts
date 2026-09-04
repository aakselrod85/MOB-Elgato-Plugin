import streamDeck from "@elgato/streamdeck";

import { deck } from "./deck";

/**
 * Serves sdpi's `datasource` dropdowns from the controls page's live vocabulary.
 *
 * Verified against the vendored sdpi-components v4.0.1 bundle: the property inspector sends
 * `{ event: "<datasource>" }` (plus `isRefresh` on a refresh) and awaits a message whose
 * `payload.event` matches, reading options from `payload.items`. It *awaits* that first reply, so
 * we must always answer — an empty `items` renders the placeholder, no answer leaves the select
 * stuck on "Loading…" forever.
 *
 * Hence: answer immediately from cache, then ask the controls page to describe itself and push the
 * fresh list when it replies. `hot-reload` on the select swaps the options in place.
 */
const DATASOURCES = {
	getSceneEvents: () => deck.getSceneEvents(),
	getStages: () => deck.getStages()
} as const;

type DatasourceName = keyof typeof DATASOURCES;

function isDatasource(v: unknown): v is DatasourceName {
	return typeof v === "string" && v in DATASOURCES;
}

async function push(name: DatasourceName): Promise<void> {
	const items = DATASOURCES[name]().map((i) => ({ label: i.label, value: i.name }));
	// Only lands while that action's property inspector is visible, which is exactly when it matters.
	await streamDeck.ui.sendToPropertyInspector({ event: name, items });
}

export function registerPropertyInspector(): void {
	streamDeck.ui.onSendToPlugin<{ event?: string }>(async (ev) => {
		const name = ev.payload?.event;
		if (!isDatasource(name)) {
			return;
		}

		await push(name); // Never block on the network — answer from cache first.
		await deck.refreshVocab();
	});

	// A dropdown opened after the vocabulary changed should be right without a manual refresh.
	streamDeck.ui.onDidAppear(() => {
		void deck.refreshVocab();
	});

	// When a fresh vocabulary lands, re-push to whichever inspector is open.
	//
	// Gated on the vocabulary revision, not on any change: `onChange` also fires for stage and
	// live-ness changes, and re-pushing then makes a `hot-reload` select re-run its items task and
	// re-render its dropdown for no reason — visible as a stuttering settings pane.
	let lastPushedRev: number | undefined;
	deck.onChange(() => {
		if (streamDeck.ui.action === undefined) {
			return;
		}

		const rev = deck.getVocabRev();
		if (rev === lastPushedRev) {
			return;
		}
		lastPushedRev = rev;

		for (const name of Object.keys(DATASOURCES) as DatasourceName[]) {
			void push(name);
		}
	});
}
