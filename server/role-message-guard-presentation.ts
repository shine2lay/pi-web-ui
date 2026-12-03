import type { GuardResult } from "./role-message-guard-contract.js";
import type { GuardPolicy, GuardRequestAny, GuardStoreStateAny } from "./role-message-guard-contract-v2.js";
import { ROLE_MESSAGE_POLICY } from "./role-message-limits.js";
export function outcomeId(res: unknown): string {
	const r = res as GuardResult;
	return r && typeof r === "object" && r.state === "accepted" ? r.receipt.messageId : "notice pending";
}
export function outcomeText(res: unknown): string {
	const r = res as { state?: string; reason?: string };
	if (r?.state === "blocked") return blockedText((res as { reason: string }).reason);
	if (r?.state === "context_needed")
		return "every context field is needed (goal, progressAndChanges, whyNeeded, nextStepAndOutcome, timeCostRisk, exactCommunicationAuthority, and at least one outstandingQuestions and optionsAndTradeoffs line), at most 16 KB.";
	return r?.reason ?? r?.state ?? "unknown";
}
export function blockedText(reason: string, policy: GuardPolicy = ROLE_MESSAGE_POLICY): string {
	const texts: Record<string, string> = {
		ordinary_hourly: `this role has sent ${policy.ordinary.acceptedPerOrigin} role messages in the last hour (the limit is ${policy.ordinary.acceptedPerOrigin}). Ask the owner before sending more.`,
		causality_unknown: "this chat's place in its chain can't be proved. Ask the owner how to go on.",
		scope_mismatch: "outside the grant's roles or task.",
		grant_denied: "the approval was denied.",
		grant_expired: "the grant (or request) has expired; ask again.",
		grant_exhausted: "the grant's sends are used up; ask again.",
		grant_revoked: "the grant was revoked.",
		request_capacity: "too many open approval requests from this role (20).",
		duplicate_slot: "that notice was already sent.",
		held: "held by a pause.",
		clock_untrusted: "the server's clock can't be trusted right now.",
		retention_capacity: "the ladder's storage is full; tell Ops.",
		identity_conflict: "a different request with the same id exists.",
		rollback_depth: "the ladder is rolled back to the native 6-message limit.",
		persistence_unavailable: "the ladder's storage is unavailable; tell Ops.",
		authority_unavailable: "this chat isn't bound to its role right now.",
		invalid_input: "the request isn't valid.",
	};
	return texts[reason] ?? reason;
}
export function requestText(r: GuardRequestAny, state: GuardStoreStateAny | null): string {
	const g = r.grantId ? state?.grants.find((x) => x.id === r.grantId) : undefined;
	const grant = g
		? ` Grant ${g.id}: ${g.state}, ${g.acceptedUses} of ${g.maximumUses} used, until ${new Date(g.expiresAt).toISOString()}.`
		: "";
	return `Request ${r.binding.requestId} (generation ${r.binding.generation}): ${r.state}; ${r.binding.tier === "owner" ? "the owner" : "the COO"} decides; up to ${r.binding.quantity} send(s), messages ${r.binding.causal.nextHop} to ${r.binding.upperHop}.${grant}`;
}
