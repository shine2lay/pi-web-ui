// Ops #1234: a lead home held with nothing owed must open, not wait for a restart.
// Incident 12-02 (Systems home): an open landed while the home's own sparse application ran; its cold inspection
// still saw that application pending, so the open marked the file recovering. The application had finished, the
// loaded home made the confirmation refuse (native-recovery-not-confirmed), and every later open found nothing
// pending, asked the host to recover, and the host, owing nothing, answered recovery-not-ready until a restart.
// Real host, admission and checks; synthetic ports, executor and inspection (no native writer, no model).
import { mkdtemp, mkdir, realpath, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { FileAdmission, LeadAdmission } from "../../server/lead-compaction-admission.js";

const f = vi.hoisted(() => ({
	root: "",
	source: "",
	admission: undefined as unknown as LeadAdmission,
	inspect: vi.fn(),
	verifySource: vi.fn(),
	status: vi.fn(),
}));
vi.mock("../../server/agent-service.js", () => ({
	ClientSession: {
		leadCompactionPorts: (acknowledge: unknown, coldApply: unknown, verifySource: unknown) => ({
			resolveHome: () => ({ source: f.source, role: "systems", bindingEpoch: 0 }),
			busy: () => false,
			invalidate: () => {},
			acknowledge,
			coldApply,
			verifySource,
			reconstruct: () => Promise.reject(new Error("synthetic-no-reconstruct")),
		}),
	},
}));
vi.mock("../../server/addon-bundle-paths.js", () => ({ addonBundlePath: () => f.root }));
vi.mock("../../server/sdk-file-patch.js", () => ({ resolvePiSdkFile: () => "/synthetic/sdk.js" }));
vi.mock("../../server/lead-compaction-runtime.js", async () => {
	const { LeadAdmission } = await import("../../server/lead-compaction-admission.js");
	const { LeadCompactionHost } = await import("../../server/lead-compaction-host.js");
	f.admission = new LeadAdmission();
	return {
		createWebLeadCompactionHost: (ports: ConstructorParameters<typeof LeadCompactionHost>[0]) =>
			new LeadCompactionHost(ports, f.admission),
		readNativeLeadObservation: vi.fn(),
		nativeLeadAdmission: f.admission,
	};
});
vi.mock("../../server/lead-compaction-homes.js", () => ({
	enumerateCanonicalHomes: () => [{ sessionId: "synthetic" }],
	resolveCanonicalLeadHome: () => ({ source: f.source }),
	leadHomeRevision: () => undefined,
}));
vi.mock("../../server/lead-compaction-cold.js", () => ({
	coldNativeApply: () => () => Promise.reject(new Error("synthetic-no-cold-apply")),
	nativeSourceVerifier: () => f.verifySource,
	nativePrefixVerifier: () => Object.assign(vi.fn(), { prime: vi.fn() }),
	nativeRecoveryInspection: () => f.inspect,
}));
vi.mock("../../server/lead-compaction-sparse.js", () => ({ createSparseHostPorts: vi.fn() }));
vi.mock("../../server/lead-compaction-scheduler.js", () => ({ createLeadScheduler: () => ({ status: f.status }) }));
vi.mock("../../server/lead-compaction-lifecycle.js", () => ({ attachLeadLifecycle: () => () => {} }));
vi.mock("../../server/lead-compaction-events.js", () => ({ leadLifecycleHooks: {} }));

const PLAN = { applicationId: "s-synthetic-plan", applicationHash: "synthetic-hash" };
beforeEach(async () => {
	vi.resetModules();
	vi.resetAllMocks();
	f.root = await realpath(await mkdtemp(join(tmpdir(), "recovery-unowed-hold-")));
	f.source = join(f.root, "home.jsonl");
	await mkdir(join(f.root, "src/v2"), { recursive: true });
	// External synthetic add-on modules: the executor confirms the application finished (as it had on 12-02).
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
			"export const defaultLeadExecutorConfig = () => ({});" +
				"export const createLeadExecutor = () => ({ close: async () => {}, resume: async (planId, planHash) =>" +
				' ({ sessionId: "synthetic", state: "applied", planId, planHash }) });',
		);
	f.status.mockReturnValue([]);
	f.verifySource.mockResolvedValue(undefined);
});
afterEach(async () => {
	await rm(f.root, { recursive: true, force: true });
});

/** The loaded home whose own sparse application was running when the open landed (a held slice: recovery set). */
function heldLoadedHome(): FileAdmission {
	const file = f.admission.file(f.source);
	file.session = {
		sessionId: "synthetic",
		sessionManager: { getSessionFile: () => f.source, getLeafId: () => "leaf" },
	} as unknown as FileAdmission["session"];
	file.recovery = true;
	return file;
}
/** A role message waiting on the held home: resolves only once the hold is released. */
function waitingInput(file: FileAdmission): { started: () => boolean } {
	let started = false;
	void f.admission.input(file, async () => {
		started = true;
	});
	return { started: () => started };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

it("replays 12-02: after native-recovery-not-confirmed, the next open with nothing pending and nothing owed opens", async () => {
	const api = await import("../../server/lead-compaction-integration.js");
	await api.startLeadCompaction();
	const file = heldLoadedHome();
	f.inspect.mockResolvedValueOnce([PLAN]).mockResolvedValue([]);
	await expect(api.ensureLeadRecoveryBeforeOpen(f.source)).rejects.toThrow("native-recovery-not-confirmed");
	expect(file.recovery).toBe(true);
	const input = waitingInput(file);
	await flush();
	expect(input.started()).toBe(false);

	await api.ensureLeadRecoveryBeforeOpen(f.source);
	expect(file.recovery).toBe(false);
	expect(file.pendingSparse).toBeUndefined();
	expect(file.locked).toBe(false);
	expect(f.verifySource).toHaveBeenCalledExactlyOnceWith(f.source, "synthetic");
	await flush();
	expect(input.started()).toBe(true);
	expect(JSON.stringify(api.leadCompactionDiagnostics())).not.toContain("RECOVERY_NOT_READY");
	// The open after it goes straight through (loaded home, nothing held).
	await api.ensureLeadRecoveryBeforeOpen(f.source);
	expect(f.inspect).toHaveBeenCalledTimes(2);
});

it("still holds when the source fails verification", async () => {
	const api = await import("../../server/lead-compaction-integration.js");
	await api.startLeadCompaction();
	const file = heldLoadedHome();
	file.pendingSparse = { ...PLAN };
	f.inspect.mockResolvedValue([]);
	f.verifySource.mockRejectedValue(new Error("native-source-unverified"));
	const input = waitingInput(file);
	await expect(api.ensureLeadRecoveryBeforeOpen(f.source)).rejects.toThrow();
	expect(file.recovery).toBe(true);
	expect(file.pendingSparse).toEqual(PLAN);
	expect(file.locked).toBe(false);
	await flush();
	expect(input.started()).toBe(false);
	expect(api.leadCompactionDiagnostics().homes[0].latestRecoveryFailure).toMatchObject({ stage: "recover-source" });
});

it.each(["locked", "applying"] as const)(
	"still holds, without touching the source, while the file is %s",
	async (kind) => {
		const api = await import("../../server/lead-compaction-integration.js");
		await api.startLeadCompaction();
		const file = heldLoadedHome();
		if (kind === "locked") file.locked = true;
		else file.applying = true;
		f.inspect.mockResolvedValue([]);
		await expect(api.ensureLeadRecoveryBeforeOpen(f.source)).rejects.toThrow("recovery-not-ready");
		expect(file.recovery).toBe(true);
		expect(f.verifySource).not.toHaveBeenCalled();
	},
);

it("still holds when the inspection shows an application pending", async () => {
	const api = await import("../../server/lead-compaction-integration.js");
	await api.startLeadCompaction();
	const file = heldLoadedHome();
	f.inspect.mockResolvedValue([PLAN]);
	await expect(api.ensureLeadRecoveryBeforeOpen(f.source)).rejects.toThrow();
	await expect(api.ensureLeadRecoveryBeforeOpen(f.source)).rejects.toThrow();
	expect(file.recovery).toBe(true);
	expect(f.verifySource).not.toHaveBeenCalled();
});
