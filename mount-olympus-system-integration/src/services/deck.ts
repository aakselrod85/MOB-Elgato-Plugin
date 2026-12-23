import streamDeck from "@elgato/streamdeck";

import { isDeckMessage, MOB, newSrc, PROTOCOL_VERSION, type ButtonItem, type DeckCmd, type DeckCommand, type HeadState, type VocabItem } from "../protocol";
import { ObsBus } from "./obs";
import { cacheVocab, getGlobalSettings, type CachedVocab } from "./settings";

/**
 * Liveness is ASKED FOR, not waited for.
 *
 * The controls page heartbeats on a browser `setInterval`. Chrome clamps timers in a hidden tab to
 * roughly once a minute, and the operator's page is almost always hidden — it is a dock or a
 * background tab. So waiting passively for a beat marks a perfectly healthy page offline for ~54 s
 * of every 60, which is exactly the "key says offline while the page is responding" symptom.
 *
 * An inbound websocket message is NOT throttled: it wakes the page and its handler runs at once.
 * So the plugin pings whenever it has not heard anything recently, and the page answers straight
 * away. These are Node timers, which nothing throttles.
 *
 * PING_AFTER_MS is a third of STALE_AFTER_MS, so a page gets three unanswered asks before the key
 * goes grey. See `elgato-plugin-plan.md` §E1.2.
 */
const PING_AFTER_MS = 2_000;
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
	private lastSignature = "";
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

	/** Revision of the cached vocabulary; changes only when its contents do. */
	getVocabRev(): number | undefined {
		return this.vocab?.rev;
	}

	getStages(): VocabItem[] {
		return this.vocab?.stages ?? [];
	}

	getSceneEvents(): VocabItem[] {
		return this.vocab?.sceneEvents ?? [];
	}

	/**
	 * The buttons the current stage offers, in the order the controls page sent them.
	 *
	 * `undefined` means UNKNOWN — the page is silent, or older than the field, or sent something
	 * that is not a list — and is kept apart from `[]`, which is a page positively saying "none on
	 * this stage". The field is not checked by `isDeckMessage`, so it is sanitised here: one bad
	 * entry is dropped rather than taking the whole list (or the plugin) down with it.
	 */
	getButtons(): ButtonItem[] | undefined {
		const raw: unknown = this.getState()?.buttons;
		if (!Array.isArray(raw)) {
			return undefined;
		}

		const buttons: ButtonItem[] = [];
		for (const item of raw as unknown[]) {
			if (typeof item !== "object" || item === null) {
				continue;
			}

			const { id, label } = item as Record<string, unknown>;
			if (typeof id === "string" && typeof label === "string") {
				buttons.push({ id, label });
			}
		}

		return buttons;
	}

	/**
	 * The stage the overlay is in right now, as a display item.
	 *
	 * `undefined` when the controls page has gone silent — `getState()` enforces that, and a status
	 * display MUST fall back rather than assert a stale stage: claiming "Results" when the truth is
	 * unknown is worse than admitting it is unknown.
	 *
	 * A phase absent from the vocabulary (the page is newer than our cached vocab) still returns an
	 * item, using the raw phase as its own label, so the key degrades to something readable.
	 */
	currentStage(): VocabItem | undefined {
		const phase = this.getState()?.phase;
		if (phase === undefined) {
			return undefined;
		}

		return this.getStages().find((s) => s.name === phase) ?? { name: phase, label: phase };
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

	/**
	 * Two jobs, every STALE_CHECK_MS: ask when it has gone quiet, and give up when asking stops
	 * working.
	 *
	 * The ping keeps firing while already stale on purpose. That is also how a page that was closed
	 * and reopened is rediscovered — otherwise the deck would sit grey until the reopened page's
	 * first heartbeat, which under throttling can be a minute away. `send` is a no-op that returns
	 * false when OBS is down, so this costs nothing while disconnected.
	 */
	private checkStale(): void {
		const quietFor = Date.now() - this.lastStateAt;

		if (quietFor >= PING_AFTER_MS) {
			void this.send("ping");
		}

		const isStale = quietFor > STALE_AFTER_MS;
		if (isStale === this.stale) {
			return;
		}

		this.stale = isStale;
		if (isStale) {
			streamDeck.logger.info("controls page went silent");
		}
		this.emitChange();
	}

	/**
	 * Notifies listeners ONLY when something a key actually renders has changed.
	 *
	 * The controls page heartbeats every 2 s. Firing on every beat meant a `setTitle` + `setState`
	 * for every visible key — plus a `getSettings` round-trip per scene-event key — several times a
	 * second, forever, while nothing had changed. That is a continuous re-render of every key (and,
	 * with a property inspector open, of its dropdowns) for the whole length of a stream, which is
	 * enough to make the Stream Deck app feel sluggish. Guarding here covers every call site at
	 * once rather than each one separately.
	 */
	private emitChange(): void {
		const signature = this.renderSignature();
		if (signature === this.lastSignature) {
			return;
		}
		this.lastSignature = signature;
		// Low volume now that it is change-gated, so it doubles as evidence: if the log shows this
		// firing every couple of seconds, the gate is not holding and keys are being re-rendered
		// for nothing.
		streamDeck.logger.debug(`repaint ${signature}`);

		for (const cb of this.changeListeners) {
			cb();
		}
	}

	/** Everything a key face depends on, and nothing else — `seq` deliberately excluded. */
	private renderSignature(): string {
		const state = this.getState();
		return JSON.stringify([
			this.isLive(),
			state?.phase ?? null,
			state?.transitioning ?? null,
			state?.active ?? null,
			// The sanitised list, so garbage that paints nothing cannot cause a repaint either.
			this.getButtons()?.map((b) => [b.id, b.label]) ?? null,
			this.mismatch,
			this.vocab?.rev ?? null
		]);
	}
}

export const deck = new Deck();
