import type { InboxClaim, InboxQueuePort, InboxRuntimePorts } from "./inbox-runtime.js";
import type { InboxLine, InboxView } from "./shared/inbox-wire.js";

export type InboxMutation<Line extends InboxLine = InboxLine> = Line extends unknown
	? Omit<Line, "v" | "seq" | "at" | "key" | "contentHash">
	: never;

/** Trusted server integration only. All callbacks execute under the canonical per-key lock.
 * Helpers consume this port; they must not create another ledger/store or copy lease checks.
 * append uses the canonical codec, sequence, content hash and fsync writer.
 */
/** One queue resolution for task acceptance and recovery; shared runtimes serve several HOME queues. */
export function inboxQueueForRole(ports: InboxRuntimePorts, role: string): InboxQueuePort | undefined {
	return typeof ports.queue === "function" ? ports.queue(role) : ports.queue;
}

export function compareInboxPriority(
	a: Pick<InboxView, "effectivePriority" | "at" | "key">,
	b: Pick<InboxView, "effectivePriority" | "at" | "key">,
): number {
	return a.effectivePriority.localeCompare(b.effectivePriority) || a.at - b.at || a.key.localeCompare(b.key);
}

export interface InboxCoordination {
	item(): InboxView | undefined;
	current(claim: InboxClaim, ending?: boolean): InboxView;
	lines(allKeys?: boolean): readonly InboxLine[];
	append(fields: InboxMutation): void;
}
