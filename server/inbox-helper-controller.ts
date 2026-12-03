import type { InboxHelperAdmission, InboxHelperHost } from "./inbox-helper-host.js";
import type { HelperDeliveryDisposition } from "./inbox-helper-delivery.js";
import type { RoleMessageRecord } from "./role-messages.js";
import { samePath } from "./identities.js";

type Receipt = Extract<HelperDeliveryDisposition, { kind: "helper-accepted" }>;

/** Uninstalled priority-mode composition. Receipts live only for the native operation
 * producing them; the canonical source row and lease ledger remain authoritative. */
export class InboxHelperController {
	private readonly selecting = new Map<string, { receipt?: Receipt }>();
	private readonly delivery = new Map<string, { result?: HelperDeliveryDisposition }>();
	constructor(
		private readonly host: InboxHelperHost,
		private readonly admission: (role: string, home: string) => InboxHelperAdmission | undefined,
	) {}

	accepted(receipt: Receipt): void {
		const attempt = this.selecting.get(receipt.msgId);
		if (attempt && !attempt.receipt) attempt.receipt = receipt;
	}

	/** RoleMessages serially scans waiting rows. A helper waiting on SDK preflight
	 * must not stall that scan, including unrelated HOME-only messages. The next
	 * native tick collects the result; no timer or model retry is scheduled here. */
	forDelivery = async (row: Readonly<RoleMessageRecord>, home: string): Promise<HelperDeliveryDisposition> => {
		const active = this.delivery.get(row.id);
		if (active) {
			if (!active.result) return { kind: "defer" };
			this.delivery.delete(row.id);
			return active.result;
		}
		const pending: { result?: HelperDeliveryDisposition } = {};
		this.delivery.set(row.id, pending);
		void this.select(row, home).then(
			(result) => {
				pending.result = result;
			},
			() => {
				pending.result = { kind: "defer" };
			},
		);
		return { kind: "defer" };
	};

	async select(row: Readonly<RoleMessageRecord>, home: string): Promise<HelperDeliveryDisposition> {
		if (this.selecting.has(row.id)) return { kind: "defer" };
		const admission = this.admission(row.to.role, home);
		if (!admission || !samePath(admission.homeChat, home)) return { kind: "home" };
		const read = this.host.ports.runtime.read(admission.role);
		if (read.status !== "ok") return { kind: "defer" };
		const item = read.items.find((candidate) => candidate.source.ref === row.id);
		if (!item || item.route !== "helper_eligible" || row.peer) return { kind: "home" };
		if (item.lifecycle.state !== "open" || item.lifecycle.lease || item.lifecycle.effect) return { kind: "defer" };
		const attempt: { receipt?: Receipt } = {};
		this.selecting.set(row.id, attempt);
		try {
			const [launch] = await this.host.admit(admission, row.id);
			const receipt = attempt.receipt;
			if (!launch) {
				if (receipt) return { kind: "defer" };
				const next = this.host.ports.runtime.read(admission.role);
				const original = next.status === "ok" ? next.items.find((candidate) => candidate.key === item.key) : undefined;
				return original?.lifecycle.state === "open" && !original.lifecycle.effect
					? { kind: "home" }
					: { kind: "defer" };
			}
			if (
				!receipt ||
				receipt.msgId !== launch.msgId ||
				receipt.leaseId !== launch.leaseId ||
				receipt.epoch !== launch.epoch ||
				!samePath(receipt.file, launch.sessionFile)
			)
				return { kind: "defer" };
			return receipt;
		} catch {
			return { kind: "defer" };
		} finally {
			this.selecting.delete(row.id);
		}
	}
}
