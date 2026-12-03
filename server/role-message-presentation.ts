import { createHash } from "node:crypto";
import type { RoleMessageRecord, RoleStallInfo } from "./role-messages.js";
import { peerNoteText, type PeerBlock } from "./peer-notes.js";
import { stallHint, stallTopic } from "./stall-hints.js";
import { statusHint } from "./turn-status.js";
import { ciAlertHint, ciAlertTitle } from "./ci-alert.js";
import { scriptNoticeHeader, scriptNoticeHint } from "./script-notice.js";
// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** An FYI starts no turn. role-message-ladder: except the requester's notice of an Owner decision (a typed
 *  control, kind fyi under E), which resumes the requesting chat so it can use (or stop on) the decision. */
export function noTurn(r: Pick<RoleMessageRecord, "kind" | "guard" | "script">): boolean {
	// script-notice (Ops #782): a script's fyi is added like a role's FYI.
	if (r.kind === "report") return r.script?.kind === "fyi";
	return r.kind === "fyi" && r.guard?.phase !== "decision";
}

/** An app message that starts a turn of its own: it waits until the chat's running turn has settled (never joins
 *  it, so it never inherits an owner's Telegram attribution). A CI alert; script-notice (Ops #782): a script's
 *  request. */
export function needsOwnTurn(r: Pick<RoleMessageRecord, "ci" | "script">): boolean {
	return !!r.ci || r.script?.kind === "request";
}

export function sha1(text: string): string {
	return createHash("sha1").update(text, "utf8").digest("hex");
}

/** One line, no brackets that would end the header early. */
export function oneLine(s: string, max = 80): string {
	const t = String(s ?? "")
		.replace(/[\r\n\t]+/g, " ")
		.replace(/[[\]]/g, "")
		.trim();
	return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}

/** Which chat: a queued task's chat ("Queue #N"), the role's home chat, or a chat by its title. */
export function chatLabel(o: { taskId?: number; isHome: boolean; title?: string }): string {
	if (o.taskId !== undefined) return `Queue #${o.taskId}`;
	if (o.isHome) return "home chat";
	const t = oneLine(o.title ?? "", 60).replace(/"/g, "'");
	return t ? `chat "${t}"` : "a chat";
}

type HeaderParts = Pick<
	RoleMessageRecord,
	"id" | "from" | "kind" | "replyTo" | "report" | "stall" | "ci" | "script" | "tags"
>;

// stall-wake / dead-end / silence-watch hints: stall-hints.ts.

/** stall-wake: the names in a work-check header (each once, in order). */
export function stallNames(s: RoleStallInfo): string {
	return [...new Set(s.items.map((i) => oneLine(i.name, 40)))].join(", ");
}

export function roleMessageHeader(r: HeaderParts): string {
	// ci-alert (Ops #720): its words are checked fields (ci-alert.ts), no brackets or line breaks.
	if (r.kind === "report" && r.ci) return `[Role message ${r.id} from the CI watch \u00b7 ${ciAlertTitle(r.ci)}]`;
	// script-notice (Ops #782): the sender's id and name are checked (script-notice.ts): no brackets or line breaks.
	if (r.kind === "report" && r.script) return `[Role message ${r.id} from ${scriptNoticeHeader(r.script)}]`;
	if (r.kind === "report" && r.stall)
		return `[Role message ${r.id} from the work check \u00b7 ${stallTopic(r.stall.items)} \u00b7 ${oneLine(stallNames(r.stall), 120).replace(/[\]\n]/g, " ")}]`;
	if (r.kind === "report")
		return `[Role message ${r.id} from the app \u00b7 6 am report \u00b7 ${r.report?.date ?? "?"}]`;
	const what = r.kind === "reply" && r.replyTo ? `reply to ${r.replyTo}` : r.kind;
	const tags = r.tags?.length ? ` [tags: ${r.tags.join(", ")}]` : "";
	return `[Role message ${r.id} from ${r.from.role} (${oneLine(r.from.title)}), sent from its ${r.from.chat} · ${what}]${tags}`;
}

/** quiet-turns: a reply that answers a question asked for the owner starts a turn that is his to read.
 *  Its words stay: quiet-turns.ts FOR_OWNER_HINT finds such a turn by them when no stamp is left. */
export const FOR_OWNER_TURN_HINT =
	"This answers a question you asked for the owner: your answer in this turn goes to him in full.";

/** The hint line under a role message. quiet-turns (task #96, AGENTS.md rule 18): a turn another role began
 *  leaves nothing for the owner to read (owner, 2026-10-10: "the response should be sent to the agent only if
 *  needed or just don't respond at all"); the page folds it into one row. turn-status (Ops #688): such a turn's
 *  only text is one status line, from the states its kind allows (turn-status.ts statusHint). An answer the
 *  role got takes no reply (a second message is a new question or request), so its hint doesn't invite one.
 *  `ownerAnswer`: this reply answers a question that was asked for the owner (RoleMessageService.ownerAnswerOf). */
export function roleMessageHint(r: HeaderParts, opts: { ownerAnswer?: boolean } = {}): string {
	const reply = `message_role with to "${r.from.role}", kind "reply", replyTo "${r.id}"`;
	switch (r.kind) {
		case "report":
			if (r.stall) return stallHint(r.stall.items);
			if (r.ci) return ciAlertHint(r.ci);
			if (r.script) return scriptNoticeHint(r.script.kind);
			return "(The app's 6 am report request: your answer in this chat is the report the owner reads. No message_role, no new work, no tasks started.)";
		case "fyi":
			// No turn of its own: it is read with the chat's next message, which may be the owner's.
			return "(An FYI from another role, added without a turn of its own: no reply needed. Write nothing for the owner about it; if you need something from the sender, send it a new question or request (an FYI takes no reply).)";
		case "reply":
			return opts.ownerAnswer
				? `(The answer to your message ${r.replyTo ?? ""}: no need to answer it. ${FOR_OWNER_TURN_HINT})`
				: `(The answer to your message ${r.replyTo ?? ""}: no need to answer it. If you need more from the sender, send it a new question or request. ${statusHint("reply")})`;
		case "question":
			return `(Answer it once, with ${reply}. ${statusHint("question")})`;
		default:
			return `(A request: do it if it is small and in your area, else queue it as a task; then reply once, with ${reply}: done, queued as #N, not your area (and whose it is), or needs the owner. ${statusHint("request")})`;
	}
}

/** The text that goes into the receiving chat. */
export function roleMessageText(
	r: HeaderParts & { text: string; peer?: PeerBlock },
	opts: { ownerAnswer?: boolean } = {},
): string {
	if (r.peer) return peerNoteText({ id: r.id, text: r.text, peer: r.peer }, r.peer.fromSpecialist ?? r.from.title);
	return `${roleMessageHeader(r)}\n\n${r.text}\n\n${roleMessageHint(r, opts)}`;
}
