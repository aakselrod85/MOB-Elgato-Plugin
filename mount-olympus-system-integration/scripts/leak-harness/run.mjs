#!/usr/bin/env node
// Drives the BUILT plugin bundle (bin/plugin.js, exactly what ships) against a stubbed Stream Deck
// app and a stubbed OBS, through repeated scenarios, and prints heap / RSS / handle / listener
// numbers taken before and after, with a forced GC before every sample.
//
//   npm run build
//   node scripts/leak-harness/run.mjs                 # every scenario except the soaks
//   node scripts/leak-harness/run.mjs obs-flap        # one scenario
//   node scripts/leak-harness/run.mjs --snapshots     # also count listeners inside the bundle
//                                                     # (heap snapshots; RSS is not meaningful then)
//   node scripts/leak-harness/run.mjs --list
//
// Nothing here is part of the plugin; see docs/memory-leak-research.md.

import os from "node:os";
import path from "node:path";

import { analyseSnapshot, FakeObs, FakeStreamDeck, PluginProcess, sleep, until } from "./stubs.mjs";

const SNAPSHOTS = process.argv.includes("--snapshots");

/** Reconnect and liveness timers are 2-5 s; 50x turns 300 reconnect attempts into 30 s. */
const FAST = 50;

const KEYS = [
	["k-next", "next-stage", 0, 0],
	["k-prev", "prev-stage", 1, 0],
	["k-current", "current-stage", 2, 0],
	["k-button-1", "stage-button", 0, 1],
	["k-button-2", "stage-button", 1, 1],
	["k-button-3", "stage-button", 2, 1]
];

class Run {
	samples = [];

	constructor(name, { timeScale = FAST, obsUp = false, pageLive = false, keys = KEYS } = {}) {
		Object.assign(this, { name, timeScale, obsUp, pageLive, keys });
	}

	async open() {
		this.sd = new FakeStreamDeck();
		await this.sd.start();
		this.obs = new FakeObs(await FakeObs.freePort());
		this.obs.page.live = this.pageLive;
		this.sd.globalSettings = { obsUrl: this.obs.url };
		if (this.obsUp) {
			await this.obs.start();
		}

		this.plugin = new PluginProcess(this.sd, { timeScale: this.timeScale });
		await this.plugin.start();
		for (const [context, action, column, row, settings] of this.keys) {
			this.sd.appear(context, action, column, row, settings);
		}
		if (this.obsUp) {
			await until(() => this.obs.identifiedClients() === 1, "plugin to connect to obs");
		}
		await this.quiet();
	}

	/** Waits until the plugin has stopped talking to the Stream Deck stub for `ms`. */
	async quiet(ms = 150) {
		// The 5 s reconnect dial reads the global settings each time; that is the idle heartbeat,
		// not activity to wait out.
		const busy = () => this.sd.total() - this.sd.count("getGlobalSettings");
		let last = -1;
		while (last !== busy()) {
			last = busy();
			await sleep(ms);
		}
	}

	async sample(label, extra = {}) {
		// Writing a heap snapshot leaves the process with a permanently larger RSS, so the memory
		// numbers come from a run without snapshots and the in-bundle listener counts from a
		// second run with `--snapshots`.
		const file = SNAPSHOTS ? path.join(os.tmpdir(), `mob-leak-${process.pid}-${this.samples.length}.heapsnapshot`) : undefined;
		const s = await this.plugin.sample(file);
		const heap = SNAPSHOTS ? analyseSnapshot(file) : { ee3Listeners: "-", sdkListeners: "-", classes: {} };
		this.samples.push({
			label,
			...extra,
			...s,
			...heap,
			sdMessages: { ...this.sd.counts },
			sdBytes: this.sd.bytes,
			obsSessions: this.obs.sessions,
			obsRequests: this.obs.requests,
			logBytes: this.plugin.logBytes()
		});
		return this.samples.at(-1);
	}

	async close() {
		this.logTail = this.plugin.logTail();
		await this.plugin.stop();
		if (this.obs.running) {
			await this.obs.stop();
		}
		await this.sd.stop();
	}
}

const scenarios = {
	// OBS closed, which is the normal state for most of the day: one failed dial every 5 s.
	"obs-down": {
		about: "600 failed reconnect attempts while OBS is closed (5 s apart, time x50)",
		async run() {
			const r = new Run("obs-down");
			await r.open();
			const attempts = () => r.sd.count("getGlobalSettings");
			const reach = (n) => until(() => attempts() >= n, `${n} attempts`, 120_000);

			await reach(60);
			await r.sample("after 60 (warm-up)", { cycles: attempts() });
			await reach(360);
			await r.sample("after 360", { cycles: attempts() });
			await reach(660);
			await r.sample("after 660", { cycles: attempts() });
			await r.close();
			return r;
		}
	},

	// Same thing for five times as long, to tell a slow leak from a heap that is still settling.
	"obs-down-long": {
		soak: true,
		about: "3000 failed reconnect attempts while OBS is closed (5 s apart, time x50) = 4 h 10 min of plugin time",
		async run() {
			const r = new Run("obs-down-long");
			await r.open();
			const attempts = () => r.sd.count("getGlobalSettings");
			for (const n of [60, 660, 1260, 1860, 2460, 3060]) {
				await until(() => attempts() >= n, `${n} attempts`, 600_000);
				await r.sample(`after ${n}`, { cycles: attempts() });
			}
			await r.close();
			return r;
		}
	},

	// OBS started and quit over and over, alternating a clean close with a dead socket.
	"obs-flap": {
		about: "300 OBS connect/disconnect cycles (alternating clean close / killed socket), controls page live, 6 keys visible",
		async run() {
			const r = new Run("obs-flap", { pageLive: true });
			await r.open();
			let done = 0;
			const cycle = async (n) => {
				for (let i = 0; i < n; i++) {
					await r.obs.start();
					await until(() => r.obs.identifiedClients() === 1, "plugin to reconnect");
					await sleep(15); // let describe/state/vocab and the repaint go through
					await r.obs.stop(done % 2 === 0);
					done++;
				}
				await r.quiet();
			};

			await cycle(30);
			await r.sample("after 30 (warm-up)", { cycles: done });
			await cycle(150);
			await r.sample("after 180", { cycles: done });
			await cycle(150);
			await r.sample("after 330", { cycles: done });
			await r.close();
			return r;
		}
	},

	// Profile/page switching: keys come and go. Half the cycles reuse contexts, half use new ones,
	// so a cache keyed by context that never shrinks would show.
	"appear-disappear": {
		about: "400 willAppear/willDisappear cycles of 6 keys (every other cycle with brand-new contexts), OBS up, controls page live",
		async run() {
			const r = new Run("appear-disappear", { obsUp: true, pageLive: true, keys: [] });
			await r.open();
			let done = 0;
			const cycle = async (n) => {
				for (let i = 0; i < n; i++) {
					const suffix = done % 2 === 0 ? "" : `-${done}`;
					for (const [context, action, column, row] of KEYS) {
						r.sd.appear(context + suffix, action, column, row);
					}
					await sleep(4);
					for (const [context] of KEYS) {
						r.sd.disappear(context + suffix);
					}
					await sleep(2);
					done++;
				}
				await r.quiet();
			};

			await cycle(40);
			await r.sample("after 40 (warm-up)", { cycles: done });
			await cycle(200);
			await r.sample("after 240", { cycles: done });
			await cycle(200);
			await r.sample("after 440", { cycles: done });
			await r.close();
			return r;
		}
	},

	"pi-open-close": {
		about: "400 property-inspector open / datasource request / close cycles, OBS up, controls page live",
		async run() {
			const r = new Run("pi-open-close", { obsUp: true, pageLive: true });
			await r.open();
			let done = 0;
			const cycle = async (n) => {
				for (let i = 0; i < n; i++) {
					r.sd.piAppear("k-next");
					r.sd.piSend("k-next", { event: "getSceneEvents" });
					r.sd.piSend("k-next", { event: "getStages", isRefresh: true });
					await sleep(4);
					r.sd.piDisappear("k-next");
					await sleep(2);
					done++;
				}
				await r.quiet();
			};

			await cycle(40);
			await r.sample("after 40 (warm-up)", { cycles: done });
			await cycle(200);
			await r.sample("after 240", { cycles: done });
			await cycle(200);
			await r.sample("after 440", { cycles: done });
			await r.close();
			return r;
		}
	},

	// A busy stream: the controls page changes stage / buttons constantly and re-publishes vocab.
	"state-churn": {
		about: "2000 state changes from the controls page (stage, buttons, latch) + a new vocabulary revision every 50th",
		async run() {
			const r = new Run("state-churn", { obsUp: true, pageLive: true });
			await r.open();
			const phases = ["selling", "break_open", "results", "idle"];
			let done = 0;
			const cycle = async (n) => {
				for (let i = 0; i < n; i++) {
					r.obs.page.phase = phases[done % phases.length];
					r.obs.page.buttons = done % 3 === 0 ? [] : [{ id: `b:${done % 5}`, label: `Button ${done % 5}` }];
					r.obs.page.active = { stash_or_pass: done % 2 === 0 };
					r.obs.pageSendsState();
					if (done % 50 === 0) {
						r.obs.page.rev++;
						r.obs.pageSendsVocab();
					}
					await sleep(3);
					done++;
				}
				await r.quiet();
			};

			await cycle(200);
			await r.sample("after 200 (warm-up)", { cycles: done });
			await cycle(1000);
			await r.sample("after 1200", { cycles: done });
			await cycle(1000);
			await r.sample("after 2200", { cycles: done });
			await r.close();
			return r;
		}
	},

	// OBS is connected but has stopped answering (frozen UI thread, modal dialog, heavy load). The
	// liveness ping keeps firing every 2 s and every call waits for a reply that never comes.
	"obs-hung": {
		about: "OBS connected but not answering: 1000 unanswered liveness pings (2 s apart, time x50), then OBS closes",
		async run() {
			const r = new Run("obs-hung", { obsUp: true });
			await r.open();
			r.obs.mute = true;
			const base = r.obs.requests;
			const reach = (n) => until(() => r.obs.requests - base >= n, `${n} pings`, 120_000);

			await reach(100);
			await r.sample("after 100 (warm-up)", { cycles: r.obs.requests - base });
			await reach(600);
			await r.sample("after 600", { cycles: r.obs.requests - base });
			await reach(1100);
			await r.sample("after 1100", { cycles: r.obs.requests - base });
			await r.obs.stop(false);
			await sleep(300);
			await r.sample("after OBS closed", { cycles: r.obs.requests - base });
			await r.close();
			return r;
		}
	},

	// The OBS URL or password is edited in a property inspector while OBS is connected.
	"settings-edit": {
		about: "one edit of the OBS password in a property inspector while connected, then 25 minutes of plugin time (x50) with OBS simply left running",
		async run() {
			const r = new Run("settings-edit", { obsUp: true, pageLive: true });
			await r.open();
			await sleep(60_000 / FAST);
			await r.sample("1 min connected, before the edit", { cycles: r.obs.sessions });

			r.sd.editGlobalSettings({ ...r.sd.globalSettings, obsPassword: "changed" });
			await sleep((5 * 60_000) / FAST);
			await r.sample("5 min after the edit", { cycles: r.obs.sessions });
			await sleep((10 * 60_000) / FAST);
			await r.sample("15 min after", { cycles: r.obs.sessions });
			await sleep((10 * 60_000) / FAST);
			await r.sample("25 min after", { cycles: r.obs.sessions });
			await r.close();
			return r;
		}
	},

	// Scene Event keys on a visible page, nothing else happening, REAL time. OBS is closed.
	"scene-event-1": { about: "1 Scene Event key visible, OBS closed, nothing else happening, 20 s of real time", run: () => sceneEventKeys(1) },
	"scene-event-2": { about: "2 Scene Event keys visible, OBS closed, nothing else happening, 20 s of real time", run: () => sceneEventKeys(2) },

	// The legitimate path that must keep working: an edit in the property inspector repaints the key.
	"scene-event-edit": {
		about: "300 edits of a Scene Event key's event in its property inspector; each must repaint the key with the new name",
		async run() {
			const r = new Run("scene-event-edit", { obsUp: true, pageLive: true, keys: [["k-event", "scene-event", 0, 2, { eventName: "sold" }]] });
			await r.open();
			const expected = { sold: "Sold", stash_or_pass: "Stash or\nPass" };
			let done = 0;
			const cycle = async (n) => {
				for (let i = 0; i < n; i++) {
					const eventName = done % 2 === 0 ? "stash_or_pass" : "sold";
					r.sd.editSettings("k-event", { eventName });
					await until(() => r.sd.titles.get("k-event") === expected[eventName], `key title "${expected[eventName]}" after edit ${done} (is "${r.sd.titles.get("k-event")}")`, 5_000);
					done++;
				}
				await r.quiet();
			};

			await cycle(20);
			await r.sample("after 20 (warm-up)", { cycles: done });
			await cycle(150);
			await r.sample("after 170", { cycles: done });
			await cycle(150);
			await r.sample("after 320", { cycles: done });
			r.note = `every edit repainted the key with the new name; getSettings sent: ${r.sd.count("getSettings")}`;
			await r.close();
			return r;
		}
	},

	// Real-time controls: what an idle plugin costs with no Scene Event key on screen.
	"soak-obs-down": { soak: true, about: "REAL time, 10 minutes, OBS closed, 6 keys visible (no Scene Event key)", run: () => soak(false) },
	"soak-live": { soak: true, about: "REAL time, 10 minutes, OBS up, controls page live and heartbeating every 2 s, 6 keys visible (no Scene Event key)", run: () => soak(true) }
};

async function sceneEventKeys(count) {
	const keys = Array.from({ length: count }, (_, i) => [`k-event-${i}`, "scene-event", i, 2, { eventName: "sold" }]);
	const r = new Run(`scene-event-${count}`, { timeScale: 1, keys: [] });
	await r.open();
	for (const key of keys) {
		r.sd.appear(...key);
	}

	const started = Date.now();
	await sleep(2_000);
	await r.sample("after 2 s", { cycles: r.sd.count("getSettings") });
	await sleep(8_000);
	await r.sample("after ~10 s", { cycles: r.sd.count("getSettings") });
	await sleep(8_000);
	const last = await r.sample("after ~20 s", { cycles: r.sd.count("getSettings") });
	r.note = `${Math.round(r.sd.total() / ((Date.now() - started) / 1000))} messages/second from the plugin to the Stream Deck app on average (${JSON.stringify(last.sdMessages)})`;
	await r.close();
	return r;
}

async function soak(live) {
	const r = new Run(live ? "soak-live" : "soak-obs-down", { timeScale: 1, obsUp: live, pageLive: live });
	await r.open();
	const beat = live ? setInterval(() => r.obs.pageSendsState(), 2_000) : undefined;

	await sleep(60_000);
	await r.sample("after 1 min", { cycles: 1 });
	await sleep(4 * 60_000);
	await r.sample("after 5 min", { cycles: 5 });
	await sleep(5 * 60_000);
	await r.sample("after 10 min", { cycles: 10 });
	clearInterval(beat);
	await r.close();
	return r;
}

// --- reporting -----------------------------------------------------------------------------------
const kb = (bytes) => `${(bytes / 1024).toFixed(0)} KB`;

function report(r, about) {
	const s = r.samples;
	const first = s[0];
	const last = s.at(-1);
	const rows = [
		["cycles so far", (x) => x.cycles],
		["heap used", (x) => kb(x.heapUsed), (x) => x.heapUsed],
		["RSS", (x) => kb(x.rss), (x) => x.rss],
		["external", (x) => kb(x.external), (x) => x.external],
		["active handles", (x) => `${x.handles} ${JSON.stringify(x.handleTypes)}`],
		["pending timeouts / intervals", (x) => `${x.pendingTimeouts} / ${x.pendingIntervals}`],
		["node:events emitters / listeners", (x) => `${x.nodeEmitters} / ${x.nodeListeners}`],
		["eventemitter3 listeners (OBS client)", (x) => x.ee3Listeners],
		["SDK connection listeners", (x) => x.sdkListeners],
		["OBS sessions opened / requests", (x) => `${x.obsSessions} / ${x.obsRequests}`],
		["messages to Stream Deck", (x) => Object.values(x.sdMessages).reduce((a, b) => a + b, 0)],
		["plugin log size", (x) => kb(x.logBytes)]
	];

	console.log(`\n### ${r.name}\n\n${about}. Time scale x${r.timeScale}.\n`);
	console.log(`| metric | ${s.map((x) => x.label).join(" | ")} |`);
	console.log(`|---|${s.map(() => "---").join("|")}|`);
	for (const [label, show] of rows) {
		console.log(`| ${label} | ${s.map(show).join(" | ")} |`);
	}

	const cycles = last.cycles - first.cycles;
	if (cycles > 0) {
		console.log(`\nFirst to last sample: heap ${((last.heapUsed - first.heapUsed) / cycles).toFixed(1)} bytes/cycle, RSS ${((last.rss - first.rss) / cycles).toFixed(1)} bytes/cycle over ${cycles} cycles.`);
	}
	console.log(`Messages to Stream Deck by type at the end: ${JSON.stringify(last.sdMessages)}`);

	const grew = Object.entries(last.classes)
		.map(([name, count]) => [name, count - (first.classes[name] ?? 0)])
		.filter(([, delta]) => delta >= 20)
		.sort((a, b) => b[1] - a[1])
		.slice(0, 6);
	if (SNAPSHOTS) {
		console.log(`Object types that grew by 20+ instances, first to last: ${grew.length === 0 ? "none" : grew.map(([n, d]) => `${n} +${d}`).join(", ")}`);
	}
	if (r.note) {
		console.log(r.note);
	}
	console.log(`\nLast log lines:\n\n\`\`\`\n${r.logTail.join("\n")}\n\`\`\``);
}

const args = process.argv.slice(2).filter((a) => a !== "--snapshots");
if (args.includes("--list")) {
	for (const [name, { about }] of Object.entries(scenarios)) {
		console.log(`${name.padEnd(18)} ${about}`);
	}
	process.exit(0);
}

const chosen = args.length > 0 ? args : Object.keys(scenarios).filter((name) => !scenarios[name].soak);
console.log(`node ${process.version}, ${os.platform()} ${os.arch()}, snapshots ${SNAPSHOTS ? "on (ignore RSS)" : "off"}`);
for (const name of chosen) {
	const scenario = scenarios[name];
	if (scenario === undefined) {
		console.error(`unknown scenario "${name}" (try --list)`);
		process.exit(1);
	}
	report(await scenario.run(), scenario.about);
}
process.exit(0);
