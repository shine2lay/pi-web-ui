import { withOpenPhase } from "./open-phase.js";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { ClientSession } from "./agent-service.js";
import { addonBundlePath } from "./addon-bundle-paths.js";
import { resolvePiSdkFile } from "./sdk-file-patch.js";
import {
	coldNativeApply,
	nativeSourceVerifier,
	nativePrefixVerifier,
	nativeRecoveryInspection,
} from "./lead-compaction-cold.js";
import {
	createWebLeadCompactionHost,
	readNativeLeadObservation,
	nativeLeadAdmission,
} from "./lead-compaction-runtime.js";
import { enumerateCanonicalHomes, leadHomeRevision, resolveCanonicalLeadHome } from "./lead-compaction-homes.js";
import { createLeadChecks } from "./lead-compaction-checks.js";
import { createSparseHostPorts, type SparseLibrary } from "./lead-compaction-sparse.js";
import { createLeadScheduler, type LeadScheduler } from "./lead-compaction-scheduler.js";
import { attachLeadLifecycle } from "./lead-compaction-lifecycle.js";
import { leadLifecycleHooks } from "./lead-compaction-events.js";
import type { LeadExecutor, Status } from "./lead-compaction-contract.js";
import {
	formatRecoveryDiagnostic,
	readRecoveryDiagnostic,
	readRecoveryFailure,
	type RecoveryDiagnostic,
} from "./lead-recovery-diagnostic.js";
import type { LeadCompactionHost } from "./lead-compaction-host.js";

let scheduler: LeadScheduler | undefined, detach: (() => void) | undefined;
let executor: (LeadExecutor & { close(): Promise<void> }) | undefined;
let host: LeadCompactionHost | undefined, checks: ReturnType<typeof createLeadChecks> | undefined;
let inspect: ReturnType<typeof nativeRecoveryInspection> | undefined;
let verifySource: ReturnType<typeof nativeSourceVerifier> | undefined;
let startup: Promise<void> | undefined,
	errorCode: string | undefined,
	stopped = false;
const opening = new Map<string, Promise<void>>();
// Diagnostic-only observations from normal-open, which runs outside scheduler.cycle.
const openFailures = new Map<string, RecoveryDiagnostic>();
/** Read only through the authenticated diagnostics transport, never public health. */
export function leadCompactionDiagnostics() {
	const homes = new Map<string, Status>((scheduler?.status() ?? []).map((status) => [status.sessionId, status]));
	const canonical = new Set(enumerateCanonicalHomes().map((home) => home.sessionId));
	for (const [sessionId, latestRecoveryFailure] of openFailures) {
		if (!canonical.has(sessionId)) {
			openFailures.delete(sessionId);
			continue;
		}
		const status = homes.get(sessionId) ?? { sessionId, state: "blocked", errorCode: "native-recovery-required" };
		const previous = status.latestRecoveryFailure;
		if (!previous || previous.observedAt <= latestRecoveryFailure.observedAt)
			homes.set(sessionId, { ...status, latestRecoveryFailure });
	}
	return { enabled: !!detach, errorCode, homes: [...homes.values()] };
}
export function startLeadCompaction(): Promise<void> {
	return (startup ??= (async () => {
		try {
			const sdkModule = resolvePiSdkFile("core", "session-manager.js");
			if (!sdkModule) throw new Error("sdk-unavailable");
			const openVikingRoot = addonBundlePath("/home/shinelay/projects/pi-openviking");
			const load = (file: string) => import(pathToFileURL(join(openVikingRoot, "src", "v2", file)).href);
			const [configuration, api, sparseNative, sparseValidation, sparseExecutor, handoffPlan] = await Promise.all([
				load("lead-executor-config.ts"),
				load("lead-executor.ts"),
				load("lead-sparse-native.ts"),
				load("lead-sparse-plan.ts"),
				load("lead-sparse-executor.ts"),
				load("lead-handoff-plan.ts"),
			]);
			if (stopped) throw new Error("lead-recovery-stopped");
			const config = configuration.defaultLeadExecutorConfig(sdkModule),
				native = { ...config, openVikingRoot };
			const ports = ClientSession.leadCompactionPorts(
				(prepared, result) => executor!.acknowledge(prepared, result),
				coldNativeApply(native),
				(verifySource = nativeSourceVerifier(native)),
			);
			host = createWebLeadCompactionHost(ports);
			executor = api.createLeadExecutor(config, host, {
				observation: (sessionId: string) => {
					const home = resolveCanonicalLeadHome(sessionId);
					return home ? readNativeLeadObservation(home.source) : {};
				},
				progress: (status: Parameters<LeadScheduler["progress"]>[0]) => scheduler?.progress(status),
			});
			const library = {
				...sparseValidation,
				...sparseNative,
				...sparseExecutor,
				appendSparseNativeProgress: handoffPlan.appendSparseNativeProgress,
				sparseNativeStarted: handoffPlan.sparseNativeStarted,
				prepareLeadHandoffRecords: handoffPlan.prepareLeadHandoffRecords,
			} as SparseLibrary;
			const verifyPrefix = nativePrefixVerifier(native);
			ports.sparse = createSparseHostPorts({
				library,
				captureFence: (id) => host!.captureFence(id),
				resolveHome: ports.resolveHome,
				verifyPrefix,
				primePrefix: verifyPrefix.prime,
				planPath: config.planPath,
			});
			checks = createLeadChecks(host, executor!);
			inspect = nativeRecoveryInspection(native);
			scheduler = createLeadScheduler({
				discovery: { enumerateCanonicalHomes },
				checks,
				publish: () => {},
				revision: leadHomeRevision,
			});
			detach = attachLeadLifecycle(scheduler, leadLifecycleHooks);
		} catch {
			errorCode = "E_LEAD_STARTUP";
			await executor?.close();
			throw new Error(errorCode);
		}
	})());
}
/** Before a canonical home is opened, reconcile a DURABLE partial application without a model turn. */
export async function ensureLeadRecoveryBeforeOpen(source: string): Promise<void> {
	const home = enumerateCanonicalHomes()
		.map((h) => ({ sessionId: h.sessionId, home: resolveCanonicalLeadHome(h.sessionId) }))
		.find((h) => h.home?.source === source);
	if (!home) return; // Ordinary/assigned worker sessions never acquire lead recovery authority.
	if (stopped) throw new Error("lead-recovery-stopped");
	const existing = opening.get(source);
	if (existing) return withOpenPhase("recovery-existing", () => existing);
	const operation = (async () => {
		await withOpenPhase("startup", () => startLeadCompaction());
		if (!host || !checks || !inspect) throw new Error("lead-recovery-unavailable");
		const file = nativeLeadAdmission.file(source);
		if (file.session && !file.recovery) {
			openFailures.delete(home.sessionId);
			return;
		}
		let pendingObserved = false;
		let latest: RecoveryDiagnostic | undefined;
		const previousFailure = host.latestRecoveryFailure(home.sessionId);
		let recovering = false;
		try {
			const pending = await withOpenPhase("cold-inspect", () => inspect!(source, home.sessionId));
			pendingObserved = pending.length > 0;
			if (pending.length > 1) throw new Error("multiple-pending-native-applications");
			if (!pending.length) {
				// Ops #1234: nothing pending on disk and nothing owed (an open marked an application pending that then
				// finished): release once the source verifies, never hold until a restart. Locked/applying/owed: recover decides.
				const released =
					file.recovery &&
					!host.owes(source) &&
					(await withOpenPhase("host-recover", () =>
						nativeLeadAdmission.releaseUnowed(file, () => verifySource!(source, home.sessionId)),
					));
				if (released) console.log(`[lead-compaction] home open released an unowed recovery hold: ${home.sessionId}`);
				else if (file.recovery) {
					recovering = true;
					await withOpenPhase("host-recover", () => host!.recover(home.sessionId));
				}
				openFailures.delete(home.sessionId);
				return;
			}
			host.markSparsePending(home.sessionId, pending[0]);
			recovering = true;
			const result = await withOpenPhase("recover-pending", () =>
				checks!.recoverPending(home.sessionId, pending[0].applicationId, pending[0].applicationHash),
			);
			latest = readRecoveryDiagnostic(result.latestRecoveryFailure);
			// §4n: an abandoned application released the chat as it is; the open goes ahead.
			const abandoned = result.state === "blocked" && result.errorCode === "sparse-abandoned";
			if ((result.state !== "applied" && !abandoned) || file.recovery) throw new Error("lead-native-recovery-held");
			openFailures.delete(home.sessionId);
		} catch (error) {
			if (pendingObserved) file.recovery = true;
			openFailures.set(
				home.sessionId,
				latest ??
					readRecoveryFailure(error) ??
					(recovering && host.latestRecoveryFailure(home.sessionId) !== previousFailure
						? readRecoveryDiagnostic(host.latestRecoveryFailure(home.sessionId))
						: undefined) ??
					formatRecoveryDiagnostic(recovering ? "checks-recover" : "recover-source", error, new Date().toISOString()),
			);
			throw error;
		}
	})();
	opening.set(source, operation);
	try {
		await operation;
	} finally {
		if (opening.get(source) === operation) opening.delete(source);
	}
}
export async function stopLeadCompaction(): Promise<void> {
	stopped = true;
	await startup?.catch(() => {});
	detach?.();
	detach = undefined;
	await executor?.close();
}
