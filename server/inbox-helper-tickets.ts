import { randomBytes } from "node:crypto";
import type { InboxClaim, InboxTaskIntent, InboxTaskResult } from "./inbox-runtime.js";

export interface HelperTicketAcceptancePorts {
	/** Canonical HOME journal, including removed/dropped cards; throw on unqualified absence. */
	find(opKey: string): Promise<{ queuedTask: number; payloadSha256: string } | undefined>;
	/** Read current canonical HOME/role/auto-approval/plan; throw if changed or unavailable. */
	requireHomeReady(claim: InboxClaim, intent: InboxTaskIntent): Promise<void>;
	/** Existing native HOME command lane; must not append a user/model transcript message. */
	dispatch(homeSession: string, bearer: string): Promise<boolean>;
}
interface Ticket {
	claim: InboxClaim;
	opRef: string;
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

	mint(claim: InboxClaim, intent: InboxTaskIntent, finish: (result: InboxTaskResult) => void, opRef: string): string {
		this.requireCurrent(claim);
		if (
			!opRef ||
			!intent.homeSession ||
			!intent.effectId ||
			!intent.payloadSha256 ||
			intent.requester.id !== claim.key.replace(/^rm:/, "")
		) {
			throw new Error("E_RPI_TARGET");
		}
		const ticket = randomBytes(24).toString("hex");
		const request = structuredClone(intent);
		this.tickets.set(ticket, { claim: { ...claim }, opRef, request, finish, settled: false });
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

	/** Called inside runtime.coordinate, never as an independent lock or approval authority.
	 * opRef is a NONSECRET stable operation handle; each attempt mints a new bearer.
	 * Architecture helper-ticket-credentials.md (rm-b2c9acd6).
	 */
	async accept(
		claim: InboxClaim,
		intent: InboxTaskIntent,
		opRef: string,
		ports: HelperTicketAcceptancePorts,
	): Promise<InboxTaskResult> {
		const existing = async (): Promise<InboxTaskResult | undefined> => {
			const card = await ports.find(intent.opKey);
			if (!card) return undefined;
			return card.payloadSha256 === intent.payloadSha256
				? { status: "accepted", queuedTask: card.queuedTask, replyOwed: true, semanticReceipt: null }
				: { status: "refused", code: "E_RPI_CONFLICT", queuedTask: card.queuedTask };
		};
		let bearer: string | undefined;
		try {
			const prior = await existing();
			if (prior) return prior;
			this.requireCurrent(claim);
			await ports.requireHomeReady(claim, intent);
			this.requireCurrent(claim);
			// Reconcile again after asynchronous admission. Native HOME also dedups at append.
			const raced = await existing();
			if (raced) return raced;
			let completion: InboxTaskResult | undefined;
			bearer = this.mint(
				claim,
				intent,
				(result) => {
					completion = result;
				},
				opRef,
			);
			await ports.dispatch(intent.homeSession, bearer);
			const persisted = await existing();
			if (persisted) return persisted;
			return completion?.status === "refused" ? completion : { status: "refused", code: "E_RPI_UNKNOWN" };
		} catch (failure) {
			// A failed dispatch/ack is not proof of absence. Reconcile before reporting unknown.
			try {
				const receipt = await existing();
				if (receipt) return receipt;
				const code = (failure as { code?: string })?.code;
				return code === "E_RPI_NEEDS_HOME"
					? { status: "refused", code, need: "plan" }
					: { status: "refused", code: code === "E_RPI_STALE_LEASE" ? code : "E_RPI_UNKNOWN" };
			} catch {
				return { status: "refused", code: "E_RPI_UNKNOWN" };
			}
		} finally {
			if (bearer) this.tickets.delete(bearer); // Never revive even an unconsumed failed attempt.
		}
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
