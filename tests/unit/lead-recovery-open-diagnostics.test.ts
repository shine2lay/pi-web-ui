import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
const f = vi.hoisted(() => ({
	root: "",
	file: { recovery: true, session: undefined },
	inspect: vi.fn(),
	recoverPending: vi.fn(),
	recover: vi.fn(),
	latestRecoveryFailure: vi.fn(),
	status: vi.fn(),
}));
vi.mock("../../server/agent-service.js", () => ({ ClientSession: { leadCompactionPorts: () => ({}) } }));
vi.mock("../../server/addon-bundle-paths.js", () => ({ addonBundlePath: () => f.root }));
vi.mock("../../server/sdk-file-patch.js", () => ({ resolvePiSdkFile: () => "/synthetic/sdk.js" }));
vi.mock("../../server/lead-compaction-runtime.js", () => ({
	createWebLeadCompactionHost: () => ({
		markSparsePending: vi.fn(),
		recover: f.recover,
		latestRecoveryFailure: f.latestRecoveryFailure,
	}),
	readNativeLeadObservation: vi.fn(),
	nativeLeadAdmission: { file: () => f.file },
}));
vi.mock("../../server/lead-compaction-homes.js", () => ({
	enumerateCanonicalHomes: () => [{ sessionId: "synthetic" }],
	resolveCanonicalLeadHome: () => ({ source: "/synthetic/home" }),
	leadHomeRevision: () => undefined,
}));
vi.mock("../../server/lead-compaction-checks.js", () => ({
	createLeadChecks: () => ({ recoverPending: f.recoverPending }),
}));
vi.mock("../../server/lead-compaction-cold.js", () => ({
	coldNativeApply: vi.fn(),
	nativeSourceVerifier: vi.fn(),
	nativePrefixVerifier: () => ({ prime: vi.fn() }),
	nativeRecoveryInspection: () => f.inspect,
}));
vi.mock("../../server/lead-compaction-sparse.js", () => ({ createSparseHostPorts: vi.fn() }));
vi.mock("../../server/lead-compaction-scheduler.js", () => ({ createLeadScheduler: () => ({ status: f.status }) }));
vi.mock("../../server/lead-compaction-lifecycle.js", () => ({ attachLeadLifecycle: () => () => {} }));
vi.mock("../../server/lead-compaction-events.js", () => ({ leadLifecycleHooks: {} }));
beforeEach(async () => {
	vi.resetModules();
	vi.resetAllMocks();
	f.file.recovery = true;
	f.root = await mkdtemp(join(tmpdir(), "recovery-open-diagnostics-"));
	await mkdir(join(f.root, "src/v2"), { recursive: true });
	// External synthetic startup modules: no native writer, model, or real add-on configuration.
	for (const name of [
		"lead-executor-config",
		"lead-executor",
		"lead-sparse-native",
		"lead-sparse-plan",
		"lead-sparse-executor",
		"lead-handoff-plan",
	])
		await writeFile(
			join(f.root, "src/v2", `${name}.ts`),
			"export const defaultLeadExecutorConfig = () => ({}); export const createLeadExecutor = () => ({close: async () => {}});",
		);
	f.status.mockReturnValue([{ sessionId: "synthetic", state: "blocked", at: "2026-01-01T00:00:00.000Z" }]);
	f.inspect.mockResolvedValue([{ applicationId: "same-plan", applicationHash: "same-hash" }]);
});
afterEach(async () => {
	await rm(f.root, { recursive: true, force: true });
});
it("normal-open exposes latest metadata immediately without a scheduled check or changing Status.at", async () => {
	const latest = { stage: "recover-apply", cause: "UNKNOWN", observedAt: "2026-11-30T05:00:00.000Z" };
	f.recoverPending.mockResolvedValue({
		sessionId: "synthetic",
		state: "blocked",
		errorCode: "native-recovery-required",
		latestRecoveryFailure: latest,
	});
	const api = await import("../../server/lead-compaction-integration.js");
	await expect(api.ensureLeadRecoveryBeforeOpen("/synthetic/home")).rejects.toThrow("lead-native-recovery-held");
	expect(api.leadCompactionDiagnostics().homes[0]).toMatchObject({
		at: "2026-01-01T00:00:00.000Z",
		latestRecoveryFailure: latest,
	});
	expect(f.recoverPending).toHaveBeenCalledExactlyOnceWith("synthetic", "same-plan", "same-hash");
	f.recoverPending.mockImplementation(async () => {
		f.file.recovery = false;
		return { state: "applied" };
	});
	await api.ensureLeadRecoveryBeforeOpen("/synthetic/home");
	expect(api.leadCompactionDiagnostics().homes[0].latestRecoveryFailure).toBeUndefined();
});
it.each(["known", "private"])("inspection failure %s is visible even without a scheduler snapshot", async (kind) => {
	f.status.mockReturnValue([]);
	const metadata = {
		stage: "cold-inspect",
		cause: "UNSUPPORTED_NATIVE_VERSION",
		observedAt: "2026-11-30T05:00:00.000Z",
	};
	const error = Object.assign(
		new Error("PRIVATE_PAYLOAD"),
		kind === "known" ? { latestRecoveryFailure: metadata } : {},
	);
	f.inspect.mockRejectedValue(error);
	const api = await import("../../server/lead-compaction-integration.js");
	await expect(api.ensureLeadRecoveryBeforeOpen("/synthetic/home")).rejects.toBe(error);
	const result = api.leadCompactionDiagnostics();
	expect(result.homes[0].latestRecoveryFailure).toMatchObject(
		kind === "known" ? metadata : { stage: "recover-source", cause: "UNKNOWN" },
	);
	expect(JSON.stringify(result)).not.toContain("PRIVATE");
	expect(f.recoverPending).not.toHaveBeenCalled();
});
