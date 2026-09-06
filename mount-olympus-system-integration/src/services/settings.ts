import streamDeck from "@elgato/streamdeck";

import type { VocabItem } from "../protocol";

/**
 * Plugin-wide configuration, shared by every action's property inspector via sdpi's `global`
 * attribute. Global settings are encrypted at rest, which is where the OBS password belongs;
 * per-action settings are not, and travel inside exported profiles.
 *
 * There is no backend host and no channel id here on purpose: the plugin never addresses either.
 * See `elgato-plugin-plan.md` §E0.2.
 */
export type GlobalSettings = {
	obsUrl?: string;
	obsPassword?: string;
	/**
	 * Last vocabulary the controls page told us about. Cached here rather than in memory so the
	 * property inspector's dropdowns are populated even after a plugin restart, and even with OBS
	 * shut down — the page only has to have been reachable once, ever. See §E2.2.
	 */
	vocab?: CachedVocab;
};

export type CachedVocab = {
	rev: number;
	stages: VocabItem[];
	sceneEvents: VocabItem[];
};

const DEFAULT_OBS_URL = "ws://localhost:4455";

export async function getGlobalSettings(): Promise<GlobalSettings> {
	return await streamDeck.settings.getGlobalSettings<GlobalSettings>();
}

/**
 * Pure: derives the connection from a settings object already in hand.
 *
 * Kept separate from {@link getConnection} because the `didReceiveGlobalSettings` handler MUST NOT
 * read settings — see `ObsBus.applyConnection`.
 */
export function resolveConnection(settings: GlobalSettings): { url: string; password?: string } {
	const url = (settings.obsUrl ?? "").trim();

	return {
		url: url === "" ? DEFAULT_OBS_URL : url,
		// obs-websocket-js wants `undefined`, not "", when the server has no password set.
		password: settings.obsPassword === "" ? undefined : settings.obsPassword
	};
}

export async function getConnection(): Promise<{ url: string; password?: string }> {
	return resolveConnection(await getGlobalSettings());
}

/** Merges rather than replaces — global settings are a single shared object across all actions. */
export async function cacheVocab(vocab: CachedVocab): Promise<void> {
	const current = await getGlobalSettings();
	await streamDeck.settings.setGlobalSettings<GlobalSettings>({ ...current, vocab });
}
