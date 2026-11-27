import { randomBytes } from "node:crypto";
import type { InboxClaim, InboxTaskIntent, InboxTaskResult } from "./inbox-runtime.js";

interface Ticket {
	claim: InboxClaim;
	request: InboxTaskIntent;
	settled: boolean;
	finish(result: InboxTaskResult): void;
}
/** Transient capabilities only, never a task store or journal. Lease lifetime is the expiry.
 * Only trusted host code may mint; never register mint as a model-facing tool.
 * The surrounding canonical coordinate operation holds the key until finish returns.
 */
export class InboxHelperTickets {
	private readonly tickets = new Map<string, Ticket>();
	constructor(private readonly requireCurrent: (claim: InboxClaim) => void) {}

	mint(claim: InboxClaim, intent: InboxTaskIntent, finish: (result: InboxTaskResult) => void): string {
		this.requireCurrent(claim);
		if (
			!intent.homeSession ||
			!intent.effectId ||
			!intent.payloadSha256 ||
			intent.requester.id !== claim.key.replace(/^rm:/, "")
		) {
			throw new Error("E_RPI_TARGET");
		}
		const ticket = randomBytes(24).toString("hex");
		const request = structuredClone(intent);
		this.tickets.set(ticket, { claim: { ...claim }, request, finish, settled: false });
		return ticket;
	}

	consumeHelperAdd(
		homeSession: string,
		token: string,
	):
		| {
				request: InboxTaskIntent;
				finish(result: InboxTaskResult): void;
		  }
		| undefined {
		const ticket = this.tickets.get(token);
		if (!ticket || ticket.request.homeSession !== homeSession) return undefined;
		try {
			this.requireCurrent(ticket.claim);
		} catch {
			this.tickets.delete(token);
			return undefined;
		}
		this.tickets.delete(token); // Consumed before exposing arguments, even if HOME subsequently fails.
		return {
			request: structuredClone(ticket.request),
			finish: (result) => {
				if (ticket.settled) return;
				ticket.settled = true;
				// Acceptance is already durable; don't fence it away after the journal commit.
				ticket.finish(result);
			},
		};
	}

	revoke(claim: InboxClaim): void {
		for (const [token, ticket] of this.tickets) {
			if (
				ticket.claim.key === claim.key &&
				ticket.claim.leaseId === claim.leaseId &&
				ticket.claim.epoch === claim.epoch
			) {
				this.tickets.delete(token);
			}
		}
	}
}
