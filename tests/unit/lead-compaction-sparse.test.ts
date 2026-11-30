import { test, expect, vi } from "vitest";
import { HOLD_STAGES, otherMs } from "../../server/lead-compaction-stages.js";
import { mkdirSync, writeFileSync, readFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { AsyncResource } from "node:async_hooks";
import { nativeFixture } from "../helpers/lead-compaction-fixture.js";
import {
	createSparseHostPorts,
	type SparseLibrary,
	type SparsePrefixCacheLike,
} from "../../server/lead-compaction-sparse.js";
import { LeadCompactionHost, type LeadHostPorts } from "../../server/lead-compaction-host.js";
import { createLeadChecks } from "../../server/lead-compaction-checks.js";
import {
	coldNativeApply,
	nativeSourceVerifier,
	nativePrefixVerifier,
	nativeRecoveryInspection,
} from "../../server/lead-compaction-cold.js";
import {
	nativeLeadAdmission,
	setNativeRecoveryPreflight,
	withNativeOpen,
	SessionManager,
} from "../../server/lead-compaction-runtime.js";
const root = process.env.PI_OPENVIKING_ROOT ?? join(userInfo().homedir, "projects/pi-openviking");
const load = (name: string) => import(/* @vite-ignore */ pathToFileURL(join(root, "src/v2", name)).href);
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
/** `prefixChecks`: the production prefix verifier (its worker and its proofs) instead of the direct-hash stub. */
async function setup(wrap?: (library: SparseLibrary) => SparseLibrary, options: { prefixChecks?: number[] } = {}) {
	const h = await nativeFixture({ inputHold: Promise.resolve(), leadingProtected: true });
	const dir = dirname(h.source),
		identitiesDir = join(dir, "identities");
	mkdirSync(join(identitiesDir, "ops"), { recursive: true });
	writeFileSync(join(identitiesDir, "ops", "identity.json"), JSON.stringify({ id: "ops", homeChat: h.source }), {
		mode: 0o600,
	});
	const rolloutStatePath = join(dir, "rollout.json");
	writeFileSync(rolloutStatePath, JSON.stringify({ phase: "v2" }), { mode: 0o600 });
	h.manager.appendCustomEntry("identity", { id: "ops" });
	for (let i = 0; i < 24; i++) {
		// A protected notice in the middle splits the plan into two runs, so it has a pause point (§4n).
		if (i === 12)
			h.manager.appendCustomMessageEntry("retained-injection", "protected native notice, middle", true, {
				protected: true,
			});
		h.manager.appendMessage({ role: "user", content: `synthetic ${i}`, timestamp: 1 });
		h.manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "x".repeat(40000) }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "fixture",
			usage,
			stopReason: "stop",
			timestamp: 1,
		});
	}
	h.manager.appendMessage({ role: "user", content: "retain current input", timestamp: 2 });
	h.session.refreshContext();
	const [native, validation, material, api, fake, handoffPlan] = await Promise.all([
		load("lead-sparse-native.ts"),
		load("lead-sparse-plan.ts"),
		load("lead-sparse-executor.ts"),
		load("lead-executor.ts"),
		import(/* @vite-ignore */ pathToFileURL(join(root, "tests/helpers/fake-openviking.ts")).href),
		load("lead-handoff-plan.ts"),
	]);
	const server = await fake.startFakeOpenViking({ unknownRead: "404" });
	const sdkModule = join(
		userInfo().homedir,
		"projects/pi-web-ui/node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
	);
	const config = {
		sdkModule,
		baseUrl: server.baseUrl,
		stateDir: dir,
		rolloutStatePath,
		identitiesDir,
		sessionsRoot: dir,
		planPath: join(dir, "plans.jsonl"),
		metricsPath: join(dir, "metrics.jsonl"),
	};
	const executor = api.createLeadExecutor(config, h.host);
	let library = {
		...native,
		...validation,
		...material,
		appendSparseNativeProgress: handoffPlan.appendSparseNativeProgress,
		sparseNativeStarted: handoffPlan.sparseNativeStarted,
		prepareLeadHandoffRecords: handoffPlan.prepareLeadHandoffRecords,
	} as SparseLibrary;
	if (wrap) library = wrap(library);
	const verifier = options.prefixChecks ? nativePrefixVerifier({ ...config, openVikingRoot: root }) : undefined;
	h.configurePorts({
		acknowledge: (prepared, result) => executor.acknowledge(prepared, result),
		sparse: createSparseHostPorts({
			library,
			captureFence: (id) => h.host.captureFence(id),
			resolveHome: (id) =>
				id === h.session.sessionId ? { source: h.source, role: "ops", bindingEpoch: 0 } : undefined,
			verifyPrefix: verifier
				? async (source, sid, n, digest) => {
						await verifier(source, sid, n, digest);
						options.prefixChecks!.push(verifier.parsedFrom(source, sid)!);
					}
				: async (source, _sid, n, digest) => {
						expect(hash(readFileSync(source).subarray(0, n))).toBe(digest);
					},
			...(verifier ? { primePrefix: verifier.prime } : {}),
			planPath: config.planPath,
		}),
	});
	return {
		...h,
		executor,
		server,
		native,
		api,
		library,
		config: { ...config, openVikingRoot: root },
		async closeAll() {
			await executor.close();
			await server.close();
			h.close();
		},
	};
}
test("§4n completed journal warmup never authorizes a later malformed consuming snapshot", async () => {
	let preparedJournal = false;
	const h = await setup((library) => ({
		...library,
		prepareLeadHandoffRecords: async (path) => {
			expect(h.host.admission.file(h.source).locked).toBe(false);
			await library.prepareLeadHandoffRecords(path);
			preparedJournal = true;
			appendFileSync(path!, "{");
		},
	}));
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		const before = readFileSync(h.source);
		h.session.getContextUsage = () => undefined;
		const result = await h.host.tryApply(ticket);
		expect(preparedJournal).toBe(true);
		expect(result.state).not.toBe("applied");
		expect(result.errorCode).toBeTruthy();
		expect(readFileSync(h.source).equals(before)).toBe(true);
		expect(readFileSync(h.config.planPath, "utf8").endsWith("{")).toBe(true);
		expect(h.modelCalls()).toBe(0);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("§4n cooperative journal preparation runs with real host ownership released, and held started reads hit the same cache", async () => {
	let preparations = 0;
	const cacheStates: unknown[] = [];
	const h = await setup((library) => ({
		...library,
		prepareLeadHandoffRecords: async (path) => {
			expect(h.host.admission.file(h.source).locked).toBe(false);
			preparations++;
			await library.prepareLeadHandoffRecords(path);
		},
		sparseNativeStarted: (path, planId, timing) => {
			const observed = timing ?? {};
			const result = library.sparseNativeStarted(path, planId, observed);
			cacheStates.push(observed.cache);
			return result;
		},
	}));
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		expect((await h.host.tryApply(ticket)).state).toBe("applied");
		expect(preparations).toBeGreaterThan(0);
		expect(cacheStates.length).toBeGreaterThan(0);
		expect(cacheStates.every((state) => state === "hit" || state === "tail")).toBe(true);
	} finally {
		await h.closeAll();
	}
}, 30000);
const markerPhases = (branch: readonly { type: string; customType?: string; data?: unknown }[]) =>
	branch
		.filter((e) => e.type === "custom" && e.customType === "openviking.lead-sparse")
		.map((e) => (e.data as { phase: string }).phase);
test("§4n a send arriving mid-application goes in at the next pause point, not after the whole shrink", async () => {
	const atPause = gate(),
		continueApply = gate();
	let pauses = 0,
		seenAtResume: { inputs: number; phases: string[] } | undefined;
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				pause: async (final: boolean) => {
					if (++pauses === 1) {
						atPause.resolve();
						await continueApply.promise;
					}
					const released = await (port.pause as (final: boolean) => Promise<boolean>)(final);
					if (released && !seenAtResume)
						seenAtResume = {
							inputs: h.handledInputs(),
							phases: markerPhases(h.session.sessionManager.getBranch()),
						};
					return released;
				},
			}),
	}));
	try {
		const before = readFileSync(h.source),
			prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		expect(prepared.strategy).toBe("sparse");
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const applying = h.host.tryApply(ticket);
		await atPause.promise;
		const file = h.host.admission.file(h.source);
		// Mid-slice: a send waits outside native state; nothing touches the file yet.
		const lines = readFileSync(h.source, "utf8").trimEnd().split("\n").length;
		const sentAt = performance.now();
		const input = h.session.prompt("owner send mid-application").then(() => performance.now() - sentAt);
		expect(readFileSync(h.source, "utf8").trimEnd().split("\n").length).toBe(lines);
		expect(h.handledInputs()).toBe(0);
		continueApply.resolve();
		const waited = await input;
		const result = await applying;
		expect(result.state).toBe("applied");
		// The send ran while the application was still open (started, not applied), within one slice bound.
		expect(seenAtResume).toEqual({ inputs: 1, phases: ["start"] });
		expect(waited).toBeLessThan(h.host.sliceHoldMs);
		const branch = h.session.sessionManager.getBranch();
		const phases = markerPhases(branch);
		expect(phases[0]).toBe("start");
		expect(phases.at(-1)).toBe("applied");
		// The fixture's send writes nothing, so the leaf never moved: no resume marker (§4n Q4).
		expect(phases.filter((p) => p === "resume")).toHaveLength(0);
		// Each slice's hold is recorded; none of them waited for the whole application.
		const holds = h.host.sliceHoldMilliseconds(h.source)!;
		expect(holds.length).toBeGreaterThan(1);
		expect(readFileSync(h.source).subarray(0, before.length).equals(before)).toBe(true);
		expect(h.native.pendingSparseApplications(branch)).toEqual([]);
		expect(file.recovery).toBe(false);
		expect(file.locked).toBe(false);
		expect(file.applying).toBe(false);
		expect(h.modelCalls()).toBe(0);
	} finally {
		continueApply.resolve();
		await h.closeAll();
	}
}, 30000);
test("§4n with nothing waiting a slice ends after its hold bound and the application resumes from its cursor", async () => {
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				// A slow disk: every operation's sync takes 60 ms.
				sync: async () => {
					await new Promise((resolve) => setTimeout(resolve, 60));
					await (port.sync as () => Promise<void>)();
				},
			}),
	}));
	try {
		h.host.sliceHoldMs = 150;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const result = await h.host.tryApply(ticket);
		expect(result.state).toBe("applied");
		const holds = h.host.sliceHoldMilliseconds(h.source)!;
		expect(holds.length).toBeGreaterThan(1);
		// Every slice but the last two stops at the first pause point past the bound (one unit of slack); the one
		// before the last ends at the final pause point so the finish check runs alone.
		for (const held of holds.slice(0, -2)) expect(held).toBeGreaterThanOrEqual(150);
		const branch = h.session.sessionManager.getBranch();
		// Released and taken back with nothing in between: no resume marker, every operation exactly once.
		expect(markerPhases(branch)).toEqual(["start", "applied"]);
		const targets = branch.filter((e) => e.type === "context_edit").map((e) => (e as { targetId: string }).targetId);
		expect(new Set(targets).size).toBe(targets.length);
		const cursors = readFileSync(h.config.planPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((r) => r.kind === "sparse-progress" && r.phase === "native")
			.map((r) => r.cursor);
		expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
		expect(new Set(cursors).size).toBe(cursors.length);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("§4n entry and finish read the running cache: rows digested under the hold are only the growth, not the prefix", async () => {
	const logs: string[] = [];
	const log = console.log;
	console.log = (...args: unknown[]) => void logs.push(String(args[0]));
	let cacheReads = 0;
	const h = await setup((library) => ({
		...library,
		SparsePrefixCache: class extends library.SparsePrefixCache {
			digests(...args: Parameters<SparsePrefixCacheLike["digests"]>) {
				if (args[2].length) cacheReads++;
				return super.digests(...args);
			}
		},
	}));
	try {
		const prefixRows = h.session.sessionManager.getBranch().length;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		expect((await h.host.tryApply(ticket)).state).toBe("applied");
		const line = logs.find((l) => l.startsWith("[lead-compaction] sparse "))!;
		const heldRows = Number(/heldRows=(\d+)/.exec(line)![1]);
		// The released passes digested the prefix; the holds only what the application itself appended since.
		expect(heldRows).toBeLessThan(prefixRows);
		// Entry, the finish slice's first check and the finish inspect read the cache (a kernel that skipped it would
		// digest the whole prefix unseen).
		expect(cacheReads).toBe(3);
		expect(line).toMatch(/releasedPassMs=\d+/);
		expect(h.native.pendingSparseApplications(h.session.sessionManager.getBranch())).toEqual([]);
	} finally {
		console.log = log;
		await h.closeAll();
	}
}, 30000);
test("§4n the released pass covers the plan's frozen prefix when the chat grew after planning", async () => {
	const h = await setup();
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		// Ordinary growth after planning: the frozen native prefix is now shorter than the branch.
		h.session.sessionManager.appendMessage({ role: "user", content: "after planning", timestamp: 3 });
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const result = await h.host.tryApply(ticket);
		expect(result.state).toBe("applied");
	} finally {
		await h.closeAll();
	}
}, 30000);
test("§4n a void cache ends the hold before anything is written: no marker, no journal record, never a recovery hold", async () => {
	const h = await setup((library) => ({
		...library,
		SparsePrefixCache: class extends library.SparsePrefixCache {
			digests() {
				return undefined;
			}
		},
	}));
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		const bytes = readFileSync(h.source),
			journal = readFileSync(h.config.planPath, "utf8");
		const result = await h.host.tryApply(ticket);
		expect(result).toMatchObject({ state: "waiting_busy", errorCode: "prefix-cache-void" });
		expect(readFileSync(h.source).equals(bytes)).toBe(true);
		expect(readFileSync(h.config.planPath, "utf8")).toBe(journal);
		const file = h.host.admission.file(h.source);
		expect([file.locked, file.recovery, file.applying]).toEqual([false, false, false]);
		// The chat stays usable: a send goes straight in.
		await h.session.prompt("owner send after a void cache");
		expect(h.handledInputs()).toBe(1);
	} finally {
		await h.closeAll();
	}
}, 30000);
/** The four synchronous native appends extensions reach through pi.appendEntry and friends (§4n ruling rm-24ff9017). */
function syncAppends(manager: ReturnType<typeof SessionManager.open>, tag: string, labelTarget: string) {
	return [
		() => manager.appendCustomEntry(`refused-${tag}`, {}),
		() => manager.appendSessionInfo(`refused-${tag}`),
		() => manager.appendLabelChange(labelTarget, `refused-${tag}`),
		() => manager.appendThinkingLevelChange("minimal"),
	];
}
const fileText = (path: string) => readFileSync(path, "utf8");
test("§4n a sync append during a held slice is refused and nothing is kept; after the pause it is written and readable at once", async () => {
	const atPause = gate(),
		continueApply = gate();
	let pauses = 0;
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				pause: async (final: boolean) => {
					if (++pauses === 1) {
						atPause.resolve();
						await continueApply.promise;
					}
					return (port.pause as (final: boolean) => Promise<boolean>)(final);
				},
			}),
	}));
	try {
		const accepted = h.manager.appendCustomEntry("accepted-before", {});
		expect(typeof accepted).toBe("string");
		const labelTarget = h.manager.getBranch()[0].id;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const applying = h.host.tryApply(ticket);
		await atPause.promise;
		const file = h.host.admission.file(h.source);
		const bytes = fileText(h.source);
		const entriesBefore = h.manager.getEntries().length;
		// F1: each of the four throws the existing refusal; no entry, no byte, no retained state.
		for (const call of syncAppends(h.manager, "mid", labelTarget)) expect(call).toThrow("file-owned-for-compaction");
		expect(fileText(h.source)).toBe(bytes);
		expect(h.manager.getEntries()).toHaveLength(entriesBefore);
		expect("heldAppends" in file).toBe(false);
		// F2: process loss at this instant: a cold reopen holds exactly the calls that returned normally.
		const cold = SessionManager.open(h.source).getEntries();
		expect(cold.some((e) => e.id === accepted)).toBe(true);
		expect(JSON.stringify(cold)).not.toContain("refused-mid");
		// F3: the same call once the slice has paused returns an entry id the next sync branch read sees.
		let after: { id: unknown; seen: boolean } | undefined;
		const retried = h.host.admission.available(file).then(() => {
			const id = h.manager.appendCustomEntry("after-pause", {});
			after = { id, seen: h.manager.getBranch().some((e) => e.id === id) };
		});
		continueApply.resolve();
		await retried;
		const result = await applying;
		expect(result.state).toBe("applied");
		expect(typeof after?.id).toBe("string");
		expect(after?.seen).toBe(true);
		const reopened = SessionManager.open(h.source).getEntries();
		expect(reopened.filter((e) => e.type === "custom" && e.customType === "after-pause")).toHaveLength(1);
		// The append moved the leaf while released: one resume marker before the next operation.
		expect(markerPhases(h.session.sessionManager.getBranch()).filter((p) => p === "resume")).toHaveLength(1);
		expect(JSON.stringify(reopened)).not.toContain("refused-mid");
		expect([file.recovery, file.locked, file.applying]).toEqual([false, false, false]);
	} finally {
		continueApply.resolve();
		await h.closeAll();
	}
}, 30000);
test("§4n a refused sync append ends the slice at the next pause point, even far below the hold bound", async () => {
	let refusedAt: number | undefined, releasedAfterMs: number | undefined, firstPauseAfter: boolean | undefined;
	// An extension's call comes from outside the application's ownership context (bound here, in the test's).
	const outside = AsyncResource.bind((call: () => unknown) => call());
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				sync: async () => {
					await (port.sync as () => Promise<void>)();
					if (refusedAt === undefined) {
						expect(() => outside(() => h.manager.appendCustomEntry("refused-sync", {}))).toThrow(
							"file-owned-for-compaction",
						);
						refusedAt = performance.now();
						// F4: the refusal counts as contention.
						expect(h.host.admission.contended(h.host.admission.file(h.source))).toBe(true);
					}
				},
				pause: async (final: boolean) => {
					const released = await (port.pause as (final: boolean) => Promise<boolean>)(final);
					if (refusedAt !== undefined && firstPauseAfter === undefined) {
						firstPauseAfter = released;
						releasedAfterMs = performance.now() - refusedAt;
					}
					return released;
				},
			}),
	}));
	try {
		h.host.sliceHoldMs = 60_000;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		expect((await h.host.tryApply(ticket)).state).toBe("applied");
		// Without the refusal this plan has two slices (finish check alone); the refusal adds one release.
		expect(firstPauseAfter).toBe(true);
		expect(h.host.sliceHoldMilliseconds(h.source)).toHaveLength(3);
		expect(releasedAfterMs).toBeLessThan(2000);
		expect(fileText(h.source)).not.toContain("refused-sync");
		console.log(`[1179] refusal -> release ${releasedAfterMs!.toFixed(1)} ms`);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("the slice log line says where each hold went: stage counts are exact and every slice reconciles to its hold (Ops #1179)", async () => {
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				// Slow disk outside every timed port: this time must show up as `other`, never vanish.
				sync: async () => {
					await new Promise((resolve) => setTimeout(resolve, 60));
					await (port.sync as () => Promise<void>)();
				},
			}),
	}));
	const logged: string[] = [];
	const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
		logged.push(String(args[0]));
	});
	try {
		h.host.sliceHoldMs = 150;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const linesBefore = readFileSync(h.source, "utf8").trimEnd().split("\n").length;
		expect((await h.host.tryApply(ticket)).state).toBe("applied");
		const added = readFileSync(h.source, "utf8").trimEnd().split("\n").length - linesBefore;
		const holds = h.host.sliceHoldMilliseconds(h.source)!;
		expect(holds.length).toBeGreaterThan(2);
		const { entry, mid, finish } = h.host.holdStages(h.source)!.phases();
		// Each phase is exactly its slices' hold; what the labels miss is `other`, never negative.
		expect([entry!.holdMs, mid!.holdMs, finish!.holdMs]).toEqual([
			holds[0],
			holds.slice(1, -1).reduce((a, b) => a + b, 0),
			holds.at(-1),
		]);
		expect(mid!.slices).toBe(holds.length - 2);
		for (const phase of [entry!, mid!, finish!]) {
			const labelled = HOLD_STAGES.reduce((sum, s) => sum + (phase.stages[s]?.sumMs ?? 0), 0);
			expect(labelled).toBeLessThanOrEqual(phase.holdMs);
			expect(otherMs(phase)).toBeCloseTo(phase.holdMs - labelled, 6);
		}
		// The slow disk sits outside every label, so it lands in `other` of the slices that synced.
		expect(otherMs(entry!)).toBeGreaterThanOrEqual(60);
		// One prefix check at entry and one at finish; none between.
		expect([entry!.stages.prefix?.count, mid!.stages.prefix, finish!.stages.prefix?.count]).toEqual([1, undefined, 1]);
		expect(finish!.stages.hostFinish?.count).toBe(1);
		expect(entry!.stages.hostFinish).toBeUndefined();
		// Every row the application wrote went through the timed append port, and every native record through progress.
		const sum = (s: "append" | "progress") =>
			[entry!, mid!, finish!].reduce((n, p) => n + (p.stages[s]?.count ?? 0), 0);
		expect(sum("append")).toBe(added);
		const nativeRecords = readFileSync(h.config.planPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((r) => r.kind === "sparse-progress" && r.phase === "native").length;
		expect(sum("progress")).toBe(nativeRecords);
		// The one log line carries all three phases, as count/sum/max per constant label.
		const line = logged.find((l) => l.startsWith(`[lead-compaction] sparse ${prepared.planId} `))!;
		expect(line).toMatch(/ stages\.entry=hold:\d+,prefix:1\/\d+\/\d+,.*,other:-?\d+ stages\.mid=hold:\d+,slices:\d+,/);
		expect(line).toMatch(/ stages\.finish=hold:\d+,prefix:1\/\d+\/\d+,.*hostFinish:1\/\d+\/\d+,other:-?\d+$/);
	} finally {
		log.mockRestore();
		await h.closeAll();
	}
}, 30000);
test("§4n the finish check always gets a slice of its own, even with no bound reached", async () => {
	const h = await setup();
	try {
		h.host.sliceHoldMs = 60_000;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		expect((await h.host.tryApply(ticket)).state).toBe("applied");
		expect(h.host.sliceHoldMilliseconds(h.source)).toHaveLength(2);
		expect(markerPhases(h.session.sessionManager.getBranch())).toEqual(["start", "applied"]);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("held prefix checks parse only the rows appended after the released pass's proof (Ops #1179)", async () => {
	// Live 2026-11-29: each held prefix check re-parsed the whole 322 MB chat (~2.5 s) at entry and at finish.
	const prefixChecks: number[] = [];
	const h = await setup(undefined, { prefixChecks });
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const size = readFileSync(h.source).length;
		expect((await h.host.tryApply(ticket)).state).toBe("applied");
		// Entry and finish: neither parses from the start. The entry check starts where the released proof ended (the
		// whole chat then), the finish check where the entry check's proof ended: only the application's own rows.
		expect(prefixChecks).toEqual([size, size]);
		expect(readFileSync(h.source).length).toBeGreaterThan(size);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("a failed prefix check keeps no proof: the next check parses every row again (Ops #1179)", async () => {
	const h = await setup();
	try {
		const verify = nativePrefixVerifier(h.config),
			sid = h.session.sessionId,
			raw = readFileSync(h.source);
		await verify.prime(h.source, sid);
		expect(verify.parsedFrom(h.source, sid)).toBe(0);
		await verify(h.source, sid, 100, hash(raw.subarray(0, 100)));
		expect(verify.parsedFrom(h.source, sid)).toBe(raw.length);
		await expect(verify(h.source, sid, 100, hash(Buffer.from("other")))).rejects.toThrow();
		expect(verify.parsedFrom(h.source, sid)).toBeUndefined();
		await verify(h.source, sid, 100, hash(raw.subarray(0, 100)));
		expect(verify.parsedFrom(h.source, sid)).toBe(0);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("§4n something not allowed while released abandons the application: one record, chat released, never held", async () => {
	let pauses = 0;
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				pause: async (final: boolean) => {
					const released = await (port.pause as (final: boolean) => Promise<boolean>)(final);
					// The owner compacted by hand while the file was released.
					if (released && ++pauses === 1) {
						const m = h.session.sessionManager;
						m.appendCompaction("manual", m.getLeafId()!, 1, {});
					}
					return released;
				},
			}),
	}));
	try {
		h.host.sliceHoldMs = 0;
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		const result = await h.host.tryApply(ticket);
		expect(result).toMatchObject({ state: "blocked", errorCode: "sparse-abandoned" });
		const file = h.host.admission.file(h.source);
		expect([file.recovery, file.locked, file.applying]).toEqual([false, false, false]);
		expect(h.manager.appendCustomEntry("after-abandon", {})).toEqual(expect.any(String));
		await h.session.prompt("owner send after abandon");
		expect(h.handledInputs()).toBe(1);
		const records = readFileSync(h.config.planPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((r) => r.kind === "sparse-progress" && r.phase === "abandoned");
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ plan_id: prepared.planId, error_code: "foreign-compaction" });
		// The open path (journal + chat) owes nothing: a reopen is never held for it.
		expect(await nativeRecoveryInspection(h.config)(h.source, h.session.sessionId)).toEqual([]);
	} finally {
		await h.closeAll();
	}
}, 30000);
test("cached sparse apply refreshes the session only once", async () => {
	const yielded = gate(),
		continueApply = gate();
	let first = true;
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				sync: async () => {
					if (first) {
						first = false;
						yielded.resolve();
						await continueApply.promise;
					}
					await (port.sync as () => Promise<void>)();
				},
			}),
	}));
	try {
		const before = readFileSync(h.source),
			prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		expect(prepared.strategy).toBe("sparse");
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		let refreshes = 0;
		const refresh = h.session.refreshContext.bind(h.session);
		h.session.refreshContext = () => {
			refreshes++;
			refresh();
		};
		// Real homes often have no usable model usage right after the edits (seen on the real-size run).
		h.session.getContextUsage = () => undefined;
		const applying = h.host.tryApply(ticket);
		await yielded.promise;
		const file = h.host.admission.file(h.source);
		expect(file.internal).toBe(false);
		expect(h.host.admission.owns(file)).toBe(false);
		// A non-deferrable write from outside the application is still refused mid-slice.
		expect(() => h.manager.appendContextEdit(h.manager.getLeafId()!, null)).toThrow("file-owned-for-compaction");
		const input = h.session.prompt("queued synthetic input");
		expect(h.handledInputs()).toBe(0);
		continueApply.resolve();
		const result = await applying;
		expect(result.state).toBe("applied");
		// No model turn ran after the edits, so the report carries the frozen plan's own after-estimate.
		expect(Number.isFinite(result.afterEstimate) && result.afterEstimate! > 0).toBe(true);
		await input;
		expect(refreshes).toBe(1);
		expect(h.handledInputs()).toBe(1);
		expect(h.modelCalls()).toBe(0);
		expect(readFileSync(h.source).subarray(0, before.length).equals(before)).toBe(true);
		expect(file.recovery).toBe(false);
		expect(file.locked).toBe(false);
	} finally {
		continueApply.resolve();
		await h.closeAll();
	}
}, 30000);

test("cached sparse failure keeps admission closed until exact native recovery completes", async () => {
	let fail = true;
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				progress: async (cursor: number, id: string) => {
					await (port.progress as (cursor: number, id: string) => Promise<void>)(cursor, id);
					if (fail && cursor === 1) {
						fail = false;
						throw Error("synthetic cursor interruption");
					}
				},
			}),
	}));
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		const result = await h.host.tryApply(ticket);
		expect(result.errorCode).toBe("native-recovery-required");
		expect(h.host.admission.file(h.source).recovery).toBe(true);
		await h.host.recover(h.session.sessionId);
		expect(h.host.admission.file(h.source).recovery).toBe(false);
		expect(h.modelCalls()).toBe(0);
		const records = h.host.admission.file(h.source).session!.sessionManager.getBranch();
		expect(h.native.pendingSparseApplications(records)).toEqual([]);
	} finally {
		await h.closeAll();
	}
}, 30000);

test("cold reopen reconciles durable sparse progress before native open or input admission", async () => {
	let fail = true;
	const h = await setup((library) => ({
		...library,
		applySparseNative: (app, port) =>
			library.applySparseNative(app, {
				...port,
				progress: async (cursor: number, id: string) => {
					await (port.progress as (cursor: number, id: string) => Promise<void>)(cursor, id);
					if (fail && cursor === 1) {
						fail = false;
						throw Error("synthetic process boundary");
					}
				},
			}),
	}));
	let next: Awaited<ReturnType<typeof h.create>> | undefined, coldExecutor: any;
	try {
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		expect((await h.host.tryApply(ticket)).errorCode).toBe("native-recovery-required");
		const originalFile = h.host.admission.file(h.source);
		h.host.admission.owned(originalFile, () => h.session.dispose());
		const inspection = nativeRecoveryInspection(h.config),
			pending = await inspection(h.source, h.session.sessionId);
		expect(pending).toHaveLength(1);
		const ports: LeadHostPorts = {
			resolveHome: (id) =>
				id === h.session.sessionId ? { source: h.source, role: "ops", bindingEpoch: 0 } : undefined,
			busy: () => false,
			invalidate: () => {},
			acknowledge: (p, r) => coldExecutor.acknowledge(p, r),
			coldApply: coldNativeApply(h.config),
			verifySource: nativeSourceVerifier(h.config),
			reconstruct: async () => {
				throw Error("unexpected cached reconstruction");
			},
		};
		const coldHost = new LeadCompactionHost(ports, nativeLeadAdmission);
		coldExecutor = h.api.createLeadExecutor(h.config, coldHost);
		ports.sparse = createSparseHostPorts({
			library: h.library,
			captureFence: (id) => coldHost.captureFence(id),
			resolveHome: ports.resolveHome,
			verifyPrefix: nativePrefixVerifier(h.config),
			planPath: h.config.planPath,
		});
		const checks = createLeadChecks(coldHost, coldExecutor);
		let admitted = false;
		setNativeRecoveryPreflight(async (source) => {
			if (source !== h.source) return;
			const outstanding = await inspection(source, h.session.sessionId);
			if (outstanding.length) {
				coldHost.markSparsePending(h.session.sessionId, outstanding[0]);
				expect(admitted).toBe(false);
				expect(
					(
						await checks.recoverPending(
							h.session.sessionId,
							outstanding[0].applicationId,
							outstanding[0].applicationHash,
						)
					).state,
				).toBe("applied");
			}
		});
		const manager = await withNativeOpen(h.source, async () => {
			expect(await inspection(h.source, h.session.sessionId)).toEqual([]);
			admitted = true;
			return SessionManager.open(h.source);
		});
		const file = nativeLeadAdmission.file(h.source);
		next = await nativeLeadAdmission.owned(file, () => h.create(manager));
		coldHost.attach(next);
		await next.prompt("first input only after durable recovery");
		expect(h.handledInputs()).toBe(1);
		expect(h.modelCalls()).toBe(0);
		expect(file.recovery).toBe(false);
	} finally {
		setNativeRecoveryPreflight(undefined);
		if (next) {
			const f = nativeLeadAdmission.file(h.source);
			nativeLeadAdmission.owned(f, () => next!.dispose());
			f.session = undefined;
		}
		await coldExecutor?.close();
		await h.closeAll();
	}
}, 30000);
