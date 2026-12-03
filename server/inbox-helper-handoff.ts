import type { InboxRuntime } from "./inbox-runtime.js";
import type { RoleMessageRecord } from "./role-messages.js";
import type { InboxFence } from "./shared/inbox-wire.js";

export interface HelperHomeHandoff extends InboxFence {
	msgId: string;
	role: string;
	file: string;
}

/** Read the last explicit transfer from the same canonical lease history.
 * No implicit HOME transfer on an unanswered turn and no claim or wake here. */
export async function selectHelperHomeHandoff(
	runtime: InboxRuntime,
	record: Readonly<RoleMessageRecord>,
	home: (role: string) => string | undefined,
): Promise<HelperHomeHandoff | undefined> {
	if (record.peer || record.replyId || record.state !== "delivered") return;
	return runtime.coordinate(`rm:${record.id}`, async (context) => {
		const item = context.item();
		if (
			!item ||
			item.role !== record.to.role ||
			item.route !== "home_only" ||
			item.lifecycle.state !== "open" ||
			item.lifecycle.lease ||
			(item.lifecycle.effect && !(item.lifecycle.effect.kind === "task" && item.lifecycle.effect.status === "accepted"))
		)
			return;
		const lines = context.lines();
		const claim = lines.findLast((line) => line.op === "claim");
		if (!claim || claim.holder.kind !== "helper") return;
		const released = lines.some(
			(line) =>
				line.op === "release" &&
				line.reason === "needs_home" &&
				line.leaseId === claim.leaseId &&
				line.epoch === claim.epoch &&
				line.seq > claim.seq,
		);
		if (!released) return;
		if (record.targetChat === "inbox helper" && !record.helperTransport) return;
		const file = home(item.role);
		if (!file) return;
		return { msgId: record.id, role: item.role, file, leaseId: claim.leaseId, epoch: claim.epoch };
	});
}
