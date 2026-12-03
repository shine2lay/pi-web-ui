import { createHash, randomUUID } from "node:crypto";
import { inboxDigest } from "./inbox-home-reader.js";
import { inboxQueueForRole } from "./inbox-coordination.js";
import type { InboxClaim, InboxClaimResult, InboxRuntime, InboxTaskResult } from "./inbox-runtime.js";
import type { InboxNeed } from "./shared/inbox-wire.js";
import { inboxClaimable } from "./shared/inbox-wire.js";

/** U602.1 logical effect identity; not the concrete ticket/guard operation reference. */
export function inboxEffectKey(key: string, effect: "reply" | "task"): string {
	return createHash("sha256").update(`${key}:${effect}`).digest("hex");
}
export function inboxEffectId(opKey: string, claim: Pick<InboxClaim, "leaseId" | "epoch">): string {
	return createHash("sha256").update(`${opKey}:${claim.leaseId}:${claim.epoch}`).digest("hex");
}
const refused = (code: string, queuedTask?: number): InboxTaskResult => ({
	status: "refused",
	code,
	...(queuedTask === undefined ? {} : { queuedTask }),
});
const accepted = (queuedTask: number): InboxTaskResult => ({
	status: "accepted",
	queuedTask,
	replyOwed: true,
	semanticReceipt: null,
});

export function claimInboxHelper(
	runtime: InboxRuntime,
	key: string,
	holder: { kind: "helper"; role: string; session: string },
	/** Trusted reader admission recheck at the canonical claim write; never model input. */
	eligible?: () => boolean,
): Promise<InboxClaimResult> {
	return runtime
		.coordinate<InboxClaimResult>(key, async (context) => {
			const item = context.item();
			if (!item) return { code: "E_RPI_UNKNOWN" };
			if (holder.kind !== "helper" || holder.role !== item.role || !holder.session) return { code: "E_RPI_ROLE" };
			if (
				item.route !== "helper_eligible" ||
				item.effectivePriority === "P0" ||
				item.person !== null ||
				item.class === "passive"
			) {
				return { code: "E_RPI_ROUTE" };
			}
			if (!inboxClaimable(item))
				return { code: item.lifecycle.state === "claimed" ? "E_RPI_CLAIMED" : "E_RPI_NOT_OPEN" };
			if (sessionHasHelperLease(context.lines(true), holder.session)) return { code: "E_RPI_BUSY" };
			if (eligible && !eligible()) return { skipped: true };
			const epochs = context.lines().flatMap((line) => (line.op === "claim" ? [line.epoch] : []));
			const fence = { leaseId: randomUUID(), epoch: Math.max(0, ...epochs) + 1 };
			context.append({ op: "claim", holder, ...fence });
			return { key, session: holder.session, ...fence };
		})
		.catch(() => ({ code: "E_RPI_UNKNOWN" }));
}

/** Fold the canonical ledger without introducing a secondary lease registry. */
function sessionHasHelperLease(
	lines: ReturnType<import("./inbox-coordination.js").InboxCoordination["lines"]>,
	session: string,
): boolean {
	const live = new Map<string, string>();
	for (const line of lines) {
		if (line.op === "claim") {
			live.delete(line.key);
			if (line.holder.kind === "helper" && line.holder.session === session) live.set(line.key, line.leaseId);
		} else if (
			(line.op === "release" || line.op === "attempt" || (line.op === "effect_done" && line.effect === "reply")) &&
			live.get(line.key) === line.leaseId
		)
			live.delete(line.key);
	}
	return live.size > 0;
}

export function releaseInboxHelper(
	runtime: InboxRuntime,
	claim: InboxClaim,
	need: InboxNeed,
	note?: string,
): Promise<void> {
	return runtime.coordinate(claim.key, async (context) => {
		context.current(claim);
		const holder = context.lines().findLast((line) => line.op === "claim");
		if (holder?.holder.kind !== "helper") throw new Error("E_RPI_TARGET");
		context.append({
			op: "release",
			...claimFence(claim),
			reason: "needs_home",
			need,
			...(note === undefined ? {} : { noteSha256: inboxDigest(note) }),
		});
	});
}

/** The caller is the trusted helper host. Queue performs its own canonical argument/plan checks.
 * Holding coordinate covers journal lookup through HOME acceptance; never wait for a model/network.
 */
export function taskInboxHelper(
	runtime: InboxRuntime,
	claim: InboxClaim,
	params: Record<string, unknown>,
	opRef: string,
): Promise<InboxTaskResult> {
	// Snapshot before waiting for the key. The caller supplies canonically validated ORIGINAL JSON.
	const body: Record<string, unknown> = structuredClone(params);
	const payloadSha256 = inboxDigest(body);
	const opKey = inboxEffectKey(claim.key, "task");
	return runtime.coordinate(claim.key, async (context) => {
		const item = context.current(claim);
		const queue = inboxQueueForRole(runtime.ports, item.role);
		if (!queue || !opRef) return refused("E_RPI_UNKNOWN");
		const source = runtime.ports.messages.byId(item.source.ref);
		if (!source || !["question", "request", "reply"].includes(source.kind)) return refused("E_RPI_TARGET");
		const intents = context.lines().filter((line) => line.op === "effect_intent" && line.effect === "task");
		const previous = intents.at(-1);
		let recoveredAttempt = false;
		const card = await queue.find(opKey);
		context.current(claim);
		if (previous?.op === "effect_intent") {
			if (previous.leaseId !== claim.leaseId || previous.epoch !== claim.epoch) {
				recoveredAttempt =
					!card &&
					context
						.lines()
						.some(
							(line) =>
								line.op === "attempt" &&
								line.leaseId === previous.leaseId &&
								line.epoch === previous.epoch &&
								line.cause === "no_effect",
						);
				if (!recoveredAttempt) return refused("E_RPI_CONFLICT", card?.queuedTask);
			}
			if (previous.payloadSha256 !== payloadSha256) {
				context.append({ op: "conflict", seenHash: payloadSha256 });
				return refused("E_RPI_CONFLICT", card?.queuedTask);
			}
		}
		if (card) {
			if (!previous || card.payloadSha256 !== payloadSha256) return refused("E_RPI_CONFLICT", card.queuedTask);
			if (
				!context.lines().some((line) => line.op === "effect_done" && line.effect === "task" && line.opKey === opKey)
			) {
				context.append({
					op: "effect_done",
					...claimFence(claim),
					effect: "task",
					opKey,
					resultRef: String(card.queuedTask),
				});
			}
			return accepted(card.queuedTask);
		}
		if (context.lines().some((line) => line.op === "effect_done" && line.effect === "task" && line.opKey === opKey))
			return refused("E_RPI_UNKNOWN"); // A recorded acceptance plus missing journal receipt is not fresh absence.
		if (item.lifecycle.effect && item.lifecycle.effect.kind !== "task") return refused("E_RPI_EFFECT_PENDING");
		if (!previous || recoveredAttempt)
			context.append({
				op: "effect_intent",
				...claimFence(claim),
				effect: "task",
				opKey,
				payloadSha256,
				opRef: previous?.op === "effect_intent" ? previous.opRef : opRef,
			});
		const effectId = inboxEffectId(opKey, claim);
		const result = await queue.accept(
			{
				homeSession: queue.homeSession,
				effectId,
				opKey,
				payloadSha256,
				params: body,
				requester: {
					kind: "role",
					role: source.from.role,
					id: source.id,
					message: source.kind as "question" | "request" | "reply",
					via: "inbox-helper",
					opKey,
					payloadSha256,
				},
			},
			previous?.op === "effect_intent" ? previous.opRef : opRef,
		);
		if (result.status === "refused") {
			if (result.code === "E_RPI_NEEDS_HOME")
				context.append({
					op: "release",
					...claimFence(claim),
					reason: "needs_home",
					need: "plan",
				});
			return result;
		}
		// The ordinary journal, not an optimistic callback, proves local acceptance.
		const persisted = await queue.find(opKey);
		if (!persisted || persisted.payloadSha256 !== payloadSha256 || persisted.queuedTask !== result.queuedTask) {
			return refused("E_RPI_UNKNOWN");
		}
		context.append({
			op: "effect_done",
			...claimFence(claim),
			effect: "task",
			opKey,
			resultRef: String(persisted.queuedTask),
		});
		return accepted(persisted.queuedTask);
	});
}
function claimFence(claim: InboxClaim) {
	return { leaseId: claim.leaseId, epoch: claim.epoch };
}
