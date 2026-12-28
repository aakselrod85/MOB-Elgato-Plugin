import streamDeck from "@elgato/streamdeck";

import { NextStage, PrevStage } from "./actions/stage";
import { CurrentStage } from "./actions/current-stage";
import { SceneEvent } from "./actions/scene-event";
import { StageButton } from "./actions/stage-button";
import { deck } from "./services/deck";
import type { GlobalSettings } from "./services/settings";
import { registerPropertyInspector } from "./services/propertyInspector";

streamDeck.logger.setLevel("debug");

const nextStage = new NextStage();
const prevStage = new PrevStage();
const sceneEvent = new SceneEvent();
const currentStage = new CurrentStage();
const stageButton = new StageButton();

streamDeck.actions.registerAction(nextStage);
streamDeck.actions.registerAction(prevStage);
streamDeck.actions.registerAction(sceneEvent);
streamDeck.actions.registerAction(currentStage);
streamDeck.actions.registerAction(stageButton);

registerPropertyInspector();

// Any change in what the controls page told us repaints every visible key.
deck.onChange(() => {
	void nextStage.paint();
	void prevStage.paint();
	void sceneEvent.paint();
	void currentStage.paint();
	void stageButton.paint();
});

// A changed OBS URL in a property inspector must take effect without a plugin restart. Guarded:
// this event is also the reply to every global-settings *read*, so an unconditional reconnect here
// loops forever (see ObsBus.reconnectIfChanged).
streamDeck.settings.onDidReceiveGlobalSettings<GlobalSettings>((ev) => {
	void deck.obs.applyConnection(ev.settings);
});

await streamDeck.connect();

// `streamDeck.settings.useExperimentalMessageIdentifiers` is deliberately NOT switched on here.
// It would stop replies to the plugin's own settings reads from reaching the handler above, and
// `ObsBus.applyConnection` currently depends on exactly that reply to cancel a stray reconnect
// timer after a settings edit: with the flag on, one edit of the OBS URL/password while connected
// makes the plugin drop and re-open its OBS connection every 5 s. Measured; see
// `docs/memory-leak-research.md`, section 5.
await deck.start();
