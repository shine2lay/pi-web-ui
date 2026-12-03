import type { RoleMessageRecord } from "./role-messages.js";

/** Native first-input acceptance only. Neither allocation nor a claim constitutes delivery. */
export interface HelperTransportEvidence {
	leaseId: string;
	epoch: number;
	file: string;
	promptHash: string;
}
export type HelperDeliveryDisposition =
	{ kind: "home" } | { kind: "defer" } | ({ kind: "helper-accepted"; msgId: string } & HelperTransportEvidence);

export function isHelperTransportEvidence(value: unknown): value is HelperTransportEvidence {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const fields = value as Partial<HelperTransportEvidence>;
	return (
		typeof fields.leaseId === "string" &&
		fields.leaseId.length > 0 &&
		typeof fields.epoch === "number" &&
		Number.isSafeInteger(fields.epoch) &&
		fields.epoch > 0 &&
		typeof fields.file === "string" &&
		fields.file.startsWith("/") &&
		typeof fields.promptHash === "string" &&
		/^[a-f0-9]{40}$/.test(fields.promptHash)
	);
}

/** The transport receipt annotates the original row, never creates a child or a semantic receipt. */
export function recordHelperDelivery(
	row: RoleMessageRecord,
	receipt: Extract<HelperDeliveryDisposition, { kind: "helper-accepted" }>,
	at: number,
): boolean {
	if (row.state !== "waiting" || receipt.msgId !== row.id || !isHelperTransportEvidence(receipt)) return false;
	const { leaseId, epoch, file, promptHash } = receipt;
	row.helperTransport = { leaseId, epoch, file, promptHash };
	row.target = receipt.file;
	row.targetChat = "inbox helper";
	row.hash = receipt.promptHash;
	row.deliveredAt = at;
	row.state = row.replyId ? "replied" : "delivered";
	row.sends++;
	delete row.scanFrom;
	delete row.nextTryAt;
	delete row.error;
	return true;
}
