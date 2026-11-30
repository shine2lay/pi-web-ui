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
const CAUSES = {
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
} as const;
export type RecoveryCause = (typeof CAUSES)[keyof typeof CAUSES] | "UNKNOWN";
export interface RecoveryDiagnostic {
	readonly stage: RecoveryStage;
	readonly cause: RecoveryCause;
	/** Server observation, not the original failure time or a journal timing measurement. */
	readonly observedAt: string;
}
function own(value: unknown, key: string): unknown {
	try {
		if (!value || typeof value !== "object") return undefined;
		return Object.getOwnPropertyDescriptor(value, key)?.value;
	} catch {
		return undefined;
	}
}
function timestamp(value: unknown): value is string {
	if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return false;
	const time = Date.parse(value);
	return Number.isFinite(time) && new Date(time).toISOString() === value;
}
/** Rebuild, never spread, transport input. Unknown enum/time means no trusted diagnostic. */
export function readRecoveryDiagnostic(value: unknown): RecoveryDiagnostic | undefined {
	const stage = own(value, "stage"),
		cause = own(value, "cause"),
		observedAt = own(value, "observedAt");
	if (
		!RECOVERY_STAGES.includes(stage as RecoveryStage) ||
		(cause !== "UNKNOWN" && !Object.values(CAUSES).includes(cause as (typeof CAUSES)[keyof typeof CAUSES])) ||
		!timestamp(observedAt)
	)
		return undefined;
	return Object.freeze({ stage: stage as RecoveryStage, cause: cause as RecoveryCause, observedAt });
}
/** Read a worker Error's metadata without invoking accessors or proxy traps outside the codec. */
export function readRecoveryFailure(error: unknown): RecoveryDiagnostic | undefined {
	return readRecoveryDiagnostic(own(error, "latestRecoveryFailure"));
}
/** Only an exact own static message maps to a code. No coercion, substring matching, stack or payload. */
export function formatRecoveryDiagnostic(stage: RecoveryStage, error: unknown, observedAt: string): RecoveryDiagnostic {
	const message = own(error, "message");
	const cause =
		typeof message === "string" && Object.hasOwn(CAUSES, message) ? CAUSES[message as keyof typeof CAUSES] : "UNKNOWN";
	const result = readRecoveryDiagnostic({ stage, cause, observedAt });
	if (!result) throw new Error("invalid-recovery-diagnostic");
	return result;
}
