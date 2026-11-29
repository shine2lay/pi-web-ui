import { test, expect } from "vitest";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { nativeFixture } from "../helpers/lead-compaction-fixture.js";
import { createSparseHostPorts, type SparseLibrary } from "../../server/lead-compaction-sparse.js";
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
async function setup(wrap?: (library: SparseLibrary) => SparseLibrary) {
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
	} as SparseLibrary;
	if (wrap) library = wrap(library);
	h.configurePorts({
		acknowledge: (prepared, result) => executor.acknowledge(prepared, result),
		sparse: createSparseHostPorts({
			library,
			captureFence: (id) => h.host.captureFence(id),
			resolveHome: (id) =>
				id === h.session.sessionId ? { source: h.source, role: "ops", bindingEpoch: 0 } : undefined,
			verifyPrefix: async (source, _sid, n, digest) => {
				expect(hash(readFileSync(source).subarray(0, n))).toBe(digest);
			},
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
const markerPhases = (branch: readonly { type: string; customType?: string; data?: unknown }[]) =>
	branch
		.filter((e) => e.type === "custom" && e.customType === "openviking.lead-sparse")
		.map((e) => (e.data as { phase: string }).phase);
test("§4n a send and an append arriving mid-application go in at the next pause point, not after the whole shrink", async () => {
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
		// Mid-slice: an extension append is held (not refused) and a send waits; neither touches the file yet.
		const lines = readFileSync(h.source, "utf8").trimEnd().split("\n").length;
		expect(h.manager.appendCustomEntry("queue-wait", { n: 1 })).toBeUndefined();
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
		const held = branch.filter((e) => e.type === "custom" && e.customType === "queue-wait");
		expect(held).toHaveLength(1);
		const phases = markerPhases(branch);
		expect(phases[0]).toBe("start");
		expect(phases.at(-1)).toBe("applied");
		expect(phases.filter((p) => p === "resume")).toHaveLength(1);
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
test("§4n a held append whose write fails is never lost silently: no success, the failed one never retried, the rest kept in order for after recovery", async () => {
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
		const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
		const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
		h.session.getContextUsage = () => undefined;
		const applying = h.host.tryApply(ticket);
		await atPause.promise;
		for (const name of ["held-a", "held-b", "held-c", "held-d"])
			expect(h.manager.appendCustomEntry(name, {})).toBeUndefined();
		// The disk fails writing held-b (as appendFileSync would: an uncertain write).
		const manager = h.manager as unknown as { _persist(entry: { customType?: string }): void };
		const persist = manager._persist;
		let attempts = 0;
		manager._persist = function (entry) {
			if (entry.customType === "held-b" && ++attempts) throw new Error("ENOSPC: synthetic disk full");
			return persist.call(this, entry);
		};
		continueApply.resolve();
		const result = await applying;
		// The application does not claim success; the existing uncertain-write contract applies.
		expect(result).toMatchObject({ state: "blocked", errorCode: "native-recovery-required" });
		const file = h.host.admission.file(h.source);
		expect(file.recovery).toBe(true);
		const custom = (m: { getBranch(): readonly { type: string; customType?: string }[] }) =>
			m.getBranch().flatMap((e) => (e.type === "custom" && e.customType?.startsWith("held-") ? [e.customType] : []));
		// Nothing after the uncertain write: held-c and held-d wait, in order.
		expect(custom(h.session.sessionManager)).toEqual(["held-a"]);
		await h.host.recover(h.session.sessionId);
		const after = h.host.admission.file(h.source).session!.sessionManager;
		expect(custom(after)).toEqual(["held-a", "held-c", "held-d"]);
		expect(attempts).toBe(1);
		expect(markerPhases(after.getBranch()).at(-1)).toBe("applied");
		expect(h.native.pendingSparseApplications(after.getBranch())).toEqual([]);
		expect([file.recovery, file.locked, file.applying, file.heldAppends.length]).toEqual([false, false, false, 0]);
	} finally {
		continueApply.resolve();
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
