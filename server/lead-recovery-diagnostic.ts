import { types } from "node:util";

/** Closed, content-free metadata. Never use this as recovery authority or journal state. */
export const RECOVERY_STAGES = [
	"host-apply",
	"host-finish",
	"host-acknowledge",
	"recover-ready",
	"recover-source",
	"recover-reconstruct",
	"recover-apply",
	"recover-readback",
	"recover-acknowledge",
	"checks-recover",
	"cold-start",
	"cold-inspect",
	"cold-prefix",
	"cold-apply",
	"cold-readback",
	"cold-transport",
] as const;
export type RecoveryStage = (typeof RECOVERY_STAGES)[number];

export const RECOVERY_BRANCHES = ["cold", "loaded"] as const;
export type RecoveryBranch = (typeof RECOVERY_BRANCHES)[number];

export const RECOVERY_PORTS = [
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
export type RecoveryPort = (typeof RECOVERY_PORTS)[number];

/** Inspected reachable static own-data error.code producers (E_SPARSE_ABANDONED is control flow, never a failure cause). */
const CODE_CAUSES = {
	E_SPARSE_NATIVE_CONFLICT: "E_SPARSE_NATIVE_CONFLICT",
	E_SPARSE_PLAN_INVALID: "E_SPARSE_PLAN_INVALID",
	E_SPARSE_FOLD_INVALID: "E_SPARSE_FOLD_INVALID",
	E_SPARSE_APPLY_CONTRADICTION: "E_SPARSE_APPLY_CONTRADICTION",
	E_SPARSE_MULTIPLE_PENDING: "E_SPARSE_MULTIPLE_PENDING",
	E_SPARSE_CACHE_VOID: "E_SPARSE_CACHE_VOID",
	E_SPARSE_PLAN_REQUIRED: "E_SPARSE_PLAN_REQUIRED",
	E_SPARSE_UNOWNED_APPLICATION: "E_SPARSE_UNOWNED_APPLICATION",
	E_SPARSE_SOURCE_CHANGED: "E_SPARSE_SOURCE_CHANGED",
	E_SPARSE_RETAINED_CHANGED: "E_SPARSE_RETAINED_CHANGED",
	E_SPARSE_EXECUTOR_FAILURE: "E_SPARSE_EXECUTOR_FAILURE",
	E_HANDOFF_PLAN_INVALID: "E_HANDOFF_PLAN_INVALID",
	E_HANDOFF_PLAN_CONFLICT: "E_HANDOFF_PLAN_CONFLICT",
	E_HANDOFF_SPARSE_PENDING: "E_HANDOFF_SPARSE_PENDING",
	E_HANDOFF_ANCHOR_CHANGED: "E_HANDOFF_ANCHOR_CHANGED",
	E_HANDOFF_FENCE_INVALID: "E_HANDOFF_FENCE_INVALID",
	E_HANDOFF_CHECKPOINT_INVALID: "E_HANDOFF_CHECKPOINT_INVALID",
	E_HANDOFF_FENCE_CHANGED: "E_HANDOFF_FENCE_CHANGED",
	E_HANDOFF_NATIVE_VERSION: "E_HANDOFF_NATIVE_VERSION",
	E_HANDOFF_APPLY_UNVERIFIED: "E_HANDOFF_APPLY_UNVERIFIED",
	E_EXECUTOR_FAILURE: "E_EXECUTOR_FAILURE",
	E_NO_IDENTITY: "E_NO_IDENTITY",
	E_RPI_TOOL_DENIED: "E_RPI_TOOL_DENIED",
	E_FOLD_HASH_CONFLICT: "E_FOLD_HASH_CONFLICT",
	E_FOLD_RANGE_UNKNOWN: "E_FOLD_RANGE_UNKNOWN",
	E_FOLD_PROTECTED: "E_FOLD_PROTECTED",
} as const;

/** Inspected reachable static own-data error.message producers (permitted ONLY when own code descriptor is absent). */
const MESSAGE_CAUSES = {
	"recovery-not-ready": "RECOVERY_NOT_READY",
	"native-recovery-mismatch": "NATIVE_RECOVERY_MISMATCH",
	"native-source-unverified": "NATIVE_SOURCE_UNVERIFIED",
	"native-prefix-unverified": "NATIVE_PREFIX_UNVERIFIED",
	"invalid-prefix-proof": "INVALID_PREFIX_PROOF",
	"native-prefix-changed": "NATIVE_PREFIX_CHANGED",
	"unsupported-native-version": "UNSUPPORTED_NATIVE_VERSION",
	"native-session-drift": "NATIVE_SESSION_DRIFT",
	"cold-sparse-plan-conflict": "COLD_SPARSE_PLAN_CONFLICT",
	"cold-authority-drift": "COLD_AUTHORITY_DRIFT",
	"cold-sparse-receipts-missing": "COLD_SPARSE_RECEIPTS_MISSING",
	"cold-sparse-readback-failed": "COLD_SPARSE_READBACK_FAILED",
	"cold-plan-conflict": "COLD_PLAN_CONFLICT",
	"cold-source-drift": "COLD_SOURCE_DRIFT",
	"cold-readback-failed": "COLD_READBACK_FAILED",
	"sparse-owner-changed": "SPARSE_OWNER_CHANGED",
	"slice-not-owned": "SLICE_NOT_OWNED",
	"sparse-authority-drift": "SPARSE_AUTHORITY_DRIFT",
	"file-owned-for-compaction": "FILE_OWNED_FOR_COMPACTION",
	"sparse-strategy-mismatch": "SPARSE_STRATEGY_MISMATCH",
	"sparse-plan-mismatch": "SPARSE_PLAN_MISMATCH",
	"unsupported-sparse-native-operation": "UNSUPPORTED_SPARSE_NATIVE_OPERATION",
	"not-canonical-home": "NOT_CANONICAL_HOME",
	"native-binding-drift": "NATIVE_BINDING_DRIFT",
	"native-owner-unavailable": "NATIVE_OWNER_UNAVAILABLE",
	"noncanonical-source": "NONCANONICAL_SOURCE",
	"opening-owner-collision": "OPENING_OWNER_COLLISION",
	"cached-owner-collision": "CACHED_OWNER_COLLISION",
	"stale-native-open": "STALE_NATIVE_OPEN",
	"unpersisted-session": "UNPERSISTED_SESSION",
	"recovery-not-owned": "RECOVERY_NOT_OWNED",
	"recovery-source-drift": "RECOVERY_SOURCE_DRIFT",
	"detached-native-writer": "DETACHED_NATIVE_WRITER",
	"stale-native-owner": "STALE_NATIVE_OWNER",
	"unbound-native-owner": "UNBOUND_NATIVE_OWNER",
	"unsupported-native-api": "UNSUPPORTED_NATIVE_API",
	"cold-cached-collision": "COLD_CACHED_COLLISION",
	"noncanonical-native-config": "NONCANONICAL_NATIVE_CONFIG",
	"prefix-strategy-mismatch": "PREFIX_STRATEGY_MISMATCH",
	"prefix-draft-required": "PREFIX_DRAFT_REQUIRED",
	"sparse-adapter-required": "SPARSE_ADAPTER_REQUIRED",
	"native-draft-mismatch": "NATIVE_DRAFT_MISMATCH",
	"native-plan-conflict": "NATIVE_PLAN_CONFLICT",
	"conflicting-native-recovery": "CONFLICTING_NATIVE_RECOVERY",
	"native-recovery-not-confirmed": "NATIVE_RECOVERY_NOT_CONFIRMED",
	"multiple-pending-native-applications": "MULTIPLE_PENDING_NATIVE_APPLICATIONS",
	"sparse-recovery-confirmation-unavailable": "SPARSE_RECOVERY_CONFIRMATION_UNAVAILABLE",
	E_HANDOFF_SOURCE_ID: "E_HANDOFF_SOURCE_ID",
} as const;

const RECOVERY_CAUSE_SET = new Set<string>([
	"UNKNOWN",
	...Object.values(CODE_CAUSES),
	...Object.values(MESSAGE_CAUSES),
]);

export type RecoveryCause =
	(typeof CODE_CAUSES)[keyof typeof CODE_CAUSES] | (typeof MESSAGE_CAUSES)[keyof typeof MESSAGE_CAUSES] | "UNKNOWN";

export interface RecoveryDiagnostic {
	readonly stage: RecoveryStage;
	readonly cause: RecoveryCause;
	/** Server observation, not the original failure time or a journal timing measurement. */
	readonly observedAt: string;
	readonly branch?: RecoveryBranch;
	readonly port?: RecoveryPort;
}

export interface RecoveryDiagnosticContext {
	readonly branch?: RecoveryBranch;
	readonly port?: RecoveryPort;
}

type OwnProp =
	{ readonly present: false } | { readonly present: true; readonly data: boolean; readonly value: unknown };

function ownProp(target: unknown, key: string): OwnProp {
	try {
		if (!target || (typeof target !== "object" && typeof target !== "function")) return { present: false };
		const desc = Object.getOwnPropertyDescriptor(target, key);
		if (!desc) return { present: false };
		if (!Object.hasOwn(desc, "value")) return { present: true, data: false, value: undefined };
		return { present: true, data: true, value: desc.value };
	} catch {
		return { present: true, data: false, value: undefined };
	}
}

/** Read an error's own-data string code without invoking accessors or failing on Proxy traps. */
export function ownErrorCode(error: unknown): string | undefined {
	const code = ownProp(error, "code");
	return code.present && code.data && typeof code.value === "string" ? code.value : undefined;
}

function timestamp(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString() === value;
}

function classifyCause(error: unknown): RecoveryCause {
	const code = ownProp(error, "code");
	if (code.present) {
		return code.data && typeof code.value === "string" && Object.hasOwn(CODE_CAUSES, code.value)
			? CODE_CAUSES[code.value as keyof typeof CODE_CAUSES]
			: "UNKNOWN";
	}
	const message = ownProp(error, "message");
	return message.present &&
		message.data &&
		typeof message.value === "string" &&
		Object.hasOwn(MESSAGE_CAUSES, message.value)
		? MESSAGE_CAUSES[message.value as keyof typeof MESSAGE_CAUSES]
		: "UNKNOWN";
}

function contextFields(context?: RecoveryDiagnosticContext): {
	branch?: RecoveryBranch;
	port?: RecoveryPort;
} {
	if (!context) return {};
	const branch = ownProp(context, "branch"),
		port = ownProp(context, "port");
	return {
		...(branch.present && !(branch.data && branch.value === undefined)
			? { branch: branch.value as RecoveryBranch }
			: {}),
		...(port.present && !(port.data && port.value === undefined) ? { port: port.value as RecoveryPort } : {}),
	};
}

/** Rebuild, never spread, transport input. Unknown/invalid present enum/time means no trusted diagnostic. */
export function readRecoveryDiagnostic(value: unknown): RecoveryDiagnostic | undefined {
	if (!value || typeof value !== "object") return undefined;
	try {
		if (Array.isArray(value)) return undefined;
	} catch {
		return undefined;
	}
	const stage = ownProp(value, "stage"),
		cause = ownProp(value, "cause"),
		observedAt = ownProp(value, "observedAt"),
		branch = ownProp(value, "branch"),
		port = ownProp(value, "port");
	if (
		!stage.present ||
		!stage.data ||
		!RECOVERY_STAGES.includes(stage.value as RecoveryStage) ||
		!cause.present ||
		!cause.data ||
		typeof cause.value !== "string" ||
		!RECOVERY_CAUSE_SET.has(cause.value) ||
		!observedAt.present ||
		!observedAt.data ||
		!timestamp(observedAt.value)
	)
		return undefined;
	if (branch.present && (!branch.data || !RECOVERY_BRANCHES.includes(branch.value as RecoveryBranch))) return undefined;
	if (port.present && (!port.data || !RECOVERY_PORTS.includes(port.value as RecoveryPort))) return undefined;
	return Object.freeze({
		stage: stage.value as RecoveryStage,
		cause: cause.value as RecoveryCause,
		observedAt: observedAt.value,
		...(branch.present ? { branch: branch.value as RecoveryBranch } : {}),
		...(port.present ? { port: port.value as RecoveryPort } : {}),
	});
}

/** Read an Error or Status object's metadata without invoking accessors or Proxy traps outside the codec. */
export function readRecoveryFailure(target: unknown): RecoveryDiagnostic | undefined {
	const prop = ownProp(target, "latestRecoveryFailure");
	return prop.present && prop.data ? readRecoveryDiagnostic(prop.value) : undefined;
}

/** Closed own-data code/message mapping only. No coercion, substring matching, stack or payload. */
export function formatRecoveryDiagnostic(
	stage: RecoveryStage,
	error: unknown,
	observedAt: string,
	context?: RecoveryDiagnosticContext,
): RecoveryDiagnostic {
	const cause = classifyCause(error);
	const result = readRecoveryDiagnostic({ stage, cause, observedAt, ...contextFields(context) });
	if (!result) throw new Error("invalid-recovery-diagnostic");
	return result;
}

/** Preserve validated inner worker stage/cause/time/port and enrich actual outer host branch/port. */
export function resolveRecoveryDiagnostic(
	stage: RecoveryStage,
	error: unknown,
	observedAt: string,
	context?: RecoveryDiagnosticContext,
): RecoveryDiagnostic {
	const inner = readRecoveryFailure(error);
	if (!inner) return formatRecoveryDiagnostic(stage, error, observedAt, context);
	const extra = contextFields(context);
	const branch = extra.branch !== undefined ? extra.branch : inner.branch;
	const port = inner.port !== undefined ? inner.port : extra.port;
	const merged = readRecoveryDiagnostic({
		stage: inner.stage,
		cause: inner.cause,
		observedAt: inner.observedAt,
		...(branch !== undefined ? { branch } : {}),
		...(port !== undefined ? { port } : {}),
	});
	if (!merged) throw new Error("invalid-recovery-diagnostic");
	return merged;
}

export interface RecoveryPortTracker {
	wrap<P extends Record<string, unknown>>(ports: P): P;
	portFor(error: unknown): RecoveryPort | undefined;
}

/** Shared wrapper for original sparse ports. Never awaits sync ports or mutates errors/kernels. */
export function createRecoveryPortTracker(): RecoveryPortTracker {
	let last: { readonly error: unknown; readonly port: RecoveryPort } | undefined;
	return {
		wrap<P extends Record<string, unknown>>(ports: P): P {
			const out: Record<string, unknown> = { ...ports };
			for (const name of RECOVERY_PORTS) {
				const fn = ports[name];
				if (typeof fn !== "function") continue;
				out[name] = function (this: unknown, ...args: unknown[]) {
					let result: unknown;
					try {
						result = (fn as (...a: unknown[]) => unknown).apply(this, args);
					} catch (error) {
						last = { error, port: name };
						throw error;
					}
					if (!types.isPromise(result)) return result;
					return (result as Promise<unknown>).then(
						(value) => value,
						(error) => {
							last = { error, port: name };
							throw error;
						},
					);
				};
			}
			return out as P;
		},
		portFor(error: unknown): RecoveryPort | undefined {
			return last && Object.is(last.error, error) ? last.port : undefined;
		},
	};
}
