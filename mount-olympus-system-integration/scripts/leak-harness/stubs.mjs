// Stand-ins for the two things the plugin talks to: the Stream Deck app and OBS (plus the layout
// controls page, which lives "behind" OBS on the BroadcastCustomEvent bus).

import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { WebSocketServer } from "ws";

const here = path.dirname(fileURLToPath(import.meta.url));

export const PLUGIN_UUID = "com.saloeater.mount-olympus-system-integration";
export const SD_PLUGIN_DIR = path.resolve(here, "..", "..", `${PLUGIN_UUID}.sdPlugin`);
const DEVICE = "harness-device";
const MOB = "mob-deck-v1";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function until(predicate, what, timeoutMs = 30_000) {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) {
			throw new Error(`timed out waiting for: ${what}`);
		}
		await sleep(2);
	}
}

function listen(server, port) {
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, "127.0.0.1", () => resolve(server.address().port));
	});
}

/** The Stream Deck app, as far as a plugin can tell. Counts everything the plugin sends it. */
export class FakeStreamDeck {
	counts = {};
	bytes = 0;
	globalSettings = {};
	actionSettings = new Map();
	visible = new Map();
	/** Last title the plugin put on each key. */
	titles = new Map();
	socket;

	async start() {
		this.http = http.createServer();
		this.wss = new WebSocketServer({ server: this.http });
		this.wss.on("connection", (socket) => {
			this.socket = socket;
			socket.on("message", (raw) => this.onMessage(raw.toString()));
		});
		this.port = await listen(this.http, 0);
	}

	onMessage(raw) {
		const msg = JSON.parse(raw);
		this.counts[msg.event] = (this.counts[msg.event] ?? 0) + 1;
		this.bytes += raw.length;

		switch (msg.event) {
			case "getGlobalSettings":
				// Stream Deck 7.1+ echoes the request id; the reply is the same event an edit in a
				// property inspector produces.
				this.send({ event: "didReceiveGlobalSettings", id: msg.id, payload: { settings: this.globalSettings } });
				break;
			case "setGlobalSettings":
				this.globalSettings = msg.payload;
				break;
			case "getSettings": {
				const key = this.visible.get(msg.context);
				if (key !== undefined) {
					this.send({ ...this.keyEvent("didReceiveSettings", msg.context, key), id: msg.id });
				}
				break;
			}
			case "setTitle":
				this.titles.set(msg.context, msg.payload.title);
				break;
			case "setSettings":
				this.actionSettings.set(msg.context, msg.payload);
				break;
		}
	}

	total() {
		return Object.values(this.counts).reduce((a, b) => a + b, 0);
	}

	count(event) {
		return this.counts[event] ?? 0;
	}

	send(obj) {
		this.socket?.send(JSON.stringify(obj));
	}

	keyEvent(event, context, key) {
		return {
			event,
			action: `${PLUGIN_UUID}.${key.action}`,
			context,
			device: DEVICE,
			payload: {
				controller: "Keypad",
				coordinates: { column: key.column, row: key.row },
				isInMultiAction: false,
				settings: this.actionSettings.get(context) ?? {},
				state: 0
			}
		};
	}

	/** `action` is the UUID suffix: next-stage, prev-stage, current-stage, stage-button, scene-event. */
	appear(context, action, column, row, settings = {}) {
		const key = { action, column, row };
		this.visible.set(context, key);
		this.actionSettings.set(context, settings);
		this.send(this.keyEvent("willAppear", context, key));
	}

	disappear(context) {
		const key = this.visible.get(context);
		if (key === undefined) {
			return;
		}
		this.send(this.keyEvent("willDisappear", context, key));
		this.visible.delete(context);
	}

	/** What picking another value in a key's property inspector looks like to the plugin. */
	editSettings(context, settings) {
		this.actionSettings.set(context, settings);
		this.send(this.keyEvent("didReceiveSettings", context, this.visible.get(context)));
	}

	piAppear(context) {
		const key = this.visible.get(context);
		this.send({ event: "propertyInspectorDidAppear", action: `${PLUGIN_UUID}.${key.action}`, context, device: DEVICE });
	}

	piDisappear(context) {
		const key = this.visible.get(context);
		this.send({ event: "propertyInspectorDidDisappear", action: `${PLUGIN_UUID}.${key.action}`, context, device: DEVICE });
	}

	piSend(context, payload) {
		const key = this.visible.get(context);
		this.send({ event: "sendToPlugin", action: `${PLUGIN_UUID}.${key.action}`, context, payload });
	}

	/** What an edit of a `global` field in a property inspector looks like to the plugin. */
	editGlobalSettings(settings) {
		this.globalSettings = settings;
		this.send({ event: "didReceiveGlobalSettings", payload: { settings } });
	}

	registrationInfo() {
		return {
			application: { font: "sans-serif", language: "en", platform: "mac", platformVersion: "14.0.0", version: "7.1.0.22000" },
			colors: {},
			devicePixelRatio: 2,
			devices: [{ id: DEVICE, name: "Harness", size: { columns: 5, rows: 3 }, type: 0 }],
			plugin: { uuid: PLUGIN_UUID, version: "0.0.0.0" }
		};
	}

	async stop() {
		this.socket?.terminate();
		this.wss.close();
		await new Promise((resolve) => this.http.close(resolve));
	}
}

/**
 * obs-websocket v5, just enough of it: Hello/Identify/Identified, and BroadcastCustomEvent fanned
 * out to every client including the sender. The "controls page" is simulated on the same bus.
 */
export class FakeObs {
	sessions = 0; // identified connections, ever
	requests = 0;
	clients = new Set();
	/** When true, requests are accepted but never answered: an OBS that stopped responding. */
	mute = false;
	page = {
		live: false,
		rev: 1,
		seq: 0,
		phase: "selling",
		buttons: [
			{ id: "faceCam:swap", label: "Swap Cam" },
			{ id: "faceCam:hide", label: "Hide Cam" }
		],
		active: { stash_or_pass: false }
	};

	constructor(port) {
		this.port = port;
	}

	static async freePort() {
		const probe = http.createServer();
		const port = await listen(probe, 0);
		await new Promise((resolve) => probe.close(resolve));
		return port;
	}

	get url() {
		return `ws://127.0.0.1:${this.port}`;
	}

	get running() {
		return this.http !== undefined;
	}

	async start() {
		this.http = http.createServer();
		this.wss = new WebSocketServer({ server: this.http, handleProtocols: () => "obswebsocket.json" });
		this.wss.on("connection", (socket) => {
			this.clients.add(socket);
			socket.on("close", () => this.clients.delete(socket));
			socket.on("error", () => {});
			socket.on("message", (raw) => this.onMessage(socket, JSON.parse(raw.toString())));
			socket.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: "5.5.0", rpcVersion: 1 } }));
		});
		await listen(this.http, this.port);
	}

	onMessage(socket, { op, d }) {
		if (op === 1) {
			this.sessions++;
			socket.identified = true;
			socket.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
			return;
		}

		if (op !== 6) {
			return;
		}

		this.requests++;
		if (this.mute) {
			return;
		}

		if (d.requestType === "BroadcastCustomEvent") {
			this.broadcast(d.requestData.eventData);
			this.pageReceives(d.requestData.eventData);
		}
		socket.send(JSON.stringify({ op: 7, d: { requestType: d.requestType, requestId: d.requestId, requestStatus: { result: true, code: 100 } } }));
	}

	identifiedClients() {
		return [...this.clients].filter((c) => c.identified).length;
	}

	broadcast(eventData) {
		const frame = JSON.stringify({ op: 5, d: { eventType: "CustomEvent", eventIntent: 1, eventData } });
		for (const client of this.clients) {
			if (client.identified) {
				client.send(frame);
			}
		}
	}

	pageReceives(data) {
		if (!this.page.live || data?.mob !== MOB || data.kind !== "cmd") {
			return;
		}
		if (data.cmd === "describe") {
			this.pageSendsVocab();
		}
		if (data.cmd === "describe" || data.cmd === "ping") {
			this.pageSendsState();
		}
	}

	pageSendsState() {
		const { phase, buttons, active } = this.page;
		this.broadcast({ mob: MOB, kind: "state", src: "page-harness", protocol: 1, seq: ++this.page.seq, phase, transitioning: false, obsConnected: true, active, buttons });
	}

	pageSendsVocab() {
		this.broadcast({
			mob: MOB,
			kind: "vocab",
			src: "page-harness",
			protocol: 1,
			rev: this.page.rev,
			stages: ["selling", "break_open", "results", "idle"].map((name) => ({ name, label: name.replace("_", " ") })),
			sceneEvents: [
				{ name: "stash_or_pass", label: "Stash or Pass", latching: true },
				{ name: "sold", label: "Sold" }
			]
		});
	}

	/** `graceful` closes with a close frame (OBS quit); otherwise the TCP socket just dies. */
	async stop(graceful = true) {
		for (const client of this.clients) {
			if (graceful) {
				client.close(1001, "Server stopping");
			} else {
				client.terminate();
			}
		}
		this.wss.close();
		const server = this.http;
		this.http = undefined;
		server.closeAllConnections?.();
		await new Promise((resolve) => server.close(resolve));
		await until(() => this.clients.size === 0, "obs clients to go away");
	}
}

/** The real built bundle, run the way Stream Deck runs it, with the probe preloaded. */
export class PluginProcess {
	pending = new Map();
	nextId = 1;
	stderr = "";

	constructor(streamDeck, { timeScale = 1 } = {}) {
		this.streamDeck = streamDeck;
		this.timeScale = timeScale;
	}

	async start() {
		const bundle = path.join(SD_PLUGIN_DIR, "bin", "plugin.js");
		if (!fs.existsSync(bundle)) {
			throw new Error(`no bundle at ${bundle} - run "npm run build" first`);
		}

		// A private copy: the SDK writes logs to <cwd>/logs and derives the log name from the cwd's
		// folder name, so the working directory has to look like the real one but must not be it.
		this.root = fs.mkdtempSync(path.join(os.tmpdir(), "mob-leak-"));
		this.cwd = path.join(this.root, `${PLUGIN_UUID}.sdPlugin`);
		fs.mkdirSync(path.join(this.cwd, "bin"), { recursive: true });
		fs.copyFileSync(path.join(SD_PLUGIN_DIR, "manifest.json"), path.join(this.cwd, "manifest.json"));
		fs.copyFileSync(bundle, path.join(this.cwd, "bin", "plugin.js"));
		fs.copyFileSync(path.join(SD_PLUGIN_DIR, "bin", "package.json"), path.join(this.cwd, "bin", "package.json"));

		const args = [
			"--expose-gc",
			"--import",
			path.join(here, "probe.mjs"),
			path.join(this.cwd, "bin", "plugin.js"),
			"-port",
			String(this.streamDeck.port),
			"-pluginUUID",
			PLUGIN_UUID,
			"-registerEvent",
			"registerPlugin",
			"-info",
			JSON.stringify(this.streamDeck.registrationInfo())
		];

		this.child = spawn(process.execPath, args, {
			cwd: this.cwd,
			env: { ...process.env, LEAK_PROBE_TIME_SCALE: String(this.timeScale) },
			stdio: ["ignore", "ignore", "pipe", "ipc"]
		});
		this.child.stderr.on("data", (chunk) => (this.stderr += chunk));
		this.child.on("message", (msg) => {
			this.pending.get(msg.id)?.(msg);
			this.pending.delete(msg.id);
		});
		this.child.on("exit", (code, signal) => (this.exited = { code, signal }));

		await until(() => this.streamDeck.count("registerPlugin") > 0 || this.exited, "plugin to register");
		if (this.exited) {
			throw new Error(`plugin exited at startup: ${this.stderr}`);
		}
	}

	sample(snapshot) {
		const id = this.nextId++;
		return new Promise((resolve) => {
			this.pending.set(id, resolve);
			this.child.send({ cmd: "sample", id, snapshot });
		});
	}

	logBytes() {
		const dir = path.join(this.cwd, "logs");
		if (!fs.existsSync(dir)) {
			return 0;
		}
		return fs.readdirSync(dir).reduce((sum, name) => sum + fs.statSync(path.join(dir, name)).size, 0);
	}

	logTail(lines = 12) {
		const file = path.join(this.cwd, "logs", `${PLUGIN_UUID}.0.log`);
		return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").slice(-lines) : [];
	}

	async stop() {
		if (!this.exited) {
			this.child.kill("SIGKILL");
			await until(() => this.exited, "plugin to exit");
		}
		fs.rmSync(this.root, { recursive: true, force: true });
	}
}

/**
 * Counts listeners that live INSIDE the bundle, where no outside hook can reach, by reading a heap
 * snapshot. Property names survive minification, so the shapes are recognisable:
 *   eventemitter3 (obs-websocket-js): a listener is an object with `fn`, `context` and `once`.
 *   @elgato/utils EventEmitter (the Stream Deck connection): `{ listener }` or `{ listener, once }`.
 * Also returns an object count per constructor name, for "what grew" diffs.
 */
export function analyseSnapshot(file) {
	const snap = JSON.parse(fs.readFileSync(file, "utf8"));
	fs.rmSync(file);

	const { node_fields: nf, edge_fields: ef, node_types: nt, edge_types: et } = snap.snapshot.meta;
	const nodeSize = nf.length;
	const edgeSize = ef.length;
	const [nType, nName, nEdges] = [nf.indexOf("type"), nf.indexOf("name"), nf.indexOf("edge_count")];
	const [eType, eName] = [ef.indexOf("type"), ef.indexOf("name_or_index")];
	const objectType = nt[0].indexOf("object");
	const closureType = nt[0].indexOf("closure");
	const propertyType = et[0].indexOf("property");
	const { nodes, edges, strings } = snap;

	const want = new Map(["fn", "context", "once", "listener", "__proto__"].map((s) => [strings.indexOf(s), s]));
	let ee3Listeners = 0;
	let sdkListeners = 0;
	const classes = {};

	let edge = 0;
	for (let n = 0; n < nodes.length; n += nodeSize) {
		const type = nodes[n + nType];
		const edgeCount = nodes[n + nEdges];

		if (type === objectType || type === closureType) {
			const name = type === closureType ? "(closure)" : strings[nodes[n + nName]];
			classes[name] = (classes[name] ?? 0) + 1;
		}

		if (type === objectType) {
			const has = {};
			let properties = 0;
			for (let e = edge; e < edge + edgeCount * edgeSize; e += edgeSize) {
				if (edges[e + eType] !== propertyType) {
					continue;
				}
				const known = want.get(edges[e + eName]);
				if (known !== "__proto__") {
					properties++;
				}
				if (known !== undefined) {
					has[known] = true;
				}
			}

			if (has.fn && has.context && has.once && properties === 3) {
				ee3Listeners++;
			} else if (has.listener && properties === (has.once ? 2 : 1)) {
				sdkListeners++;
			}
		}

		edge += edgeCount * edgeSize;
	}

	return { ee3Listeners, sdkListeners, classes };
}
