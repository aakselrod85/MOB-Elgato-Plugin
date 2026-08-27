import streamDeck from "@elgato/streamdeck";

import { isDeckMessage, MOB, newSrc, PROTOCOL_VERSION, type DeckCmd, type DeckCommand, type HeadState, type VocabItem } from "../protocol";
import { ObsBus } from "./obs";
import { cacheVocab, getGlobalSettings, type CachedVocab } from "./settings";

/**
 * How long the controls page may stay silent before the deck treats it as gone. The page
 * heartbeats every 2 s, so this tolerates two missed beats. See `elgato-plugin-plan.md` §E1.2.
 */
const STALE_AFTER_MS = 6_000;
const STALE_CHECK_MS = 2_000;

/** The plugin's entire brain: no state of its own beyond what the controls page tells it. */
class Deck {
	readonly obs = new ObsBus();

	private readonly src = newSrc();
	private readonly changeListeners = new Set<() => void>();

	private nextId = 1;
	private lastState: HeadState | undefined;
	private lastStateAt = 0;
	private vocab: CachedVocab | undefined;
	private stale = true;
	private warnedProtocol = false;
	private mismatch = false;

	async start(): Promise<void> {
		// Cached vocabulary first, so property inspectors are populated before OBS is even up.
		this.vocab = (await getGlobalSettings()).vocab;

		this.obs.onMessage((data) => this.onBusMessage(data));
		this.obs.onStatusChange(() => this.emitChange());
		await this.obs.start();

		const timer = setInterval(() => this.checkStale(), STALE_CHECK_MS);
		timer.unref?.();

		// Ask whoever is listening to describe themselves; harmless if nobody is.
		void this.send("describe");
	}

	onChange(cb: () => void): void {
		this.changeListeners.add(cb);
	}

	/** True when OBS is up AND the controls page has beaten recently — i.e. a press will land. */
	isLive(): boolean {
		return this.obs.isConnected() && !this.stale;
	}

	/**
	 * True when the controls page speaks a different protocol version — i.e. one side was updated
	 * and the other was not. Non-blocking on purpose: commands are still sent, because a version
	 * bump is usually additive and refusing to work would be worse than a warning.
	 */
	hasProtocolMismatch(): boolean {
		return this.mismatch;
	}

	getState(): HeadState | undefined {
		return this.stale ? undefined : this.lastState;
	}

	getStages(): VocabItem[] {
		return this.vocab?.stages ?? [];
	}

	getSceneEvents(): VocabItem[] {
		return this.vocab?.sceneEvents ?? [];
	}

	/**
	 * The stage a next/prev press will land on, for the key face. Derived from the vocabulary the
	 * controls page broadcast — the plugin holds no stage list of its own. `undefined` until the
	 * first vocab sync, or if the current phase is not in it.
	 */
	peekStage(direction: 1 | -1): VocabItem | undefined {
		const stages = this.getStages();
		const phase = this.getState()?.phase;
		if (stages.length === 0 || phase === undefined) {
			return undefined;
		}

		const at = stages.findIndex((s) => s.name === phase);
		if (at < 0) {
			return undefined;
		}

		// Cyclic, matching the controls page's stage block.
		return stages[(at + direction + stages.length) % stages.length];
	}

	/** Broadcasts a command. Returns false when it certainly did not land. */
	async send(cmd: DeckCmd, name?: string): Promise<boolean> {
		const message: DeckCommand = {
			mob: MOB,
			kind: "cmd",
			src: this.src,
			id: this.nextId++,
			cmd,
			...(name === undefined ? {} : { name })
		};

		return await this.obs.broadcast(message);
	}

	/** Re-asks the controls page for its vocabulary; used when a property inspector opens. */
	async refreshVocab(): Promise<void> {
		await this.send("describe");
	}

	private onBusMessage(data: unknown): void {
		if (!isDeckMessage(data) || data.src === this.src) {
			return; // Not ours, or our own echo — "all clients" includes the sender.
		}

		switch (data.kind) {
			case "state": {
				this.checkProtocol(data.protocol);
				this.lastState = data;
				this.lastStateAt = Date.now();
				if (this.stale) {
					this.stale = false;
					streamDeck.logger.info("controls page is live");
				}
				this.emitChange();
				break;
			}

			case "vocab": {
				if (this.vocab?.rev === data.rev) {
					return; // Nothing changed; skip the settings write and the PI push.
				}

				this.vocab = { rev: data.rev, stages: data.stages, sceneEvents: data.sceneEvents };
				streamDeck.logger.info(`vocab rev ${data.rev}: ${data.sceneEvents.length} events, ${data.stages.length} stages`);
				void cacheVocab(this.vocab);
				this.emitChange();
				break;
			}

			case "cmd":
				break; // Another deck's command; the controls page handles it, not us.
		}
	}

	private checkProtocol(theirs: number | undefined): void {
		const ok = theirs === PROTOCOL_VERSION;
		this.mismatch = !ok;

		if (ok || this.warnedProtocol) {
			return;
		}

		this.warnedProtocol = true;
		streamDeck.logger.warn(
			`protocol mismatch: controls page speaks v${theirs ?? "<older than versioning>"}, plugin speaks v${PROTOCOL_VERSION}. ` +
				`One side is out of date — update the plugin (update-plugin.bat) or redeploy the frontend.`
		);
	}

	private checkStale(): void {
		const isStale = Date.now() - this.lastStateAt > STALE_AFTER_MS;
		if (isStale === this.stale) {
			return;
		}

		this.stale = isStale;
		if (isStale) {
			streamDeck.logger.info("controls page went silent");
		}
		this.emitChange();
	}

	private emitChange(): void {
		for (const cb of this.changeListeners) {
			cb();
		}
	}
}

export const deck = new Deck();
