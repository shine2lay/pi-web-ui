import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";
import type { LeadExecutor, LeadNativeHost, Status, VerifiedCommit } from "../../server/lead-compaction-contract.js";
import { createLeadChecks } from "../../server/lead-compaction-checks.js";
import { coldNativeApply, nativePrefixVerifier } from "../../server/lead-compaction-cold.js";
import { LeadCompactionHost, type LeadHostPorts } from "../../server/lead-compaction-host.js";
import { createLeadScheduler } from "../../server/lead-compaction-scheduler.js";
import { createSparseHostPorts, type SparseLibrary } from "../../server/lead-compaction-sparse.js";
import { projectLeadStatus } from "../../server/lead-compaction-status.js";
import * as diag from "../../server/lead-recovery-diagnostic.js";
import { formatRecoveryDiagnostic, readRecoveryDiagnostic } from "../../server/lead-recovery-diagnostic.js";
import { nativeFixture } from "../helpers/lead-compaction-fixture.js";

const AT = "2026-12-01T15:00:00.000Z";
const LATER = "2026-12-01T15:05:00.000Z";
const ovRoot = process.env.PI_OPENVIKING_ROOT ?? join(userInfo().homedir, "projects/pi-openviking");
const sdkModule = fileURLToPath(
	new URL("../../node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js", import.meta.url),
);
const loadOv = (name: string) => import(/* @vite-ignore */ pathToFileURL(join(ovRoot, "src/v2", name)).href);
const sha = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

const CLOSED_PORTS = [
	"authorize",
	"verifyPrefix",
	"sessionId",
	"branch",
	"projection",
	"leafId",
	"get",
	"append",
	"sync",
	"progress",
	"started",
	"prefixDigests",
	"pause",
	"abandon",
] as const;

describe("closed recovery diagnostic codec, cause map, and descriptor safety", () => {
	it("preserves legacy 3-field records without inferring branch or port, and strips transport extras", () => {
		const legacy = readRecoveryDiagnostic({
			stage: "recover-apply",
			cause: "UNKNOWN",
			observedAt: AT,
			extra: "SECRET",
		});
		expect(legacy).toEqual({ stage: "recover-apply", cause: "UNKNOWN", observedAt: AT });
		expect(Object.keys(legacy!)).toEqual(["stage", "cause", "observedAt"]);
		expect(Object.isFrozen(legacy)).toBe(true);

		for (const branch of ["cold", "loaded"] as const) {
			for (const port of CLOSED_PORTS) {
				const decoded = readRecoveryDiagnostic({
					stage: "recover-apply",
					cause: "UNKNOWN",
					observedAt: AT,
					branch,
					port,
					leaf: "PRIVATE_LEAF",
					source: "/private/source.jsonl",
					cursor: 9,
					args: ["PRIVATE"],
				});
				expect(decoded).toEqual({ stage: "recover-apply", cause: "UNKNOWN", observedAt: AT, branch, port });
				expect(Object.isFrozen(decoded)).toBe(true);
				expect(JSON.stringify(decoded)).not.toContain("PRIVATE");
			}
		}
	});

	it("rejects present invalid branch/port/enum/time fields and inherited-only transport records", () => {
		const base = { stage: "recover-apply", cause: "UNKNOWN", observedAt: AT };
		for (const badBranch of ["", "warm", "kernel", null, undefined, 1, {}]) {
			expect(readRecoveryDiagnostic({ ...base, branch: badBranch })).toBeUndefined();
		}
		for (const badPort of ["", "kernel", "yield", "reconstruct", null, undefined, 1, {}]) {
			expect(readRecoveryDiagnostic({ ...base, port: badPort })).toBeUndefined();
		}
		expect(readRecoveryDiagnostic(Object.create({ ...base, branch: "loaded", port: "append" }))).toBeUndefined();
	});

	it("rejects revoked diagnostic proxies without replacing the original failure", () => {
		const record = Proxy.revocable({}, {});
		record.revoke();
		expect(readRecoveryDiagnostic(record.proxy)).toBeUndefined();
		const original = Object.assign(new Error("unmapped"), { latestRecoveryFailure: record.proxy });
		expect(diag.readRecoveryFailure(original)).toBeUndefined();
		expect(diag.resolveRecoveryDiagnostic("recover-apply", original, AT)).toEqual({
			stage: "recover-apply",
			cause: "UNKNOWN",
			observedAt: AT,
		});
		expect(readRecoveryDiagnostic([])).toBeUndefined();
	});

	it("maps inspected static own-data codes and absent-code static messages, blocking fallback when own code is present", () => {
		const codeCases = [
			["E_SPARSE_NATIVE_CONFLICT", "E_SPARSE_NATIVE_CONFLICT"],
			["E_SPARSE_PLAN_INVALID", "E_SPARSE_PLAN_INVALID"],
			["E_SPARSE_FOLD_INVALID", "E_SPARSE_FOLD_INVALID"],
			["E_SPARSE_APPLY_CONTRADICTION", "E_SPARSE_APPLY_CONTRADICTION"],
			["E_SPARSE_MULTIPLE_PENDING", "E_SPARSE_MULTIPLE_PENDING"],
			["E_HANDOFF_PLAN_INVALID", "E_HANDOFF_PLAN_INVALID"],
			["E_HANDOFF_PLAN_CONFLICT", "E_HANDOFF_PLAN_CONFLICT"],
			["E_SPARSE_PLAN_REQUIRED", "E_SPARSE_PLAN_REQUIRED"],
			["E_NO_IDENTITY", "E_NO_IDENTITY"],
			["E_RPI_TOOL_DENIED", "E_RPI_TOOL_DENIED"],
			["E_HANDOFF_FENCE_CHANGED", "E_HANDOFF_FENCE_CHANGED"],
			["E_HANDOFF_APPLY_UNVERIFIED", "E_HANDOFF_APPLY_UNVERIFIED"],
		] as const;
		for (const [code, expected] of codeCases) {
			const err = Object.assign(new Error(`${code}: /private/path`), { code });
			const out = formatRecoveryDiagnostic("recover-apply", err, AT);
			expect(out.cause).toBe(expected);
			expect(JSON.stringify(out)).not.toContain("private");
		}

		const messageCases = [
			["sparse-authority-drift", "SPARSE_AUTHORITY_DRIFT"],
			["file-owned-for-compaction", "FILE_OWNED_FOR_COMPACTION"],
			["cold-cached-collision", "COLD_CACHED_COLLISION"],
			["native-owner-unavailable", "NATIVE_OWNER_UNAVAILABLE"],
			["unsupported-sparse-native-operation", "UNSUPPORTED_SPARSE_NATIVE_OPERATION"],
			["E_HANDOFF_SOURCE_ID", "E_HANDOFF_SOURCE_ID"],
		] as const;
		for (const [msg, expected] of messageCases) {
			expect(formatRecoveryDiagnostic("recover-apply", new Error(msg), AT).cause).toBe(expected);
			expect(formatRecoveryDiagnostic("recover-apply", new Error(`${msg}: PRIVATE`), AT).cause).toBe("UNKNOWN");
		}

		// PRESENT unknown / non-string / undefined / accessor own code MUST return UNKNOWN without message fallback.
		for (const badCode of ["E_UNKNOWN_CUSTOM", "ENOENT", "E_SPARSE_ABANDONED", 123, null, undefined, {}]) {
			const withKnownMsg = Object.assign(new Error("native-prefix-changed"), { code: badCode });
			expect(formatRecoveryDiagnostic("recover-apply", withKnownMsg, AT).cause).toBe("UNKNOWN");
		}
		let getterCalls = 0;
		const accessorCode = new Error("native-prefix-changed");
		Object.defineProperty(accessorCode, "code", {
			get() {
				getterCalls++;
				return "E_SPARSE_NATIVE_CONFLICT";
			},
		});
		expect(formatRecoveryDiagnostic("recover-apply", accessorCode, AT).cause).toBe("UNKNOWN");
		expect(getterCalls).toBe(0);

		// Inherited code is ignored; Proxy descriptor traps are caught without throwing or message fallback.
		const inherited = Object.create({ code: "E_SPARSE_NATIVE_CONFLICT", message: "native-prefix-changed" });
		expect(formatRecoveryDiagnostic("recover-apply", inherited, AT).cause).toBe("UNKNOWN");
		const proxyErr = new Proxy(new Error("native-prefix-changed"), {
			getOwnPropertyDescriptor() {
				throw new Error("proxy-descriptor-trap");
			},
		});
		expect(formatRecoveryDiagnostic("recover-apply", proxyErr, AT).cause).toBe("UNKNOWN");
		const proxyTransport = new Proxy(
			{ stage: "recover-apply", cause: "UNKNOWN", observedAt: AT, branch: "loaded" },
			{
				getOwnPropertyDescriptor(_target, prop) {
					if (prop === "branch") throw new Error("proxy-branch-trap");
					return Reflect.getOwnPropertyDescriptor(_target, prop);
				},
			},
		);
		expect(readRecoveryDiagnostic(proxyTransport)).toBeUndefined();
	});

	it("projects validated latestRecoveryFailure through projectLeadStatus and natural scheduled retries", async () => {
		const home = { sessionId: "qa-home", role: "qa" };
		const failure = {
			stage: "recover-apply",
			cause: "E_SPARSE_NATIVE_CONFLICT",
			observedAt: LATER,
			branch: "loaded",
			port: "append",
			secret: "PRIVATE",
		};
		const projected = projectLeadStatus(
			{
				state: "blocked",
				sessionId: "qa-home",
				errorCode: "native-recovery-required",
				latestRecoveryFailure: failure as never,
			},
			home,
		);
		expect(projected.latestRecoveryFailure).toEqual({
			stage: "recover-apply",
			cause: "E_SPARSE_NATIVE_CONFLICT",
			observedAt: LATER,
			branch: "loaded",
			port: "append",
		});
		expect(JSON.stringify(projected)).not.toContain("PRIVATE");

		// Invalid present optional enum in metadata rejects only the metadata, preserving native-recovery-required status.
		const rejectedMeta = projectLeadStatus(
			{
				state: "blocked",
				sessionId: "qa-home",
				errorCode: "native-recovery-required",
				latestRecoveryFailure: { ...projected.latestRecoveryFailure!, branch: "invalid" as never },
			},
			home,
		);
		expect(rejectedMeta.errorCode).toBe("native-recovery-required");
		expect(rejectedMeta.latestRecoveryFailure).toBeUndefined();

		const scheduler = createLeadScheduler({
			discovery: { enumerateCanonicalHomes: () => [home] },
			publish: vi.fn(),
			checks: {
				requestCheck: vi
					.fn()
					.mockResolvedValueOnce({
						state: "blocked",
						sessionId: "qa-home",
						errorCode: "native-recovery-required",
						latestRecoveryFailure: projected.latestRecoveryFailure,
					})
					.mockResolvedValueOnce({ state: "ready", sessionId: "qa-home" }),
			},
		});
		await scheduler.scan("idle");
		expect(scheduler.status()[0]?.latestRecoveryFailure).toEqual(projected.latestRecoveryFailure);
		await scheduler.scan("idle");
		expect(scheduler.status()[0]?.latestRecoveryFailure).toBeUndefined();
	});
});

describe("host cold vs loaded branch selection and shared sparse-port wrapper", () => {
	function hostFixture() {
		let homeResolved: { source: string; role: string; bindingEpoch: number } | undefined = {
			source: "/tmp/synthetic-closed-diag-1205",
			role: "qa",
			bindingEpoch: 1,
		};
		const ports: LeadHostPorts = {
			resolveHome: () => homeResolved,
			busy: () => false,
			invalidate: vi.fn(),
			acknowledge: vi.fn(async () => {}),
			coldApply: vi.fn(async () => ({ nativeEntryId: "n-1" })),
			verifySource: vi.fn(async () => {}),
			reconstruct: vi.fn(async (_src, prev) => prev),
			sparse: {
				validate() {},
				apply: vi.fn(async () => ({ nativeEntryId: "n-1" })),
				findApplied: () => undefined,
				warm: async () => 0,
				cacheRows: () => ({ held: 0, released: 0 }),
			},
		};
		const host = new LeadCompactionHost(ports);
		const fence = host.captureFence("qa-home");
		const verified = {
			fence,
			prepared: { strategy: "sparse", planId: "p-1", planHash: "h-1", originalFence: fence },
			draft: { strategy: "sparse", application: {} },
		} as VerifiedCommit;
		return {
			host,
			ports,
			verified,
			file: host.admission.file(fence.source),
			setHome: (next: typeof homeResolved) => {
				homeResolved = next;
			},
		};
	}

	it("omits branch on pre-choice recover-ready errors and distinguishes cold vs loaded on the exact same error", async () => {
		const f = hostFixture();
		await expect(f.host.recover("qa-home")).rejects.toThrow("recovery-not-ready");
		const preChoice = f.host.latestRecoveryFailure("qa-home");
		expect(preChoice).toMatchObject({ stage: "recover-ready", cause: "RECOVERY_NOT_READY" });
		expect("branch" in preChoice!).toBe(false);

		// Seed recovery obligation via failed initial apply.
		vi.mocked(f.ports.coldApply).mockRejectedValueOnce(new Error("initial"));
		await f.host.tryApply(f.host.issueTicket(f.verified));

		const sameFault = Object.freeze(
			Object.assign(new Error("E_SPARSE_NATIVE_CONFLICT: /private/chat"), { code: "E_SPARSE_NATIVE_CONFLICT" }),
		);
		vi.mocked(f.ports.coldApply).mockRejectedValueOnce(sameFault);
		await expect(f.host.recover("qa-home")).rejects.toBe(sameFault);
		expect(f.host.latestRecoveryFailure("qa-home")).toMatchObject({
			stage: "recover-apply",
			cause: "E_SPARSE_NATIVE_CONFLICT",
			branch: "cold",
		});
		expect("port" in f.host.latestRecoveryFailure("qa-home")!).toBe(false);

		// Attach session and fail with the exact same frozen error on the loaded branch, even if reconstruct clears file.session.
		const fakeSession = {
			sessionId: "qa-home",
			sessionManager: { getSessionFile: () => f.file.source, getLeafId: () => null },
			refreshContext: vi.fn(),
		} as never;
		f.file.session = fakeSession;
		vi.mocked(f.ports.reconstruct).mockImplementationOnce(async () => {
			f.file.session = undefined;
			return fakeSession;
		});
		vi.mocked(f.ports.sparse!.apply).mockRejectedValueOnce(sameFault);
		await expect(f.host.recover("qa-home")).rejects.toBe(sameFault);
		expect(f.file.recovery).toBe(true);
		expect(f.host.admission.acquire(f.file)).toBe(false);
		expect(f.ports.acknowledge).not.toHaveBeenCalled();
		expect(f.host.latestRecoveryFailure("qa-home")).toMatchObject({
			stage: "recover-apply",
			cause: "E_SPARSE_NATIVE_CONFLICT",
			branch: "loaded",
		});

		// Outside sparse ports (reconstruct and recover-acknowledge) use existing stage with port absent; abandon clears hold without diagnostic.
		const ownerUnavailable = new Error("native-owner-unavailable");
		f.file.session = fakeSession;
		vi.mocked(f.ports.reconstruct).mockRejectedValueOnce(ownerUnavailable);
		await expect(f.host.recover("qa-home")).rejects.toBe(ownerUnavailable);
		const reconDiag = f.host.latestRecoveryFailure("qa-home")!;
		expect(reconDiag).toMatchObject({
			stage: "recover-reconstruct",
			cause: "NATIVE_OWNER_UNAVAILABLE",
			branch: "loaded",
		});
		expect("port" in reconDiag).toBe(false);

		const abandonedErr = Object.assign(new Error("E_SPARSE_ABANDONED"), { code: "E_SPARSE_ABANDONED" });
		f.file.session = undefined;
		vi.mocked(f.ports.coldApply).mockRejectedValueOnce(abandonedErr);
		await expect(f.host.recover("qa-home")).resolves.toBeUndefined();
		expect(f.file.recovery).toBe(false);
		expect(f.ports.acknowledge).not.toHaveBeenCalled();
		expect(f.host.latestRecoveryFailure("qa-home")).toBeUndefined();
	});

	it("tracks sync and async sparse port failures without mutating errors, turning sync ports async, or misattributing kernel/cleanup errors", async () => {
		const createTracker = (diag as Record<string, any>).createRecoveryPortTracker as
			| (() => { wrap<T extends Record<string, unknown>>(p: T): T; portFor(err: unknown): string | undefined })
			| undefined;
		expect(typeof createTracker).toBe("function");

		// Sync port return stays synchronous; sync throw rethrows exact frozen/primitive values without mutation.
		const tracker = createTracker!();
		const frozenErr = Object.freeze(new Error("file-owned-for-compaction"));
		const wrapped = tracker.wrap({
			branch: () => [{ id: "e1" }],
			get: () => {
				throw frozenErr;
			},
			append: () => {
				throw "PRIVATE_PRIMITIVE";
			},
			authorize: async () => {
				throw frozenErr;
			},
			sync: async () => {},
		});
		const syncVal = wrapped.branch();
		expect(syncVal).toEqual([{ id: "e1" }]);
		expect(syncVal instanceof Promise).toBe(false);
		expect(() => wrapped.get()).toThrow(frozenErr);
		expect(Object.keys(frozenErr)).toEqual([]);
		expect(tracker.portFor(frozenErr)).toBe("get");

		let caughtPrimitive: unknown;
		try {
			wrapped.append();
		} catch (err) {
			caughtPrimitive = err;
		}
		expect(caughtPrimitive).toBe("PRIVATE_PRIMITIVE");
		expect(tracker.portFor(caughtPrimitive)).toBe("append");

		// Cleanup succeeding after port failure preserves original port; cleanup replacing error does NOT inherit port.
		await expect(wrapped.authorize()).rejects.toBe(frozenErr);
		await wrapped.sync();
		expect(tracker.portFor(frozenErr)).toBe("authorize");
		const replacementErr = new Error("cleanup-replaced");
		expect(tracker.portFor(replacementErr)).toBeUndefined();

		// Cleanup port failing replaces attribution with the cleanup port.
		const syncErr = new Error("sync-failed");
		const tracker2 = createTracker!();
		const wrapped2 = tracker2.wrap({
			append: () => {
				throw frozenErr;
			},
			sync: async () => {
				throw syncErr;
			},
		});
		expect(() => wrapped2.append()).toThrow(frozenErr);
		await expect(wrapped2.sync()).rejects.toBe(syncErr);
		expect(tracker2.portFor(syncErr)).toBe("sync");
		expect(tracker2.portFor(frozenErr)).toBeUndefined();
	});
});

describe("real sparse kernel, prefix/cold worker roundtrip, and behavior-equivalence state twins", () => {
	async function buildRealSparseWorld() {
		const h = await nativeFixture({ inputHold: Promise.resolve(), leadingProtected: true });
		const dir = dirname(h.source);
		const identitiesDir = join(dir, "identities");
		mkdirSync(join(identitiesDir, "ops"), { recursive: true });
		writeFileSync(join(identitiesDir, "ops", "identity.json"), JSON.stringify({ id: "ops", homeChat: h.source }), {
			mode: 0o600,
		});
		const rolloutStatePath = join(dir, "rollout.json");
		writeFileSync(rolloutStatePath, JSON.stringify({ phase: "v2" }), { mode: 0o600 });
		h.manager.appendCustomEntry("identity", { id: "ops" });
		const usage = {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		for (let i = 0; i < 16; i++) {
			h.manager.appendMessage({ role: "user", content: `turn ${i}`, timestamp: 1 });
			h.manager.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: "x".repeat(52000) }],
				api: "anthropic-messages",
				provider: "anthropic",
				model: "fixture",
				usage,
				stopReason: "stop",
				timestamp: 1,
			});
		}
		h.manager.appendMessage({ role: "user", content: "active tail", timestamp: 2 });
		h.session.refreshContext();
		const [native, validation, material, api, fake, handoffPlan] = await Promise.all([
			loadOv("lead-sparse-native.ts"),
			loadOv("lead-sparse-plan.ts"),
			loadOv("lead-sparse-executor.ts"),
			loadOv("lead-executor.ts"),
			import(/* @vite-ignore */ pathToFileURL(join(ovRoot, "tests/helpers/fake-openviking.ts")).href),
			loadOv("lead-handoff-plan.ts"),
		]);
		const server = await fake.startFakeOpenViking({ unknownRead: "404" });
		const config = {
			sdkModule,
			openVikingRoot: ovRoot,
			baseUrl: server.baseUrl,
			stateDir: dir,
			rolloutStatePath,
			identitiesDir,
			sessionsRoot: dir,
			planPath: join(dir, "plans.jsonl"),
			metricsPath: join(dir, "metrics.jsonl"),
		};
		const executor = api.createLeadExecutor(config, h.host);
		const library: SparseLibrary = {
			...native,
			...validation,
			...material,
			appendSparseNativeProgress: handoffPlan.appendSparseNativeProgress,
			sparseNativeStarted: handoffPlan.sparseNativeStarted,
			prepareLeadHandoffRecords: handoffPlan.prepareLeadHandoffRecords,
		};
		return {
			h,
			config,
			library,
			executor,
			handoffPlan,
			async close() {
				await executor.close();
				await server.close();
				h.close();
			},
		};
	}

	it("preserves inner cold-prefix worker stage/cause plus loaded outer branch and verifyPrefix port, and roundtrips cold-worker sparse port failures", async () => {
		const w = await buildRealSparseWorld();
		try {
			const verifier = nativePrefixVerifier(w.config);
			const cold = coldNativeApply(w.config);
			w.h.configurePorts({
				acknowledge: (prepared, result) => w.executor.acknowledge(prepared, result),
				coldApply: cold,
				sparse: createSparseHostPorts({
					library: w.library,
					captureFence: (id) => w.h.host.captureFence(id),
					resolveHome: (id) =>
						id === w.h.session.sessionId ? { source: w.h.source, role: "ops", bindingEpoch: 0 } : undefined,
					verifyPrefix: verifier,
					planPath: w.config.planPath,
				}),
			});
			const prepared = await w.executor.prepare(w.h.host.captureFence(w.h.session.sessionId));
			expect("planId" in prepared).toBe(true);
			if (!("planId" in prepared)) return;
			const ticket = await w.executor.resume(prepared.planId, prepared.planHash);
			expect("state" in ticket).toBe(false);
			if ("state" in ticket) return;

			// Corrupt one prefix byte on disk so real prefix worker fails with native-prefix-changed during loaded recovery.
			const originalBytes = readFileSync(w.h.source);
			const corrupted = Buffer.from(originalBytes);
			const idx = corrupted.indexOf(Buffer.from("turn 0"));
			expect(idx).toBeGreaterThan(0);
			corrupted[idx] = corrupted[idx] === 0x74 ? 0x54 : 0x74;
			writeFileSync(w.h.source, corrupted);

			const first = await w.h.host.tryApply(ticket);
			expect(first.errorCode).toBe("native-recovery-required");
			expect(first.latestRecoveryFailure).toMatchObject({
				stage: "cold-prefix",
				cause: "NATIVE_PREFIX_CHANGED",
				port: "verifyPrefix",
			});
			expect("branch" in first.latestRecoveryFailure!).toBe(false);

			// Loaded host.recover runs real reconstruct + sparse.apply + real prefix worker: retains cold-prefix + loaded + verifyPrefix.
			await expect(w.h.host.recover(w.h.session.sessionId)).rejects.toThrow();
			expect(w.h.host.latestRecoveryFailure(w.h.session.sessionId)).toMatchObject({
				stage: "cold-prefix",
				cause: "NATIVE_PREFIX_CHANGED",
				branch: "loaded",
				port: "verifyPrefix",
			});

			// Restore original disk bytes, append a conflicting unacknowledged entry after prefix so kernel fails directly AFTER ports succeed.
			writeFileSync(w.h.source, originalBytes);
			const file = w.h.host.admission.file(w.h.source);
			w.h.host.admission.owned(file, () => {
				file.session?.sessionManager.appendContextEdit(w.h.boundary, null);
			});
			await expect(w.h.host.recover(w.h.session.sessionId)).rejects.toThrow();
			const kernelFailure = w.h.host.latestRecoveryFailure(w.h.session.sessionId);
			expect(kernelFailure).toMatchObject({
				stage: "recover-apply",
				cause: "E_SPARSE_NATIVE_CONFLICT",
				branch: "loaded",
			});
			expect("port" in kernelFailure!).toBe(false);

			// Loaded abandonment control flow stays unchanged: clears recovery hold and failure metadata without acknowledging.
			const baseSparse = createSparseHostPorts({
				library: {
					...w.library,
					applySparseNative: async () => {
						throw Object.assign(new Error("E_SPARSE_ABANDONED"), { code: "E_SPARSE_ABANDONED" });
					},
				},
				captureFence: (id) => w.h.host.captureFence(id),
				resolveHome: (id) =>
					id === w.h.session.sessionId ? { source: w.h.source, role: "ops", bindingEpoch: 0 } : undefined,
				verifyPrefix: verifier,
				planPath: w.config.planPath,
			});
			w.h.configurePorts({ sparse: baseSparse });
			await expect(w.h.host.recover(w.h.session.sessionId)).resolves.toBeUndefined();
			expect(file.recovery).toBe(false);
			expect(w.h.host.latestRecoveryFailure(w.h.session.sessionId)).toBeUndefined();

			// Cold worker sparse port failure: detach session & set uncached fence on a cold twin with corrupted prefix.
			w.h.host.admission.owned(file, () => file.session?.dispose());
			file.recovery = false;
			file.session = undefined;
			writeFileSync(w.h.source, originalBytes);
			const coldFence = w.h.host.captureFence(w.h.session.sessionId);
			expect(coldFence.cached).toBe(false);
			const coldTicket = await w.executor.resume(prepared.planId, prepared.planHash);
			expect("state" in coldTicket).toBe(false);
			if ("state" in coldTicket) return;
			writeFileSync(w.h.source, corrupted);
			const coldStatus = await w.h.host.tryApply(coldTicket);
			expect(coldStatus.errorCode).toBe("native-recovery-required");
			expect(coldStatus.latestRecoveryFailure).toMatchObject({
				stage: "cold-apply",
				cause: "NATIVE_PREFIX_CHANGED",
				port: "verifyPrefix",
			});
			await expect(w.h.host.recover(w.h.session.sessionId)).rejects.toThrow();
			const coldRecoveredDiag = w.h.host.latestRecoveryFailure(w.h.session.sessionId);
			expect(coldRecoveredDiag).toMatchObject({
				stage: "cold-apply",
				cause: "NATIVE_PREFIX_CHANGED",
				branch: "cold",
				port: "verifyPrefix",
			});
			expect(Object.keys(coldRecoveredDiag!).sort()).toEqual(["branch", "cause", "observedAt", "port", "stage"]);
		} finally {
			await w.close();
		}
	});

	it("preserves exact native/journal bytes, port call order/counts, holds, and abandonment across state twins", async () => {
		const w = await buildRealSparseWorld();
		const twinDir = mkdtempSync(join(tmpdir(), "closed-diag-twin-"));
		try {
			const prepared = await w.executor.prepare(w.h.host.captureFence(w.h.session.sessionId));
			expect("planId" in prepared).toBe(true);
			if (!("planId" in prepared)) return;
			const planRecord = w.handoffPlan
				.readLeadHandoffRecords(w.config.planPath)
				.find((r: any) => r.kind === "sparse-plan" && r.plan_id === prepared.planId);
			expect(planRecord).toBeDefined();
			const app = planRecord.application;

			const baseNative = readFileSync(w.h.source);
			const baseJournal = readFileSync(w.config.planPath);

			// State twin helper: runs applySparseNative against an identical private copy with vs without the diagnostic wrapper.
			const runPortTwin = async (wrappedMode: boolean, fault?: "conflict" | "abandon") => {
				const sub = join(twinDir, `${wrappedMode ? "wrapped" : "plain"}-${fault ?? "ok"}`);
				mkdirSync(sub, { recursive: true });
				const nativeCopy = join(sub, "chat.jsonl");
				const journalCopy = join(sub, "plans.jsonl");
				copyFileSync(w.h.source, nativeCopy);
				copyFileSync(w.config.planPath, journalCopy);
				const { SessionManager } = await import(/* @vite-ignore */ pathToFileURL(sdkModule).href);
				let sm = SessionManager.open(nativeCopy);
				let nextId = 1;
				const calls: string[] = [];
				const rawPort: Record<string, unknown> = {
					authorize: async () => {
						calls.push("authorize");
					},
					sessionId: () => {
						calls.push("sessionId");
						return sm.getSessionId();
					},
					verifyPrefix: async (bytes: number, digest: string) => {
						calls.push("verifyPrefix");
						expect(sha(readFileSync(nativeCopy).subarray(0, bytes))).toBe(digest);
					},
					branch: () => {
						calls.push("branch");
						return sm.getBranch();
					},
					projection: () => {
						calls.push("projection");
						return sm.buildSessionProjection().entries;
					},
					leafId: () => {
						calls.push("leafId");
						return sm.getLeafId();
					},
					get: (id: string) => {
						calls.push(`get:${id}`);
						if (fault === "conflict" && calls.filter((c) => c.startsWith("get:")).length === 2) return undefined;
						return sm.getEntry(id);
					},
					append: (op: any) => {
						calls.push(`append:${op.type}`);
						const deterministicId = `det-${String(nextId++).padStart(4, "0")}`;
						const parentId = sm.getLeafId();
						const row =
							op.type === "context_edit"
								? {
										type: "context_edit",
										id: deterministicId,
										parentId,
										timestamp: AT,
										targetId: op.targetId,
										replacement: null,
									}
								: op.type === "custom"
									? {
											type: "custom",
											id: deterministicId,
											parentId,
											timestamp: AT,
											customType: op.customType,
											data: op.data,
										}
									: {
											type: "custom_message",
											id: deterministicId,
											parentId,
											timestamp: AT,
											customType: op.customType,
											content: op.content,
											display: op.display,
											details: op.details,
										};
						writeFileSync(nativeCopy, `${readFileSync(nativeCopy, "utf8")}${JSON.stringify(row)}\n`);
						sm = SessionManager.open(nativeCopy);
						return deterministicId;
					},
					sync: async () => {
						calls.push("sync");
					},
					progress: async (cursor: number, nativeId: string) => {
						calls.push(`progress:${cursor}`);
						w.handoffPlan.appendSparseNativeProgress(
							journalCopy,
							{ planId: app.id, planHash: app.hash, sessionId: app.sessionId, source: app.binding.source },
							{ phase: "native", cursor, nativeId },
						);
					},
					started: () => {
						calls.push("started");
						return w.handoffPlan.sparseNativeStarted(journalCopy, app.id);
					},
					pause: async () => {
						calls.push("pause");
						if (fault === "abandon" && calls.filter((c) => c === "pause").length === 1) {
							const foreign = {
								type: "context_edit",
								id: "det-foreign",
								parentId: sm.getLeafId(),
								timestamp: AT,
								targetId: app.selection.runs.at(-1).entries[0].id,
								replacement: null,
							};
							writeFileSync(nativeCopy, `${readFileSync(nativeCopy, "utf8")}${JSON.stringify(foreign)}\n`);
							sm = SessionManager.open(nativeCopy);
							return true;
						}
						return false;
					},
					abandon: async (cursor: number, reason: string) => {
						calls.push(`abandon:${cursor}:${reason}`);
						w.handoffPlan.appendSparseNativeProgress(
							journalCopy,
							{ planId: app.id, planHash: app.hash, sessionId: app.sessionId, source: app.binding.source },
							{ phase: "abandoned", cursor, reason },
						);
					},
				};
				const createTracker = (diag as Record<string, any>).createRecoveryPortTracker as
					(() => { wrap<T extends Record<string, unknown>>(p: T): T }) | undefined;
				expect(typeof createTracker).toBe("function");
				const activePort = wrappedMode ? createTracker!().wrap(rawPort) : rawPort;
				let outcome: { ok: true; id: string } | { ok: false; code?: string };
				try {
					const res = await w.library.applySparseNative(app, activePort);
					outcome = { ok: true, id: res.nativeEntryId };
				} catch (err: any) {
					outcome = { ok: false, code: err?.code };
				}
				const journalRows = readFileSync(journalCopy, "utf8")
					.trim()
					.split("\n")
					.map((line) => {
						const parsed = JSON.parse(line);
						if (parsed.kind === "sparse-progress") parsed.at = AT;
						return JSON.stringify(parsed);
					});
				return {
					outcome,
					calls,
					nativeSha: sha(readFileSync(nativeCopy)),
					journalSha: sha(journalRows.join("\n")),
				};
			};

			for (const mode of [undefined, "conflict", "abandon"] as const) {
				const plain = await runPortTwin(false, mode);
				const wrapped = await runPortTwin(true, mode);
				expect(wrapped.outcome).toEqual(plain.outcome);
				expect(wrapped.calls).toEqual(plain.calls);
				expect(wrapped.nativeSha).toBe(plain.nativeSha);
				expect(wrapped.journalSha).toBe(plain.journalSha);
			}
			expect(sha(readFileSync(w.h.source))).toBe(sha(baseNative));
			expect(sha(readFileSync(w.config.planPath))).toBe(sha(baseJournal));
		} finally {
			rmSync(twinDir, { recursive: true, force: true });
			await w.close();
		}
	});
});
