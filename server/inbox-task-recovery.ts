import type { InboxCoordination } from "./inbox-coordination.js";
import type { InboxIntent } from "./inbox-ledger.js";
import type { InboxQueuePort } from "./inbox-runtime.js";

/** Called only while the canonical item coordinator is held. Never consult reply guard for tasks. */
export async function reconcileInboxTask(
	intent: InboxIntent,
	queue: InboxQueuePort | undefined,
	context: Pick<InboxCoordination, "item" | "lines" | "append">,
	orphaned: boolean,
): Promise<"done" | "open" | "unknown"> {
	const item = context.item();
	if (!item) return "unknown";
	const fence = { leaseId: intent.leaseId, epoch: intent.epoch };
	try {
		if (!queue) throw new Error("E_RPI_UNKNOWN");
		const card = await queue.find(intent.opKey);
		if (card) {
			if (card.payloadSha256 !== intent.payloadSha256) throw new Error("E_RPI_CONFLICT");
			context.append({
				op: "effect_done",
				...fence,
				effect: "task",
				opKey: intent.opKey,
				resultRef: String(card.queuedTask),
			});
			return "done";
		}
		// Qualified absence is not permission to rebind an orphan's credentials to a new helper.
		if (orphaned) {
			context.append({ op: "refusal", ...fence, code: "E_RPI_NOT_ACCEPTED" });
			context.append({ op: "release", ...fence, reason: "needs_home", need: "check" });
		}
		return "open";
	} catch {
		if (!context.lines().some((line) => line.op === "alarm" && line.cause === "unknown")) {
			context.append({ op: "alarm", attempts: item.lifecycle.attempts, cause: "unknown" });
		}
		return "unknown";
	}
}
