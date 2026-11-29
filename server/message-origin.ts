/**
 * message-origin (Ops; Shine 2026-11-28, Ops home: "all the queue messages that does not come from should not
 * show "You" or look like my message `[Scheduled task OV follow-up`"): the one list of the heads the app and
 * its scripts start a chat message with, so a reader can tell a message nobody typed from the owner's own.
 *
 * Read by quiet-turns.ts (which turns another agent began), queue-report-fold.ts and role-message-text.ts
 * (which messages fold or parse) and message-role-label.ts (the header says where it came from instead of
 * "You"). Only a text that STARTS with a head counts: the owner mentioning "[Queue]" later stays his.
 * No Node imports: the page bundles it.
 */

/** Exactly which head the text starts with. */
export type MessageSource =
	| "scheduled"
	| "queue"
	| "role-message"
	| "role-unanswered"
	| "inbox-alarm"
	| "board-order"
	| "board-note"
	| "system"
	| "stall-check"
	| "restart";

/** The group a header names ("Scheduled task", "Queue", "Role message", …). */
export type MessageOrigin = "scheduled" | "queue" | "role" | "board" | "system" | "stall" | "restart";

/** How every queue report card starts (pi-queue). */
export const QUEUE_CARD_HEAD = "[Queue] ";
/** How a role message's header starts (role-messages.ts roleMessageHeader). */
export const ROLE_MESSAGE_HEAD = "[Role message ";
/** What a stall-check poke starts with (#87's stall_poke sends it as a role message). */
export const STALL_CHECK_PREFIX = "[Stall check] ";
/** How a carry-on message after a restart starts (running-chats.ts carryOnText). */
export const CARRY_ON_PREFIX = "pi-web-ui restarted at";

/** Head -> source, in the order they are tried (no head is a prefix of another). */
const HEADS: ReadonlyArray<readonly [string, MessageSource]> = [
	// scheduler-tasks.ts / agent-service.ts chatFromScheduler: "[Scheduled task <name>] <prompt>"; older builds
	// wrote "[定时任务".
	["[Scheduled task", "scheduled"],
	["[定时任务", "scheduled"],
	[QUEUE_CARD_HEAD, "queue"],
	[ROLE_MESSAGE_HEAD, "role-message"],
	// inbox-home-host.ts: a role message retried after an unanswered attempt, and its alarm note.
	["[Unanswered from attempt ", "role-unanswered"],
	["An unanswered role message needs attention", "inbox-alarm"],
	["[Board order bp-", "board-order"],
	["[Board] ", "board-note"],
	// agent-service.ts: the app's own reminders ("(System: …", "(System reminder: …", "（系统…").
	["(System", "system"],
	["（系统", "system"],
	[STALL_CHECK_PREFIX, "stall-check"],
	[CARRY_ON_PREFIX, "restart"],
];

const ORIGIN: Record<MessageSource, MessageOrigin> = {
	scheduled: "scheduled",
	queue: "queue",
	"role-message": "role",
	"role-unanswered": "role",
	"inbox-alarm": "role",
	"board-order": "board",
	"board-note": "board",
	system: "system",
	"stall-check": "stall",
	restart: "restart",
};

/** Which app or script head `text` starts with; null: none (typed by a person, or not known to the app). */
export function messageSourceOf(text: string): MessageSource | null {
	for (const [head, source] of HEADS) if (text.startsWith(head)) return source;
	return null;
}

/** Where a message nobody typed came from; null: no known head. */
export function messageOriginOf(text: string): MessageOrigin | null {
	const source = messageSourceOf(text);
	return source ? ORIGIN[source] : null;
}
