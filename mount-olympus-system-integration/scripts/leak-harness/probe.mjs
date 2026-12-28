// Preloaded into the plugin's Node process by run.mjs (`node --expose-gc --import probe.mjs`).
// It does NOT touch the plugin bundle: it only observes the process from the outside and answers
// "sample" requests from the harness over the IPC channel.
//
// Two things it changes about the process, both opt-in and both stated in the report:
//   * LEAK_PROBE_TIME_SCALE=N  compresses time N-fold (setTimeout/setInterval delays divided by N,
//     Date.now() running N times faster) so that hundreds of 5-second reconnect attempts fit in a
//     minute. With N=1 (the default) nothing is patched.
//   * node:events listeners are counted by remembering every EventEmitter that gets a listener.

import { EventEmitter } from "node:events";
import v8 from "node:v8";

const realSetImmediate = globalThis.setImmediate;
const scale = Number(process.env.LEAK_PROBE_TIME_SCALE ?? 1);

// Timers are wrapped unconditionally so pending ones can be counted: the plugin unref()s its
// timers, which hides them from process.getActiveResourcesInfo().
const pendingTimeouts = new Set();
const pendingIntervals = new Set();
{
	const realSetTimeout = globalThis.setTimeout;
	const realSetInterval = globalThis.setInterval;
	const realClearTimeout = globalThis.clearTimeout;

	globalThis.setTimeout = (fn, ms = 0, ...args) => {
		const timer = realSetTimeout(() => {
			pendingTimeouts.delete(timer);
			fn(...args);
		}, ms / scale);
		pendingTimeouts.add(timer);
		return timer;
	};
	globalThis.setInterval = (fn, ms = 0, ...args) => {
		const timer = realSetInterval(fn, ms / scale, ...args);
		pendingIntervals.add(timer);
		return timer;
	};
	// Node lets either clear function cancel either kind.
	globalThis.clearTimeout = globalThis.clearInterval = (timer) => {
		pendingTimeouts.delete(timer);
		pendingIntervals.delete(timer);
		realClearTimeout(timer);
	};
}

if (scale !== 1) {
	const realNow = Date.now;
	const t0 = realNow();
	Date.now = () => Math.round(t0 + (realNow() - t0) * scale);
}

// --- node:events bookkeeping -------------------------------------------------------------------
const seen = new WeakSet();
const emitters = new Set(); // of WeakRef<EventEmitter>

for (const method of ["on", "addListener", "once", "prependListener", "prependOnceListener"]) {
	const original = EventEmitter.prototype[method];
	EventEmitter.prototype[method] = function (...args) {
		if (!seen.has(this)) {
			seen.add(this);
			emitters.add(new WeakRef(this));
		}
		return original.apply(this, args);
	};
}

function countNodeListeners() {
	let live = 0;
	let listeners = 0;
	for (const ref of emitters) {
		const emitter = ref.deref();
		if (emitter === undefined) {
			emitters.delete(ref);
			continue;
		}

		let own = 0;
		for (const name of emitter.eventNames()) {
			own += emitter.listenerCount(name);
		}
		if (own > 0) {
			live++;
			listeners += own;
		}
	}
	return { live, listeners };
}

function tally(names) {
	const out = {};
	for (const name of names) {
		out[name] = (out[name] ?? 0) + 1;
	}
	return out;
}

async function settle() {
	// Several rounds: a finalizer or a weak callback can free more on the following pass.
	for (let i = 0; i < 5; i++) {
		globalThis.gc();
		await new Promise((resolve) => realSetImmediate(resolve));
	}
}

process.on("message", async (msg) => {
	if (msg?.cmd !== "sample") {
		return;
	}

	await settle();
	const memory = process.memoryUsage();
	const handles = process._getActiveHandles();
	const node = countNodeListeners();

	// Written AFTER the numbers above are taken, so the snapshot's own cost is not in them. The
	// harness parses the file; parsing it here would allocate inside the heap being measured.
	if (msg.snapshot) {
		v8.writeHeapSnapshot(msg.snapshot);
		await settle();
	}

	process.send({
		id: msg.id,
		heapUsed: memory.heapUsed,
		heapTotal: memory.heapTotal,
		rss: memory.rss,
		external: memory.external,
		arrayBuffers: memory.arrayBuffers,
		handles: handles.length,
		handleTypes: tally(handles.map((h) => h?.constructor?.name ?? "?")),
		pendingTimeouts: pendingTimeouts.size,
		pendingIntervals: pendingIntervals.size,
		nodeEmitters: node.live,
		nodeListeners: node.listeners
	});
});
