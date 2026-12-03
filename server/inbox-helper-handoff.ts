import type { InboxRuntime } from "./inbox-runtime.js";
import type { RoleMessageRecord } from "./role-messages.js";
import type { InboxView, InboxLine, InboxFence } from "./shared/inbox-wire.js";

export interface HomeHandoffIntent extends InboxFence {
	file: string;
	hash: string;
}
export interface HelperHomeHandoff extends InboxFence {
	msgId: string;
	role: string;
	file: string;
}

export function validHomeHandoffIntent(value: unknown): value is HomeHandoffIntent {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const { file, leaseId, epoch, hash } = value as Partial<HomeHandoffIntent>;
	return (
		Object.keys(value).length === 4 &&
		typeof file === "string" &&
		file.startsWith("/") &&
		typeof leaseId === "string" &&
		leaseId.length > 0 &&
		Number.isSafeInteger(epoch) &&
		Number(epoch) > 0 &&
		typeof hash === "string" &&
		/^[a-f0-9]{40}$/.test(hash)
	);
}

/** Read the last explicit transfer from the same canonical lease history.
 * No implicit HOME transfer on an unanswered turn and no claim or wake here. */
export async function selectHelperHomeHandoff(
	runtime: InboxRuntime,
	record: Readonly<RoleMessageRecord>,
	home: (role: string) => string | undefined,
): Promise<HelperHomeHandoff | undefined> {
	if (record.peer || record.replyId || record.state !== "delivered") return;
	return runtime.coordinate(`rm:${record.id}`, async (context) =>
		qualify(record, context.item(), context.lines(), home),
	);
}

/** Synchronous read-only check for the native prompt freshness boundary. */
export function currentHelperHomeHandoff(
	runtime: InboxRuntime,
	record: Readonly<RoleMessageRecord>,
	home: (role: string) => string | undefined,
) {
	if (record.peer || record.replyId || record.state !== "delivered") return;
	const role = record.to.role;
	const read = runtime.read(role);
	if (read.status !== "ok") return;
	const key = `rm:${record.id}`;
	return qualify(
		record,
		read.items.find((item) => item.key === key),
		runtime.audit(role, role).filter((line) => line.key === key),
		home,
	);
}

function qualify(
	record: Readonly<RoleMessageRecord>,
	item: InboxView | undefined,
	lines: readonly InboxLine[],
	home: (role: string) => string | undefined,
): HelperHomeHandoff | undefined {
	if (
		!item ||
		item.role !== record.to.role ||
		item.route !== "home_only" ||
		item.lifecycle.state !== "open" ||
		item.lifecycle.lease ||
		(item.lifecycle.effect && !(item.lifecycle.effect.kind === "task" && item.lifecycle.effect.status === "accepted"))
	)
		return;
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
}
