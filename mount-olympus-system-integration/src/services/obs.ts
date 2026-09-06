// Import the JSON build explicitly: the package's default `import` condition resolves to the
// msgpack build, which would drag @msgpack/msgpack into a plugin whose whole point is being thin.
import OBSWebSocket, { EventSubscription } from "obs-websocket-js/json";
import streamDeck from "@elgato/streamdeck";

import type { DeckMessage } from "../protocol";
import { getConnection, resolveConnection, type GlobalSettings } from "./settings";

export type ObsStatus = "connected" | "reconnecting";

const RECONNECT_MS = 5_000;

/**
 * A deliberately small obs-websocket client. This is NOT a port of the frontend's
 * `MyOBSWebsocket`: the plugin needs to broadcast, to listen, and to stay connected — none of the
 * scene, media or transform surface. What it does add is the retry-forever loop the web client
 * lacks, because the plugin runs unattended for hours. See `elgato-plugin-plan.md` §E1.1.
 */
export class ObsBus {
	private readonly socket = new OBSWebSocket();
	private readonly listeners = new Set<(data: unknown) => void>();
	private readonly statusListeners = new Set<(status: ObsStatus) => void>();

	private status: ObsStatus = "reconnecting";
	private reconnectTimer: NodeJS.Timeout | undefined;
	private stopped = false;
	/** What we last dialled, so `reconnectIfChanged()` can tell a real edit from a settings read. */
	private applied: string | undefined;
	/** Suppresses repeat logging of the same failure while OBS stays down. */
	private loggedFailure = false;

	constructor() {
		this.socket.on("CustomEvent", (data) => {
			// The payload arrives DIRECTLY — obs-websocket passes BroadcastCustomEvent's
			// `eventData` through as the event's whole data, so there is no `{ eventData }`
			// wrapper to unpick. Verified empirically against OBS 31.1.2 / obs-websocket 5:
			// broadcasting `{mob:"probe",hello:"world"}` arrives as exactly that object.
			// Do not "fix" this by unwrapping — that silently drops every message.
			for (const listener of this.listeners) {
				listener(data);
			}
		});

		this.socket.on("ConnectionClosed", () => this.onDropped("closed"));
		this.socket.on("ConnectionError", (e) => this.onDropped(`error: ${e.message}`));
	}

	getStatus(): ObsStatus {
		return this.status;
	}

	isConnected(): boolean {
		return this.status === "connected";
	}

	onStatusChange(cb: (status: ObsStatus) => void): void {
		this.statusListeners.add(cb);
	}

	/** Fired for every `CustomEvent` on the bus, including ones this process sent. */
	onMessage(cb: (data: unknown) => void): void {
		this.listeners.add(cb);
	}

	async start(): Promise<void> {
		this.stopped = false;
		await this.tryConnect();
	}

	/**
	 * Re-dials only when the configured connection actually changed.
	 *
	 * This MUST be guarded. `didReceiveGlobalSettings` is the *response* to a global-settings read,
	 * not just a notification of an edit — so reconnecting unconditionally means
	 * tryConnect -> getConnection -> getGlobalSettings -> didReceiveGlobalSettings -> reconnect,
	 * a tight infinite loop that pins the CPU and writes megabytes of log a minute.
	 */
	async applyConnection(settings: GlobalSettings): Promise<void> {
		if (this.applied === undefined) {
			// The very first connect has not recorded a target yet, and it reads the settings
			// itself — re-dialling here would just race it and abort its handshake.
			return;
		}

		// Read NOTHING here. `didReceiveGlobalSettings` is also the *reply* to a settings read, so
		// calling getGlobalSettings() from this handler makes the reply trigger the handler again:
		// a runaway loop of ~400 round-trips/second to the Stream Deck app, forever, which is what
		// made the app lag. The settings we need are already in the event payload.
		const { url, password } = resolveConnection(settings);
		const key = `${url}\u0000${password ?? ""}`;
		if (key === this.applied) {
			return;
		}

		streamDeck.logger.info(`obs target changed -> ${url}`);
		this.clearTimer();
		try {
			await this.socket.disconnect();
		} catch {
			// Already down; the re-dial below is what matters.
		}
		await this.tryConnect();
	}

	async broadcast(payload: DeckMessage): Promise<boolean> {
		if (!this.isConnected()) {
			return false;
		}

		try {
			await this.socket.call("BroadcastCustomEvent", { eventData: payload });
			return true;
		} catch (e) {
			streamDeck.logger.warn(`broadcast failed: ${describe(e)}`);
			return false;
		}
	}

	private async tryConnect(): Promise<void> {
		if (this.stopped) {
			return;
		}

		const { url, password } = await getConnection();
		this.applied = `${url}\u0000${password ?? ""}`;

		try {
			// `All` (2047) includes the General category, which is where `CustomEvent` lives — this
			// is what makes the controls page's broadcasts reach us.
			await this.socket.connect(url, password, { eventSubscriptions: EventSubscription.All });
			this.setStatus("connected");
			this.loggedFailure = false;
			streamDeck.logger.info(`obs connected: ${url}`);
		} catch (e) {
			// Log the first failure of an outage only: retrying every 5 s forever must not fill
			// the disk while OBS is simply closed.
			if (!this.loggedFailure) {
				this.loggedFailure = true;
				streamDeck.logger.info(`obs unreachable (${url}): ${describe(e)} — retrying every ${RECONNECT_MS / 1000}s`);
			}
			this.onDropped("connect failed");
		}
	}

	private onDropped(reason: string): void {
		if (this.status === "connected") {
			streamDeck.logger.info(`obs disconnected (${reason})`);
		}
		this.setStatus("reconnecting");
		this.scheduleReconnect();
	}

	private scheduleReconnect(): void {
		if (this.stopped || this.reconnectTimer !== undefined) {
			return;
		}

		this.reconnectTimer = setTimeout(() => {
			this.reconnectTimer = undefined;
			void this.tryConnect();
		}, RECONNECT_MS);
		this.reconnectTimer.unref?.();
	}

	private clearTimer(): void {
		if (this.reconnectTimer !== undefined) {
			clearTimeout(this.reconnectTimer);
			this.reconnectTimer = undefined;
		}
	}

	private setStatus(status: ObsStatus): void {
		if (this.status === status) {
			return;
		}
		this.status = status;
		for (const cb of this.statusListeners) {
			cb(status);
		}
	}
}

function describe(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}
