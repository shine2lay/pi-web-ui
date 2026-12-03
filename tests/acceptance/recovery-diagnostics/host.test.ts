import { expect, it, vi } from "vitest";
import { LeadCompactionHost, type LeadHostPorts } from "../../../server/lead-compaction-host.js";
import { createLeadChecks } from "../../../server/lead-compaction-checks.js";
import type { LeadExecutor, LeadNativeHost, Status, VerifiedCommit } from "../../../server/lead-compaction-contract.js";
import { readRecoveryDiagnostic, type RecoveryStage } from "../../../server/lead-recovery-diagnostic.js";

function fixture() {
	const ports: LeadHostPorts = {
		resolveHome: () => ({ source: "/tmp/synthetic-not-opened-1199", role: "synthetic", bindingEpoch: 1 }),
		busy: () => false,
		invalidate: vi.fn(),
		acknowledge: vi.fn(async () => {}),
		coldApply: vi.fn(async () => ({ nativeEntryId: "synthetic-native" })),
		verifySource: vi.fn(async () => {}),
		reconstruct: vi.fn(async () => {
			throw new Error("unused");
		}),
		sparse: {
			validate() {},
			apply: vi.fn(),
			findApplied: () => undefined,
			warm: async () => 0,
			cacheRows: () => ({ held: 0, released: 0 }),
		},
	};
	const host = new LeadCompactionHost(ports);
	const fence = host.captureFence("synthetic-home");
	const verified = {
		fence,
		prepared: { strategy: "sparse", planId: "frozen", planHash: "frozen-hash", originalFence: fence },
		draft: { strategy: "sparse", application: {} },
	} as VerifiedCommit;
	const apply = () => host.tryApply(host.issueTicket(verified));
	return { host, ports, apply, file: host.admission.file(fence.source) };
}
function diagnostic(value: unknown, stage: RecoveryStage, cause: string) {
	const safe = readRecoveryDiagnostic(value);
	expect(safe).toBeDefined();
	expect(safe?.stage).toBe(stage);
	expect(safe?.cause).toBe(cause);
	expect(Date.now() - Date.parse(safe!.observedAt)).toBeGreaterThanOrEqual(0);
}
it.each([
	["coldApply", "host-apply"],
	["acknowledge", "host-acknowledge"],
] as const)("reports %s without releasing admission or changing the generic outcome", async (port, stage) => {
	const f = fixture();
	vi.mocked(f.ports[port]).mockRejectedValue(new Error("native-prefix-changed"));
	const status = await f.apply();
	expect(status).toMatchObject({
		state: "blocked",
		errorCode: "native-recovery-required",
		planId: "frozen",
		planHash: "frozen-hash",
	});
	expect(f.file.recovery).toBe(true);
	expect(f.file.locked).toBe(false);
	expect(f.host.admission.acquire(f.file)).toBe(false);
	expect(f.ports.coldApply).toHaveBeenCalledTimes(1);
	expect(f.ports.reconstruct).not.toHaveBeenCalled();
	diagnostic(status.latestRecoveryFailure, stage, "NATIVE_PREFIX_CHANGED");
});
it("unknown errors cannot leak through host status", async () => {
	const f = fixture();
	vi.mocked(f.ports.coldApply).mockRejectedValue(
		Object.assign(new Error("PRIVATE_PAYLOAD"), { stack: "PRIVATE_STACK", payload: "PRIVATE_BODY" }),
	);
	const status = await f.apply();
	expect(JSON.stringify(status)).not.toContain("PRIVATE");
	expect(f.file.recovery).toBe(true);
	diagnostic(status.latestRecoveryFailure, "host-apply", "UNKNOWN");
});
it.each(["E_SPARSE_CACHE_VOID", "E_SPARSE_ABANDONED"])("special branch %s remains unchanged", async (code) => {
	const f = fixture();
	vi.mocked(f.ports.coldApply).mockRejectedValue(Object.assign(new Error("private"), { code }));
	const status = await f.apply();
	expect(status.errorCode).toBe(code === "E_SPARSE_CACHE_VOID" ? "prefix-cache-void" : "sparse-abandoned");
	expect(status.state).toBe(code === "E_SPARSE_CACHE_VOID" ? "waiting_busy" : "blocked");
	expect(status.latestRecoveryFailure).toBeUndefined();
	expect(f.file.recovery).toBe(false);
	expect(f.ports.acknowledge).not.toHaveBeenCalled();
});
it("success acknowledges exactly once; diagnostics add no operation", async () => {
	const f = fixture();
	expect((await f.apply()).state).toBe("applied");
	expect(f.ports.acknowledge).toHaveBeenCalledTimes(1);
	expect(f.ports.coldApply).toHaveBeenCalledTimes(1);
	expect(f.file.recovery).toBe(false);
});
it.each(["recover-source", "recover-reconstruct"] as const)(
	"recovery retains the original error identity and reports %s",
	async (stage) => {
		const f = fixture();
		vi.mocked(f.ports.coldApply).mockRejectedValueOnce(new Error("initial-private"));
		await f.apply();
		// Pure fake session: fail before native apply or disk sync can be reached.
		f.file.session = {
			sessionId: "synthetic-home",
			sessionManager: { getSessionFile: () => f.file.source, getLeafId: () => null },
		} as never;
		const error = new Error("native-prefix-changed");
		vi.mocked(stage === "recover-source" ? f.ports.verifySource : f.ports.reconstruct).mockRejectedValue(error);
		await expect(f.host.recover("synthetic-home")).rejects.toBe(error);
		expect(f.file.recovery).toBe(true);
		expect(f.ports.acknowledge).not.toHaveBeenCalled();
		diagnostic((f.host as LeadNativeHost).latestRecoveryFailure?.("synthetic-home"), stage, "NATIVE_PREFIX_CHANGED");
	},
);
it("checks report the latest failure rather than the initial failure time/cause", async () => {
	const initial = { stage: "host-apply", cause: "UNKNOWN", observedAt: "2026-01-01T00:00:00.000Z" } as const;
	const latest = {
		stage: "recover-source",
		cause: "NATIVE_PREFIX_CHANGED",
		observedAt: new Date().toISOString(),
	} as const;
	const host = {
		captureFence: vi.fn(),
		issueTicket: vi.fn(),
		tryApply: vi.fn(async (): Promise<Status> => ({
			sessionId: "s",
			state: "blocked",
			errorCode: "native-recovery-required",
			latestRecoveryFailure: initial,
		})),
		recover: vi.fn(async () => {
			throw new Error("private");
		}),
		latestRecoveryFailure: () => latest,
	};
	const executor = {
		prepare: vi.fn(),
		resume: vi.fn(async () => ({})),
		acknowledge: vi.fn(),
	} as unknown as LeadExecutor;
	const result = await createLeadChecks(host, executor).recoverPending("s", "frozen", "hash");
	expect(result.nextRetryReason).toBe("native-recovery-required");
	expect(host.recover).toHaveBeenCalledTimes(1);
	expect(executor.prepare).not.toHaveBeenCalled();
	expect(executor.acknowledge).not.toHaveBeenCalled();
	expect(result.latestRecoveryFailure).toEqual(latest);
	expect(JSON.stringify(result)).not.toContain("private");
});
