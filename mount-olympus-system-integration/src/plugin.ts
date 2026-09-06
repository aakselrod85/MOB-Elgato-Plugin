import streamDeck from "@elgato/streamdeck";

import { NextStage, PrevStage } from "./actions/stage";
import { CurrentStage } from "./actions/current-stage";
import { SceneEvent } from "./actions/scene-event";
import { deck } from "./services/deck";
import type { GlobalSettings } from "./services/settings";
import { registerPropertyInspector } from "./services/propertyInspector";

streamDeck.logger.setLevel("debug");

const nextStage = new NextStage();
const prevStage = new PrevStage();
const sceneEvent = new SceneEvent();
const currentStage = new CurrentStage();

streamDeck.actions.registerAction(nextStage);
streamDeck.actions.registerAction(prevStage);
streamDeck.actions.registerAction(sceneEvent);
streamDeck.actions.registerAction(currentStage);

registerPropertyInspector();

// Any change in what the controls page told us repaints every visible key.
deck.onChange(() => {
	void nextStage.paint();
	void prevStage.paint();
	void sceneEvent.paint();
	void currentStage.paint();
});

// A changed OBS URL in a property inspector must take effect without a plugin restart. Guarded:
// this event is also the reply to every global-settings *read*, so an unconditional reconnect here
// loops forever (see ObsBus.reconnectIfChanged).
streamDeck.settings.onDidReceiveGlobalSettings<GlobalSettings>((ev) => {
	void deck.obs.applyConnection(ev.settings);
});

await streamDeck.connect();
await deck.start();
