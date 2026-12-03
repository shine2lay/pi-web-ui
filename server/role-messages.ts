// ---------------------------------------------------------------------------
// role-messages.ts — role chats message each other (the message_role tool): store and delivery
// ---------------------------------------------------------------------------
// A role chat (one with a pi-identity identity) sends a question, a request, an FYI or a reply to
// another role. The server stamps who sent it (the sending chat's role, and which chat: its home chat,
// "Queue #N" or a chat by title) — never the model's own words — and keeps every message in a durable
// store, <dataDir>/role-messages.json.
//
// Delivery goes to the receiving role's home chat (identity.json homeChat: a session file, stable
// across reloads, unlike conversation ids). A reply goes back to the exact chat that asked (it may be a
// queued task's chat); when that chat is gone or its task is finished, to the asking role's home chat.
//
// Its text starts with the server-built header
// "[Role message rm-… from <role> (<title>), sent from its <chat> · <kind>]", then the text, then one
// hint line. A question, a request, a reply or a report arrives as a user message and starts a turn:
// it goes in through the same path as a typed message (so the chat's add-ons run: its role section,
// memory, persona), marked as coming from an extension (pi-queue doesn't take it for the owner's
// answer), queued behind any running turn (follow-up, never steer). An FYI starts no turn (owner,
// 2026-10-04: it costs no model call): it is added to the chat's history as a shown custom message
// (customType "role-message", host.note) and the model reads it with the chat's next turn, whatever
// starts it. Either way only once the chat isn't working; a closed chat is opened in the background
// for it. The page shows such a message as a labelled card when the store confirms it (same id, same
// chat, same text): a body that claims another sender changes nothing.
//
// Exactly once: before the first send the target chat's transcript size is noted; the message counts
// as delivered once its header line is in the transcript after that point (in a user message, or for
// an FYI in a role-message custom entry). A send that got in but never landed (the run was stopped
// while it waited) is sent again after the chat has been idle a while; a restart forgets nothing (the
// store is on disk, the transcript is the proof).
//
// Caps: selected rolling-hour/free-chain policy (ops/temper hourly-exempt); chain counts a message sent while handling a
// role message is one deeper than it). The owner can pause delivery (Settings → Identities): messages
// are held, not dropped.
//
// role-reports: the app's 6 am report job (agent-tools' role-reports, through the control socket with
// the app token) asks a department role for its report on a day: kind "report", from "the app", one per
// role and day ever (asking again returns the first). It is delivered like any role message (after a
// running turn, waking a closed chat, exactly once). Once the chat has answered, the service checks
// the answer for the four headings and keeps only the result (yes/no, which are missing, how long),
// never the answer's text. message_role can't send one or reply to one.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
	eachLine,
	eachLineWith,
	firstTextOf,
	userTextOf,
	assistantTextOf,
	transcriptHasRoleMessage,
} from "./role-message-transcript.js";
export { eachLineWith, firstTextOf, transcriptHasRoleMessage } from "./role-message-transcript.js";
import { peerNoteText, type PeerBlock } from "./peer-notes.js";
import { peerDeliveryGate, settlePeerReceipt, type PeerDeliveryHost } from "./peer-note-delivery.js";

import { stallHint, stallReplyRefusal, stallTopic } from "./stall-hints.js";
import { checkInitiative } from "./decision-records.js";
import { samePath, type IdentityDef } from "./identities.js";
import * as tagRules from "./role-message-tags.js";
import type {
	UiRoleMessage,
	UiRoleMessageKind,
	UiRoleMessageRow,
	UiRoleMessageState,
	UiStallRule,
	UiWorkHandoff,
} from "./protocol.js";
import { ownTaskOf } from "./own-task.js";
import { ownerChannelOf, type OwnerChannel, type RoleOwnerAnswer, OWNER_IDS_MAX } from "./role-replies.js";
import { CARRY_ON_PREFIX } from "./running-chats.js";
import { guardPolicyIsValid, ROLE_MESSAGE_POLICY } from "./role-message-limits.js";
import { roleMessagesHourlyRefusal } from "./role-message-hourly-limit.js";
import type { GuardPolicy } from "./role-message-guard-contract-v2.js";
import { readQueueEntries } from "./queue-entries-tail.js";
import { statusHint } from "./turn-status.js";
import { parseRoleMessagesSource, pruneRoleMessages, roleMessageDroppedFacts } from "./role-messages-source.js";
import {
	recordHelperDelivery,
	type HelperDeliveryDisposition,
	type HelperTransportEvidence,
} from "./inbox-helper-delivery.js";
import type { HelperHomeHandoff, HomeHandoffIntent } from "./inbox-helper-handoff.js";
import { fileRoleMessagePersistence, type RoleMessagePersistence } from "./role-message-persistence.js";
export type { RoleMessagePersistence } from "./role-message-persistence.js";
import { roleMessageEvidenceText, roleMessageIdOf } from "./role-message-evidence.js";
export { roleMessageIdOf } from "./role-message-evidence.js";
import { ROLE_MESSAGES_KEEP, ROLE_REPORT_MAX_AGE_DAYS } from "./role-messages-source.js";
export { readRoleMessagesSource, ROLE_MESSAGES_KEEP, ROLE_REPORT_MAX_AGE_DAYS } from "./role-messages-source.js";
import { noRouteError, specialistRowOf, specialistStamp } from "./specialist-messages.js";
import type { SpecialistFrom, SpecialistSender } from "./specialist-messages.js";
import { checkCiAlert, ciAlertHint, ciAlertKey, ciAlertText, ciAlertTitle, type CiAlert } from "./ci-alert.js";
import {
	checkScriptNotice,
	scriptNoticeHeader,
	scriptNoticeHint,
	scriptNoticeKey,
	type ScriptNoticeKind,
} from "./script-notice.js";
import {
	taskQueueAll,
	taskQueueBackOwed,
	taskQueueFromEntries,
	taskQueueHeld,
	type TaskQueueEntryLike,
} from "./task-queue.js";

/** The kinds message_role sends (role-reports' "report" is the app's alone). */
export const ROLE_MESSAGE_KINDS: readonly UiRoleMessageKind[] = ["question", "request", "fyi", "reply"];
/** Messages a sending role may send in an hour, unless the Owner exempted it below. */
export const ROLE_MESSAGES_PER_HOUR = ROLE_MESSAGE_POLICY.ordinary.acceptedPerOrigin;
export { ROLE_MESSAGES_HOURLY_EXEMPT_ROLES, roleMessagesHourlyExempt } from "./role-message-limits.js";
/** The deepest a chain of messages may go (a message sent while handling one is one deeper). */
export const ROLE_MESSAGE_CHAIN_MAX = ROLE_MESSAGE_POLICY.depth.unapprovedThrough;
/** The longest text a message may carry. */
export const ROLE_MESSAGE_TEXT_MAX = 4000;
/** Rows Settings → Identities shows. */
export const ROLE_MESSAGES_LIST = 100;
/** board (task #76): the same text to this many roles within SAME_TEXT_WINDOW_MS -> message_role's result
 *  points to the board. */
export const SAME_TEXT_ROLES = 3;
export const SAME_TEXT_WINDOW_MS = 10 * 60_000;

/** board: a message's text as compared for "the same text" (spacing and case aside). */
export function sameTextKey(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

const HOUR_MS = 60 * 60 * 1000;
/** How often waiting messages are looked at. */
const TICK_MS = 3000;
/** A send that got in but hasn't landed counts as lost once its chat has been idle this long. */
const SETTLE_MS = 30_000;
/** Sends that got in but never landed, before the message counts as failed. */
const MAX_SENDS = 5;
/** A message not delivered within a day fails (#379: the ladder settles a hand-off it never saw by this too). */
export const ROLE_MESSAGE_GIVE_UP_MS = 24 * HOUR_MS;
const FILE_VERSION = 1;

/** role-reports: the four headings a 6 am report has, in this order, each on a line of its own (owner,
 *  2026-10-05: the direction and what is being done, in simple English, not the details). */
export const ROLE_REPORT_HEADINGS = ["## Goal", "## Yesterday", "## Learnings", "## Next"] as const;
/** role-reports: the headings reports were asked for before 2026-10-06. The Roles page still reads them
 *  (a report stays shown for days); the receipt check asks for today's headings only. */
export const ROLE_REPORT_HEADINGS_BEFORE = [
	"## Goal or hypothesis",
	"## Done yesterday",
	"## Learned",
	"## Next",
] as const;
/** role-reports: who a report request is from (not a role: the app). */
export const ROLE_REPORT_SENDER = { role: "app", title: "the app", chat: "6 am report job", file: "" } as const;
/** stall-wake (Ops #284): who wakes a lead about stalled work (not a role: the app's work check). */
export const ROLE_STALL_SENDER = { role: "app", title: "the work check", chat: "Work check", file: "" } as const;
/** ci-alert (Ops #720): who tells a role's home chat about a CI run (not a role: a script on this machine, through
 *  the control socket's ci_alert with the app token). */
export const ROLE_CI_SENDER = { role: "app", title: "the CI watch", chat: "CI watch", file: "" } as const;
/** role-reports: an answer without the four headings counts as final once the chat has been idle this long. */
const REPORT_SETTLE_MS = 2 * 60_000;
/** role-reports: no answer this long after delivery: recorded as none. */
const REPORT_GIVE_UP_MS = 6 * HOUR_MS;

/** The customType of an FYI added to a chat without a turn (host.note). */
export const ROLE_MESSAGE_CUSTOM_TYPE = "role-message";

/** queue-paused: the customType of a message that reached a queued task's chat while the owner had the task
 *  paused (a scheduled wake-up, a plugin's message): added without a turn, read once the pause is lifted. */
export const QUEUE_PAUSED_CUSTOM_TYPE = "queue-paused";

/** queue-paused: how such a message reads in the chat (and to its model, with its next turn). Ops #393: also
 *  after the owner's resume, until its "Back to task" note. */
export function pausedNoteText(text: string): string {
	return `${text.trim()}\n\n(This came while this task was paused or waiting to go back to work, so it started no turn.)`;
}

export type RoleMessageKind = UiRoleMessageKind;
export type RoleMessageState = UiRoleMessageState;

export interface RoleMessageRecord {
	id: string;
	peer?: PeerBlock;
	peerReceipt?: "pending" | "delivered" | "store";
	peerTextHash?: string;
	/** When it was sent. */
	at: number;
	/** Stamped by the server: the sending chat's role, the role's title, which chat ("home chat",
	 *  "Queue #N", or chat "<title>") and its transcript. */
	from: { role: string; title: string; chat: string; file: string } & SpecialistFrom;
	to: { role: string; title: string };
	kind: RoleMessageKind;
	/** kind reply: the message it answers. */
	replyTo?: string;
	/** 1 = sent on the sender's own; n + 1 = sent while handling a message of depth n. */
	chain: number;
	/** The text as the sender wrote it. */
	text: string;
	state: RoleMessageState;
	/** The chat it goes to (fixed before the first send; routed again only if that transcript is gone). */
	target?: string;
	/** That chat, in words ("home chat", "Queue #N", chat "<title>"). */
	targetChat?: string;
	/** Original helper transport receipt stays intact across a later HOME handoff. */
	helperTransport?: HelperTransportEvidence;
	/** Durable reservation, retained when native acceptance is unknown. */
	homeHandoff?: HomeHandoffIntent;
	/** The target transcript's size before the first send: the header is looked for after it. */
	scanFrom?: number;
	/** sha1 of the delivered text (the page's card is shown only for exactly this text). */
	hash?: string;
	/** Sends that got in. */
	sends: number;
	/** Sends that failed (the chat couldn't be opened, the server was restarting, …). */
	attempts: number;
	nextTryAt?: number;
	deliveredAt?: number;
	/** The reply that answered it. */
	replyId?: string;
	error?: string;
	/** role-reports: kind report: the day it is about, what the job found, and the answer's check. */
	report?: RoleReportInfo;
	/** stall-wake (Ops #284): kind report sent by the work check (stall-wake.ts) about stalled work: outside the role
	 *  message caps and guards like the 6 am report, a chain of its own, with the check's own caps. */
	stall?: RoleStallInfo;
	/** ci-alert (Ops #720): kind report sent by the CI watch about a CI run (ci-alert.ts): outside the role message
	 *  caps and guards like a stall message, a chain of its own; one record per key (the dedupe). */
	ci?: RoleCiInfo;
	/** script-notice (Ops #782): kind report sent by a script on this machine (control socket script_notice, app
	 *  token), from { role "app", title: its name, chat: its id }: outside the role message caps and guards like a CI
	 *  alert, a chain of its own. An fyi starts no turn (noTurn); a request starts its own (needsOwnTurn). */
	script?: RoleScriptInfo;
	/** telegram-coo: a question or request a role's home chat sent while its turn was the owner's (his
	 *  Telegram message started it, or a reply to an earlier one of these did): the turn its reply starts
	 *  goes to his Telegram (role-replies.ts forOwner). */
	forOwner?: boolean;
	/** forOwner: the host.roles.send ids of the owner's messages behind it (the plugin threads under them). */
	ownerIds?: string[];
	/** Server-derived owner transport, independent of forOwner visibility. */
	ownerChannel?: OwnerChannel | null;
	/** decision-records: the initiative it is part of (a short id; a reply without one takes its original's). */
	initiative?: string;
	/** Optional normalized tag slugs (1-16 items, ^[a-z0-9][a-z0-9-]{0,59}$). */
	tags?: string[];
	/** role-message-ladder (#122): the chain's root id ("root-…"), or "legacy-<id>" for a chain that began before
	 *  the ladder (anchored on that record; never reset to hop 1). Absent on records from before the ladder. */
	root?: string;
	/** role-message-ladder: the role message the sender was handling when it sent this one (absent = fresh root). */
	parent?: string;
	/** role-message-ladder: a typed approval control (not business words): the request it belongs to. Handling it
	 *  keeps the business chain's hop (no +1). */
	guard?: RoleMessageGuardTag;
	requester?: string; // owner-requester (Ops #973): the owner the sending turn or task was for; absent = Shine
}

/** role-message-ladder: what a control record is for. */
export interface RoleMessageGuardTag {
	requestId: string;
	generation: string;
	phase: "initial" | "decision";
}

/** role-message-ladder: a chat's position in a role-message chain, from its last user message. */
export type RoleMessageCausality =
	| { kind: "none" }
	| { kind: "unknown"; reason: "missing" | "contradictory" }
	| { kind: "record"; record: RoleMessageChainFact; exactTarget: boolean };

/** role-message-ladder: what the chain needs of a record (all of it while the store keeps the record, then from the
 *  chain memory, role-messages-chains.jsonl, for ROLE_MESSAGE_CHAIN_MEMORY_MS). */
export type RoleMessageChainFact = Pick<
	RoleMessageRecord,
	"id" | "chain" | "hash" | "target" | "root" | "parent" | "guard" | "tags"
>;
/** A dropped record's chain facts, when it was dropped, and (#379) how it ended; facts kept before #379 have no state. */
type RoleMessageDroppedFact = RoleMessageChainFact & { at: number; state?: RoleMessageRecord["state"] };
/** role-message-ladder (Ops rm-efd6df89): how long a pruned record's chain facts are kept. */
export const ROLE_MESSAGE_CHAIN_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;

/** role-reports: what the app's job found that day (counts only). */
export interface RoleReportActivity {
	messages: number;
	chats: number;
	queue: number;
	log: number;
}

/** role-reports: the check of the chat's answer (no text kept). */
export interface RoleReportReply {
	/** When it was checked (final). */
	at: number;
	/** The chat answered with some text after the request. */
	answered: boolean;
	/** All four headings, each on its own line, in order. */
	headings: boolean;
	/** The headings it lacks (or has out of order). */
	missing: string[];
	/** The answer's length in characters. */
	chars: number;
}

export interface RoleReportInfo {
	/** YYYY-MM-DD: the day (the server's local time: Pacific on the box). */
	date: string;
	activity?: RoleReportActivity;
	reply?: RoleReportReply;
}

/** role-reports: a report request's receipt (the control socket's role_reports; no text). */
export interface RoleReportReceipt {
	id: string;
	role: string;
	date: string;
	at: number;
	state: RoleMessageState;
	targetChat?: string;
	deliveredAt?: number;
	reply?: RoleReportReply;
	error?: string;
}

export type RoleReportResult =
	{ ok: true; record: RoleMessageRecord; existing: boolean; paused: boolean } | { ok: false; error: string };

/** What sending one of the app's own messages (stall, CI alert, script notice) to a role gave. */
export type RoleAppResult = { ok: true; record: RoleMessageRecord } | { ok: false; error: string };

/** stall-wake (Ops #284): the stalled items a work-check message is about, each with its step in the chain. */
export interface RoleStallInfo {
	items: {
		kind: "project" | "initiative" | "task";
		id: string;
		name: string;
		rule: UiStallRule;
		since: number;
		step: number;
		/** The owner's step: sent to COO to put to the owner. */
		owner?: true;
	}[];
}

/** ci-alert (Ops #720): the checked fields a CI alert's header and hint are made from, and its dedupe key. */
export type RoleCiInfo = { key: string } & Pick<
	CiAlert,
	"kind" | "repo" | "workflow" | "runId" | "sha" | "slot" | "conclusion" | "cancelReason" | "limitMinutes" | "event"
>;

/** ci-alert: the record, new or (duplicate) the key's first. */
export type CiAlertResult = { ok: true; record: RoleMessageRecord; duplicate: boolean } | { ok: false; error: string };

/** script-notice (Ops #782): a script's notice: its kind, who sent it (id and name) and its optional dedupe key
 *  (with the sender and the role: script-notice.ts scriptNoticeKey). */
export interface RoleScriptInfo {
	kind: ScriptNoticeKind;
	sender: string;
	title: string;
	key?: string;
}

/** script-notice: the record, new or (duplicate) the key's first. */
export type ScriptNoticeResult = CiAlertResult;

interface StoreFile {
	v: number;
	paused: boolean;
	/** When the owner last resumed delivery: held messages get a fresh day from then. */
	resumedAt?: number;
	messages: RoleMessageRecord[];
}

/** Only timer creation leaves the guard lease; synchronous admission callbacks stay re-entrant. */
type RoleMessageSchedule = (schedule: () => void) => void;
const inSchedulingContext: RoleMessageSchedule = (schedule) => schedule();

/** What the server does for the delivery (AgentService). */
export interface RoleMessageHost extends tagRules.TagGovernanceHost, Partial<PeerDeliveryHost> {
	/** Optional native helper selection; the caller must provide qualified preflight evidence. */
	helperDelivery?(record: Readonly<RoleMessageRecord>, home: string): Promise<HelperDeliveryDisposition>;
	helperHandoff?: {
		select(record: Readonly<RoleMessageRecord>): Promise<HelperHomeHandoff | undefined>;
		current(record: Readonly<RoleMessageRecord>, handoff: HelperHomeHandoff): boolean;
		dispatch(
			file: string,
			text: { compose(): string | undefined; current(): boolean },
		): Promise<{ ok: boolean; busy?: boolean }>;
	};
	/** Canonical inbox projection: open/claimed sources and pending effect original/reply IDs. */
	retentionPins?(): ReadonlySet<string>;
	/** Reorder existing waiting rows only; recipient/route policy belongs to the inbox service. */
	orderWaiting?(records: readonly RoleMessageRecord[]): Promise<readonly RoleMessageRecord[]>;
	/** The roles now (pi-identity's identity list). */
	roles(): IdentityDef[];
	/** Whether the chat with this transcript is working (a turn runs, a message is on its way). */
	chatState(file: string): "working" | "idle" | "closed";
	/** Send the text into the chat as a queued user message (opening it if it is closed). busy = it
	 *  started working meanwhile: try later, not a failed attempt. */
	deliver(file: string, text: string): Promise<{ ok: true } | { ok: false; busy?: boolean; error: string }>;
	/** An FYI: add the text to the chat's history as a shown custom message (customType
	 *  ROLE_MESSAGE_CUSTOM_TYPE) without starting a turn (opening the chat if it is closed). busy as for
	 *  deliver. */
	note(file: string, text: string): Promise<{ ok: true } | { ok: false; busy?: boolean; error: string }>;
	/** The store changed (the page's list). */
	changed?(): void;
	/** decision-records: a role message was just sent (report requests aren't). */
	sent?(record: RoleMessageRecord): void;
	/** decision-records (Ops #711, audit R6a): a sent role message's delivery settled at `at`: it arrived (state
	 *  delivered or replied, deliveredAt) or failed for good (state failed, error). Report requests aren't, as for
	 *  `sent`. Once per message: both are final. */
	deliverySettled?(record: RoleMessageRecord, at: number): void;
	/** decision-records: the initiative a message carries even when role-messages.json no longer has it. */
	initiativeOf?(id: string): string | undefined;
	log?(line: string): void;
}

/** The sending chat, as the server knows it. */
export interface RoleMessageSender extends SpecialistSender {
	role: string;
	title: string;
	/** Its transcript. */
	file: string;
	/** "home chat", "Queue #N" or chat "<title>". */
	chat: string;
	/** The depth of the role message this chat is handling now (0 = none). */
	handling: number;
	/** telegram-coo: the chat is a role's home chat and its running turn is the owner's (role-replies.ts
	 *  ownerTurnOf): a question or request it sends is marked forOwner, with these send ids. */
	forOwner?: { ownerIds: string[]; ownerChannel?: OwnerChannel };
	/** role-message-ladder: the server's own binding of the sending chat (never the model's). */
	guard?: RoleMessageSenderBinding;
	requester?: string; // owner-requester (Ops #973): the sending chat's owner (owner-requester.ts chatPersonOf)
}

/** role-message-ladder: the sending chat as the server binds it. */
export interface RoleMessageSenderBinding {
	/** The runtime conversation id (the tool's invocation binding). */
	bindingId: string;
	/** It is the role's current home chat. */
	isHome: boolean;
	/** Its queued task, when it is a task's own chat. */
	task?: { queueId: string; taskId: number };
	/** Its last user message (the role message it is handling, if any). */
	lastUserText: string;
}

/** role-message-ladder: a checked message, before the chain/hourly rules and before it is stored. */
export interface RoleMessageDraft {
	kind: RoleMessageKind;
	text: string;
	to: { role: string; title: string };
	replyTo: string | null;
	forOwner?: { ownerIds: string[]; ownerChannel?: OwnerChannel };
	initiative: string;
	tags?: string[];
}

export interface RoleMessageSendInput extends tagRules.RoleMessageTagInput {
	to?: unknown;
	kind?: unknown;
	text?: unknown;
	replyTo?: unknown;
	/** decision-records: optional initiative id (lowercase letters, digits, dashes; at most 60). */
	initiative?: unknown;
}

export type RoleMessageSendResult =
	{ ok: true; record: RoleMessageRecord; paused: boolean; targetChat: string } | { ok: false; error: string };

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
function oneLine(s: string, max = 80): string {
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

// ---------------------------------------------------------------------------
// role-reports: the 6 am report request
// ---------------------------------------------------------------------------

/** YYYY-MM-DD of a moment, in the server's local time. */
export function localDay(ms: number): string {
	const d = new Date(ms);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Why a report can't be asked for this day now (undefined = it can): it must be a real date, over,
 *  and at most ROLE_REPORT_MAX_AGE_DAYS back (the server's local time). */
export function reportDateProblem(date: string, now: number): string | undefined {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
	if (!m) return `date must be YYYY-MM-DD (got "${oneLine(date, 20)}")`;
	const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
	const at = new Date(y, mo - 1, d);
	if (at.getFullYear() !== y || at.getMonth() !== mo - 1 || at.getDate() !== d) return `${date} is not a date`;
	const today = localDay(now);
	if (date >= today) return `${date} isn't over yet (today is ${today})`;
	const t = new Date(now);
	const oldest = localDay(new Date(t.getFullYear(), t.getMonth(), t.getDate() - ROLE_REPORT_MAX_AGE_DAYS).getTime());
	if (date < oldest) return `${date} is more than ${ROLE_REPORT_MAX_AGE_DAYS} days ago`;
	return undefined;
}

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Counts the job sent, cleaned (small whole numbers); undefined when there are none. */
export function cleanActivity(v: unknown): RoleReportActivity | undefined {
	if (!v || typeof v !== "object") return undefined;
	const o = v as Record<string, unknown>;
	const n = (x: unknown) => (typeof x === "number" && Number.isInteger(x) && x >= 0 && x <= 1_000_000 ? x : 0);
	return { messages: n(o.messages), chats: n(o.chats), queue: n(o.queue), log: n(o.log) };
}

/** The request's text (the server's words, no one else's): the day, what to read, how to write it (the
 *  owner reads it for the direction, at a glance: plain words, no detail), the four headings. */
export function roleReportText(role: string, date: string, activity?: RoleReportActivity): string {
	const [y, mo, d] = date.split("-").map(Number);
	const day = WEEKDAYS[new Date(Date.UTC(y, mo - 1, d)).getUTCDay()] ?? "";
	const found = activity
		? ` The app saw activity of yours that day: ${activity.messages} messages in ${activity.chats} of your chats, ${activity.queue} queue events, ${activity.log} daily-log entries.`
		: "";
	return [
		`Your 6 am report for ${day} ${date} (00:00 to 24:00 Pacific time).${found}`,
		"",
		`1. Read your entries in that day's daily log, ~/.pi/agent/memory/daily/${date}.md: they carry your #${role} tag or one of your chats' ids (for example grep -n "#${role}" on that file).`,
		`2. See what your queue did that day: queue_control with action "list" (tasks done, stuck, waiting or started).`,
		"3. Then answer here, in this chat. The owner reads it to see the direction you're going and what you're doing, not how: write simple, plain English at a high level, as you'd tell a busy person in a minute. No bullet points, and no ids, file names, commands or numbers unless one really matters. Write 1 to 3 short sentences under each of these four headings, in this order, about 80 to 250 words in all: Goal (the direction you're going, and why), Yesterday (what you got done, the big picture), Learnings (what you learned and how you're applying it), Next (what you'll do next).",
		"",
		...ROLE_REPORT_HEADINGS,
	].join("\n");
}

/** Whether an answer has the four headings (each a line of its own, in order) and which it lacks. */
export function reportHeadings(text: string): { headings: boolean; missing: string[] } {
	const lines = text.split(/\r?\n/).map((l) => l.trim().toLowerCase());
	const missing: string[] = [];
	let from = 0;
	for (const h of ROLE_REPORT_HEADINGS) {
		const at = lines.indexOf(h.toLowerCase(), from);
		if (at < 0) missing.push(h);
		else from = at + 1;
	}
	return { headings: missing.length === 0, missing };
}

export function newRoleMessageId(taken: (id: string) => boolean): string {
	for (;;) {
		const id = `rm-${randomBytes(4).toString("hex")}`;
		if (!taken(id)) return id;
	}
}

function backoffMs(attempts: number): number {
	return Math.min(5 * 60_000, 15_000 * 2 ** Math.max(0, attempts - 1));
}

/** roles-overview / roles-sent: a request or question with no reply yet; a failed one isn't open. */
function openRequest(m: RoleMessageRecord): boolean {
	if (m.peer || (m.kind !== "request" && m.kind !== "question")) return false;
	return !m.replyId && m.state !== "replied" && m.state !== "failed";
}

function firstLine(text: string, max = 120): string {
	const line =
		text
			.split("\n")
			.map((l) => l.trim())
			.find(Boolean) ?? "";
	return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

// ---------------------------------------------------------------------------
// Transcripts on disk
// ---------------------------------------------------------------------------

/** role-reports: what a chat answered to a report request, as checks only (no text leaves this). */
export interface RoleReportScan {
	/** The request's own line is in the transcript (after `from`). */
	request: boolean;
	/** A later user message (not the restart's carry-on note) came: the answer is over. */
	ended: boolean;
	/** Some answer text came. */
	answered: boolean;
	headings: boolean;
	missing: string[];
	chars: number;
}

/**
 * role-reports: the chat's answer to report request `id`: the assistant text after the request's line
 * (from byte `from`) up to the next user message that isn't the restart's carry-on note. The report is
 * the last assistant message with the first heading in it (else the last one with text).
 */
export async function reportReplyIn(file: string, from: number, id: string): Promise<RoleReportScan> {
	return (await reportReplyText(file, from, id)).scan;
}

/**
 * roles-overview: the same answer as reportReplyIn (the same boundaries), with its text, for the Roles
 * page: only the owner's page gets it (the role-reports job keeps checks only).
 */
export async function reportReplyText(
	file: string,
	from: number,
	id: string,
): Promise<{ scan: RoleReportScan; text: string; at?: number }> {
	const needle = `[Role message ${id} `;
	const first = ROLE_REPORT_HEADINGS[0].toLowerCase();
	let request = false;
	let ended = false;
	let report: string | undefined;
	let last: string | undefined;
	// roles-overview: the answer's own message time (the chat can jump to it).
	let reportAt: number | undefined;
	let lastAt: number | undefined;
	await eachLine(file, from, (line) => {
		if (!request) {
			if (!line.includes(needle)) return false;
			try {
				request = userTextOf(JSON.parse(line))?.startsWith(needle) === true;
			} catch {
				// not it
			}
			return false;
		}
		if (!line.includes('"type":"message"')) return false;
		// A tool's result can be big (images): its role comes early in the line, so it isn't parsed.
		if (line.slice(0, 400).includes('"role":"toolResult"')) return false;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			return false;
		}
		const user = userTextOf(entry);
		if (user !== undefined) {
			if (user.startsWith(CARRY_ON_PREFIX)) return false;
			ended = true;
			return true;
		}
		const text = assistantTextOf(entry)?.trim();
		if (text) {
			const ts = (entry as { message?: { timestamp?: unknown } }).message?.timestamp;
			const at = typeof ts === "number" ? ts : undefined;
			last = text;
			lastAt = at;
			if (
				text
					.toLowerCase()
					.split(/\r?\n/)
					.some((l) => l.trim() === first)
			) {
				report = text;
				reportAt = at;
			}
		}
		return false;
	});
	const answer = report ?? last ?? "";
	const at = report !== undefined ? reportAt : lastAt;
	const { headings, missing } = answer
		? reportHeadings(answer)
		: { headings: false, missing: [...ROLE_REPORT_HEADINGS] };
	return {
		scan: { request, ended, answered: answer.length > 0, headings, missing, chars: answer.length },
		text: answer,
		...(at !== undefined ? { at } : {}),
	};
}

/**
 * pi-queue's entries in a transcript (file order).
 * queue-lead-reminders: `withHeader`: the chat's session header first, when the file starts with one (the SDK's
 * rule: the first line that parses to a value), as `{ type: "session", id }`; taskQueueAll binds the queue to it.
 * queue-entries-tail (Ops #635): reads only the bytes the file got since the last read (queue-entries-tail.ts); the
 * answer is the whole-file parse's. The entries are shared between calls: callers must not change them.
 */
export function queueEntriesOf(file: string, withHeader = false): Promise<TaskQueueEntryLike[]> {
	return readQueueEntries(file, withHeader);
}

/**
 * queue-paused: a queued task's chat whose task the owner paused (the task itself or its whole queue), as
 * its queue's chat records it (as its own chat does when that one can't be read). Other chats: false.
 * Nothing automatic starts a turn there: messages go in without one, like an fyi.
 * Ops #393: also from the owner's resume until its queue's chat sends it "Back to task" (taskQueueBackOwed),
 * since another task may still have its lane; that turn reads what came in meanwhile.
 */
export async function taskChatPaused(file: string): Promise<boolean> {
	try {
		const own = ownTaskOf(await queueEntriesOf(file));
		if (!own || own.done || own.id === undefined) return false;
		if (!own.queueChat || !existsSync(own.queueChat)) return own.held;
		const q = taskQueueAll(await queueEntriesOf(own.queueChat));
		const t = q.tasks.find((x) => x.id === own.id);
		return !!t && (!!taskQueueHeld(t, q) || taskQueueBackOwed(t));
	} catch {
		return false;
	}
}

/** queue-back-owed (Ops #393): whether a task in this queue chat's queue is owed its "Back to task" note. */
export async function queueOwesBack(queueFile: string): Promise<boolean> {
	try {
		return taskQueueAll(await queueEntriesOf(queueFile)).tasks.some((t) => taskQueueBackOwed(t));
	} catch {
		return false;
	}
}

/** A queued task's chat whose task is done, dropped or removed (here or in its queue). Other chats: false. */
export async function taskChatFinished(file: string): Promise<boolean> {
	const own = ownTaskOf(await queueEntriesOf(file));
	if (!own) return false;
	if (own.done || own.id === undefined) return true;
	if (!own.queueChat || !existsSync(own.queueChat)) return false;
	const q = taskQueueFromEntries(await queueEntriesOf(own.queueChat), true, Number.POSITIVE_INFINITY);
	const t = q.tasks.find((x) => x.id === own.id);
	return !t || t.status === "done" || t.status === "dropped";
}

// ---------------------------------------------------------------------------
// The service
// ---------------------------------------------------------------------------

export class RoleMessages {
	private data: StoreFile = { v: FILE_VERSION, paused: false, messages: [] };
	private readonly inFlight = new Map<string, { idleSince?: number }>();
	/** role-reports: since when a delivered report request's chat has been idle without a full report. */
	private readonly reportIdle = new Map<string, number>();
	private timer: ReturnType<typeof setInterval> | null = null;
	/** The look at the waiting messages that is going on now. */
	private running: Promise<void> | null = null;
	private again = false;
	private stopped = false;
	/** Startup handoff owns delivery until the normal start; this is not the Owner's store pause. */
	private deferredUntilStart = false;
	private changeTimer: ReturnType<typeof setTimeout> | null = null;
	/** role-message-ladder: chain facts of records the store has dropped (see RoleMessageChainFact). */
	private readonly chainMemory = new Map<string, RoleMessageDroppedFact>();
	private nativeAdmission?: (sender: RoleMessageSender, input: RoleMessageSendInput) => string | undefined;
	private persistenceUncertain = false;
	private sourceSnapshot: string | undefined;
	private readonly unconfirmedAdmissions = new Set<string>();

	/** Exact last writer image, not an inference from timestamps or message IDs. */
	nativeSourceCurrent(): boolean {
		try {
			return (
				!this.persistenceUncertain &&
				this.sourceSnapshot !== undefined &&
				this.persistence.read(this.file) === this.sourceSnapshot
			);
		} catch {
			return false;
		}
	}

	/** Installed release-mode fence; runs synchronously at the native effect boundary. */
	registerNativeAdmission(fence: (sender: RoleMessageSender, input: RoleMessageSendInput) => string | undefined): void {
		if (this.nativeAdmission) throw new Error("native admission fence already installed");
		this.nativeAdmission = fence;
	}

	constructor(
		private readonly file: string,
		private readonly host: RoleMessageHost,
		private readonly now: () => number = Date.now,
		/** Internal fixed-input legacy replay seam, not an owner setting. */
		private readonly policy: GuardPolicy = ROLE_MESSAGE_POLICY,
		private readonly persistence: RoleMessagePersistence = fileRoleMessagePersistence,
	) {
		if (!guardPolicyIsValid(policy)) throw new Error("exact versioned role-message policy required");
		this.load();
		this.loadChainMemory();
	}

	private get chainMemoryFile(): string {
		return this.file.replace(/\.json$/, "") + "-chains.jsonl";
	}

	/** role-message-ladder: read the chain memory, dropping facts older than ROLE_MESSAGE_CHAIN_MEMORY_MS. */
	private loadChainMemory(): void {
		let raw: string;
		try {
			raw = this.persistence.read(this.chainMemoryFile);
		} catch {
			return; // none yet
		}
		let old = 0;
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const f = JSON.parse(line) as RoleMessageDroppedFact;
				if (typeof f.id !== "string" || typeof f.chain !== "number" || typeof f.at !== "number") continue;
				if (this.now() - f.at >= ROLE_MESSAGE_CHAIN_MEMORY_MS) old++;
				else this.chainMemory.set(f.id, f);
			} catch {
				// a torn last line (crash mid-append): the rest still counts
			}
		}
		if (old === 0) return;
		try {
			this.persistence.replaceChains(this.chainMemoryFile, [...this.chainMemory.values()]);
		} catch (err) {
			this.log(`couldn't tidy the chain memory (${(err as Error).message})`);
		}
	}

	/** role-message-ladder: keep the chain facts of records the store is about to drop. */
	private rememberChains(dropped: RoleMessageRecord[]): void {
		if (dropped.length === 0) return;
		const at = this.now();
		const facts = roleMessageDroppedFacts(dropped, at);
		for (const f of facts) this.chainMemory.set(f.id, f);
		try {
			this.persistence.appendChains(this.chainMemoryFile, facts);
		} catch (err) {
			this.log(`couldn't keep the chain memory (${(err as Error).message}); it holds until the next restart`);
		}
	}

	/** role-message-ladder: a record's chain facts, from the store or (once it was dropped) the chain memory. */
	chainFact(id: string): RoleMessageChainFact | undefined {
		return this.byId(id) ?? this.chainMemory.get(id);
	}

	/** #379: when the store dropped this record (it drops only finished ones) and how it ended, when known (facts kept
	 *  before #379 have no state); undefined while the store holds the record, or once its facts are gone. */
	dropped(id: string): { at: number; state?: "delivered" | "replied" | "failed" } | undefined {
		if (this.byId(id)) return undefined;
		const f = this.chainMemory.get(id);
		if (!f) return undefined;
		return f.state === "delivered" || f.state === "replied" || f.state === "failed"
			? { at: f.at, state: f.state }
			: { at: f.at };
	}

	private log(line: string): void {
		try {
			(this.host.log ?? ((l: string) => console.log(l)))(`[role-messages] ${line}`);
		} catch {
			// logging never breaks delivery
		}
	}

	private load(): void {
		let raw: string;
		try {
			raw = this.persistence.read(this.file);
		} catch {
			return; // none yet
		}
		try {
			this.data = parseRoleMessagesSource(raw);
			this.sourceSnapshot = raw;
		} catch (err) {
			// Kept aside, not dropped: the owner can still read it.
			const aside = `${this.file}.bad-${this.now()}`;
			try {
				this.persistence.rename(this.file, aside);
			} catch {
				// leave it
			}
			this.log(`couldn't read the store (${(err as Error).message}); kept it as ${aside}`);
		}
	}

	private save(schedule: RoleMessageSchedule = inSchedulingContext): boolean {
		if (this.nativeAdmission && !this.nativeSourceCurrent()) {
			this.persistenceUncertain = true;
			this.log("native source changed outside current writer; persistence held");
			return false;
		}
		const keep = this.data.messages;
		if (keep.length > ROLE_MESSAGES_KEEP) {
			const { retained, dropped } = pruneRoleMessages(
				keep,
				this.now(),
				() => this.host.retentionPins?.(),
				(message) => this.log(message),
			);
			this.data.messages = retained;
			if (this.data.messages.length > ROLE_MESSAGES_KEEP) this.log(`retention_over_keep: ${this.data.messages.length}`);
			// role-message-ladder (Ops rm-efd6df89): a chain's place never depends on this rotating copy.
			this.rememberChains(dropped);
		}
		try {
			this.persistence.saveStore(this.file, this.data);
			this.sourceSnapshot = JSON.stringify(this.data);
		} catch (err) {
			this.persistenceUncertain = true;
			this.log(`couldn't save the store: ${(err as Error).message}`);
			return false;
		}
		this.notify(schedule);
		return true;
	}

	private notify(schedule: RoleMessageSchedule): void {
		if (!this.host.changed || this.changeTimer) return;
		schedule(() => {
			this.changeTimer = setTimeout(() => {
				this.changeTimer = null;
				try {
					this.host.changed?.();
				} catch {
					// the page's list only
				}
			}, 300);
			this.changeTimer.unref?.();
		});
	}

	/** Reconcile only after the priority coordinator proves the exact native input and lease. */
	recoverHelperDelivery(receipt: Extract<HelperDeliveryDisposition, { kind: "helper-accepted" }>): boolean {
		const row = this.byId(receipt.msgId);
		if (!row || this.persistenceUncertain) return false;
		if (row.state === "delivered" || row.state === "replied") return true; // Preserve prior transport.
		if (!recordHelperDelivery(row, receipt, this.now()) || !this.save()) return false;
		this.inFlight.delete(row.id);
		this.deliverySettled(row, row.deliveredAt!);
		return true;
	}

	byId(id: string): RoleMessageRecord | undefined {
		return this.data.messages.find((m) => m.id === id);
	}

	/** role-message-ladder: the record at `hop` on the parent line of `id` (itself when it is at that hop);
	 *  undefined when the line is broken (pruned) or never passes that hop. A grant binds to that line, so a
	 *  branch made before the grant's anchor can't use it. */
	ancestorAt(id: string, hop: number): string | undefined {
		let r = this.chainFact(id);
		for (let steps = 0; r && steps < 64; steps++) {
			if (r.chain === hop) return r.id;
			if (r.chain < hop || !r.parent) return undefined;
			r = this.chainFact(r.parent);
		}
		return undefined;
	}

	get paused(): boolean {
		return this.data.paused;
	}

	setPaused(paused: boolean): void {
		if (this.data.paused === paused) return;
		this.data.paused = paused;
		if (!paused) this.data.resumedAt = this.now();
		this.save();
		this.log(paused ? "paused by the owner" : "resumed by the owner");
		if (!paused) this.kick();
	}

	/** Server startup only: sends can be recorded, but must not race carry-on's per-chat handoff. */
	deferUntilStart(): void {
		if (!this.timer && !this.running) this.deferredUntilStart = true;
	}

	private async orderedWaiting(): Promise<readonly RoleMessageRecord[]> {
		const fifo = this.data.messages.filter((m) => m.state === "waiting").sort((a, b) => a.at - b.at);
		if (!this.host.orderWaiting) return fifo;
		try {
			const ordered = await this.host.orderWaiting(Object.freeze([...fifo]));
			const identities = new Set(fifo);
			if (
				Array.isArray(ordered) &&
				ordered.length === fifo.length &&
				new Set(ordered).size === fifo.length &&
				ordered.every((row) => identities.has(row))
			)
				return ordered;
		} catch {
			// Ordering is advisory; legacy delivery still works if the inbox reader is unavailable.
		}
		this.log("invalid inbox waiting order; using FIFO");
		return fifo;
	}

	/** Hand only this reopened chat's waiting mail through the normal policy/proof/retry checks. */
	async beforeResume(file: string, delivery: Pick<RoleMessageHost, "deliver" | "note">): Promise<void> {
		if (!this.deferredUntilStart || this.data.paused || this.stopped) return;
		for (const record of await this.orderedWaiting()) {
			if (this.data.paused || this.stopped) break;
			try {
				const route = record.target && existsSync(record.target) ? { file: record.target } : await this.route(record);
				if ("file" in route && samePath(route.file, file)) await this.step(record, delivery, file);
			} catch (error) {
				this.log(`${record.id}: ${(error as Error).message}`);
			}
		}
	}

	start(): void {
		if (this.timer || this.stopped) return;
		this.deferredUntilStart = false;
		this.timer = setInterval(() => void this.tick(), TICK_MS);
		this.timer.unref?.();
		this.kick();
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
		if (this.changeTimer) clearTimeout(this.changeTimer);
		this.changeTimer = null;
	}

	kick(schedule: RoleMessageSchedule = inSchedulingContext): void {
		schedule(() => {
			setTimeout(() => void this.tick(), 0).unref?.();
		});
	}

	/**
	 * telegram-coo: the role message with this id, when it is a reply to a question or request that was
	 * asked for the owner (forOwner): who answered, and the owner's send ids behind the question. The turn
	 * it starts is the owner's (role-replies.ts). Anything else: null.
	 */
	private questionOwnerOf(r: RoleMessageRecord | undefined): RoleOwnerAnswer | null {
		if (!r || r.forOwner !== true || (r.kind !== "question" && r.kind !== "request")) return null;
		const ownerIds = Array.isArray(r.ownerIds)
			? [...new Set(r.ownerIds.filter((id): id is string => typeof id === "string"))].slice(0, OWNER_IDS_MAX)
			: [];
		let ownerChannel = ownerChannelOf(r.ownerChannel);
		// Before ownerChannel, only Telegram created forOwner questions. Keep only explicitly stamped
		// legacy sends from a known home and real server send-id shape; malformed/unknown fields fail closed.
		const from = this.host.roles().find((role) => role.id === r.from?.role);
		if (
			!("ownerChannel" in r) &&
			from?.homeChat &&
			samePath(from.homeChat, r.from.file) &&
			ownerIds.length &&
			ownerIds.every((id) => /^rs-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id))
		) {
			ownerChannel = "telegram";
		}
		return { answeredBy: [], ownerIds, ...(ownerChannel ? { ownerChannel } : {}) };
	}

	ownerAnswerOf(id: string | undefined): RoleOwnerAnswer | null {
		const r = id ? this.byId(id) : undefined;
		if (!r || r.kind !== "reply" || !r.replyTo) return null;
		const original = this.byId(r.replyTo);
		if (original?.to.role !== r.from?.role || original.from.role !== r.to.role) return null;
		const owner = this.questionOwnerOf(original);
		return owner ? { ...owner, answeredBy: [r.from.role] } : null;
	}

	/** Trusted delivered question context permits nested questions; only replies get the visible stamp. */
	ownerContextFor(file: string, text: string): RoleOwnerAnswer | null {
		const r = this.verified(file, text);
		return r ? (this.ownerAnswerOf(r.id) ?? this.questionOwnerOf(r)) : null;
	}

	/** The depth of the role message a chat is handling, from its last user message (0 = none). */
	handlingDepth(sessionFile: string | undefined, lastUserText: string | undefined): number {
		// role-message-ladder: from the chain memory too, so a dropped record no longer resets the depth to 0.
		const text = lastUserText ?? "";
		const id = roleMessageIdOf(text);
		const r = id && sessionFile ? this.chainFact(id) : undefined;
		if (!r?.hash || !r.target || !samePath(r.target, sessionFile!)) return 0;
		return sha1(roleMessageEvidenceText(text)) === r.hash ? r.chain : 0;
	}

	/** The record a user message in this chat is, when the store confirms it (same chat, same text). */
	private verified(sessionFile: string | undefined, text: string): RoleMessageRecord | undefined {
		const id = roleMessageIdOf(text);
		if (!id || !sessionFile) return undefined;
		const r = this.byId(id);
		if (!r?.hash || !r.target || !samePath(r.target, sessionFile)) return undefined;
		return sha1(roleMessageEvidenceText(text)) === r.hash ? r : undefined;
	}

	/** The page's card for a user message, when it is a role message the store confirms. */
	stampFor(sessionFile: string | undefined, text: string): UiRoleMessage | undefined {
		const r = this.verified(sessionFile, text);
		if (!r) return undefined;
		return {
			id: r.id,
			from: r.from.role,
			fromTitle: r.from.title,
			fromChat: r.from.chat,
			kind: r.kind,
			...(r.replyTo ? { replyTo: r.replyTo } : {}),
			...(r.kind === "report" && r.report ? { reportDate: r.report.date } : {}),
			...(r.stall ? { stall: { names: stallNames(r.stall) } } : {}),
			...(r.ci ? { ci: { title: ciAlertTitle(r.ci) } } : {}),
			...(r.script ? { script: { sender: r.script.sender, title: r.script.title, kind: r.script.kind } } : {}),
			...(r.initiative ? { initiative: r.initiative } : {}),
			// quiet-turns: a reply answering a question asked for the owner starts his turn, never folded.
			...(this.ownerAnswerOf(r.id) ? { forOwner: true } : {}),
			text: r.text,
		};
	}

	/** The page's card for a chat message: a user message, or an FYI's role-message custom entry, whose
	 *  text is a role message the store confirms. Other messages: undefined. */
	stampForMessage(
		sessionFile: string | undefined,
		m: { role?: unknown; customType?: unknown; content?: unknown },
	): UiRoleMessage | undefined {
		if (
			m.role !== "user" &&
			!(m.role === "custom" && (m.customType === ROLE_MESSAGE_CUSTOM_TYPE || m.customType === "peer-note"))
		)
			return undefined;
		const text = firstTextOf(m.content);
		if (m.customType === "peer-note") return text ? this.stampFor(sessionFile, text) : undefined;
		return text?.startsWith("[Role message ") ? this.stampFor(sessionFile, text) : undefined;
	}

	/** The last `n` messages, newest first, for Settings → Identities. */
	rows(n = ROLE_MESSAGES_LIST, viewer: { owner?: boolean; dept?: string } = { owner: true }): UiRoleMessageRow[] {
		return this.data.messages
			.filter((m) => !m.peer || viewer.owner === true || viewer.dept === m.from.role)
			.slice(-n)
			.reverse()
			.map((m) => ({
				id: m.id,
				at: m.at,
				from: m.from.role,
				...specialistRowOf(m.from), // department-specialists: the owner's list only
				fromChat: m.from.chat,
				to: m.to.role,
				...(m.targetChat ? { toChat: m.targetChat } : {}),
				kind: m.kind,
				...(m.replyTo ? { replyTo: m.replyTo } : {}),
				state: m.state === "waiting" && this.data.paused ? "held" : m.state,
				firstLine: firstLine(m.text),
				chain: m.chain,
				...(m.initiative ? { initiative: m.initiative } : {}),
				...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}),
				...(m.error && m.state !== "delivered" && m.state !== "replied" ? { error: m.error } : {}),
				...(m.kind === "report" && m.report
					? {
							report: {
								date: m.report.date,
								...(m.report.reply ? { headings: m.report.reply.headings } : {}),
							},
						}
					: {}),
			}));
	}

	/**
	 * board (task #76): the roles this role sent the same text to (spacing and case aside) in the last
	 * SAME_TEXT_WINDOW_MS, the message just sent included. Questions, requests and fyis only. message_role
	 * points to the board when they are SAME_TEXT_ROLES or more (the message is still sent).
	 */
	sameTextRecipients(fromRole: string, text: string, windowMs = SAME_TEXT_WINDOW_MS): string[] {
		const want = sameTextKey(text);
		const since = this.now() - windowMs;
		const roles = new Set<string>();
		for (const m of this.data.messages) {
			if (m.peer || m.at < since || m.from.role !== fromRole) continue;
			if (m.kind !== "question" && m.kind !== "request" && m.kind !== "fyi") continue;
			if (sameTextKey(m.text) === want) roles.add(m.to.role);
		}
		return [...roles];
	}

	/**
	 * roles-overview: the requests and questions to a role that have no reply yet, from the whole store
	 * (not just the last 100 rows): how many, and the newest. A failed one isn't open.
	 */
	openRequestsTo(role: string): {
		open: number;
		newest?: { id: string; from: string; kind: "question" | "request"; firstLine: string; at: number };
	} {
		let open = 0;
		let newest: RoleMessageRecord | undefined;
		for (const m of this.data.messages) {
			if (m.to.role !== role || !openRequest(m)) continue;
			open++;
			if (!newest || m.at >= newest.at) newest = m;
		}
		if (!newest) return { open };
		return {
			open,
			newest: {
				id: newest.id,
				from: newest.from.title || newest.from.role,
				kind: newest.kind as "question" | "request",
				firstLine: firstLine(newest.text),
				at: newest.at,
			},
		};
	}

	/**
	 * roles-sent: the requests and questions a role sent that have no reply yet, by the same rules as
	 * openRequestsTo: how many, and the newest. `keep` says which receivers count (the roles on the page);
	 * one to itself never does.
	 */
	openRequestsFrom(
		role: string,
		keep: (to: string) => boolean = () => true,
	): {
		open: number;
		newest?: { id: string; to: string; kind: "question" | "request"; firstLine: string; at: number };
	} {
		let open = 0;
		let newest: RoleMessageRecord | undefined;
		for (const m of this.data.messages) {
			if (m.from.role !== role || m.to.role === role || !keep(m.to.role) || !openRequest(m)) continue;
			open++;
			if (!newest || m.at >= newest.at) newest = m;
		}
		if (!newest) return { open };
		return {
			open,
			newest: {
				id: newest.id,
				to: newest.to.role,
				kind: newest.kind as "question" | "request",
				firstLine: firstLine(newest.text),
				at: newest.at,
			},
		};
	}

	/**
	 * roles-sent: each sender → receiver pair with open requests or questions (openRequestsTo's rules): how
	 * many and the newest one's time, ordered by sender then receiver. A role to itself is left out.
	 */
	openPairs(): { from: string; to: string; count: number; at: number }[] {
		const pairs = new Map<string, { from: string; to: string; count: number; at: number }>();
		for (const m of this.data.messages) {
			if (m.from.role === m.to.role || !openRequest(m)) continue;
			const key = `${m.from.role}\n${m.to.role}`;
			const p = pairs.get(key);
			if (p) {
				p.count++;
				if (m.at > p.at) p.at = m.at;
			} else pairs.set(key, { from: m.from.role, to: m.to.role, count: 1, at: m.at });
		}
		return [...pairs.values()].sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
	}

	/**
	 * initiatives-page-gaps (Ops #228): the open questions and requests between two roles that carry an
	 * initiative's id (openRequest's rules), oldest first, for the Initiatives page's hand-offs. First lines
	 * only, never the whole text.
	 */
	openHandoffs(): UiWorkHandoff[] {
		const out: UiWorkHandoff[] = [];
		for (const m of this.data.messages) {
			if (!m.initiative || m.from.role === m.to.role || !openRequest(m)) continue;
			out.push({
				id: m.id,
				initiative: m.initiative,
				at: m.at,
				from: m.from.role,
				fromChat: m.from.chat,
				to: m.to.role,
				...(m.targetChat ? { toChat: m.targetChat } : {}),
				kind: m.kind as "question" | "request",
				firstLine: firstLine(m.text),
				state: m.state === "delivered" ? "delivered" : this.data.paused ? "held" : "waiting",
				...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}),
			});
		}
		return out;
	}

	/** roles-overview: a role's newest 6 am report request (by its day), where to find the answer; no text. */
	latestReportTo(role: string):
		| {
				id: string;
				date: string;
				at: number;
				state: RoleMessageState | "held";
				target?: string;
				scanFrom?: number;
				reply?: RoleReportReply;
				error?: string;
		  }
		| undefined {
		let best: RoleMessageRecord | undefined;
		for (const m of this.data.messages) {
			if (m.kind !== "report" || !m.report || m.to.role !== role) continue;
			if (!best || m.report.date > (best.report?.date ?? "") || (m.report.date === best.report?.date && m.at > best.at))
				best = m;
		}
		if (!best?.report) return undefined;
		return {
			id: best.id,
			date: best.report.date,
			at: best.at,
			state: best.state === "waiting" && this.data.paused ? "held" : best.state,
			...(best.target ? { target: best.target } : {}),
			...(best.scanFrom !== undefined ? { scanFrom: best.scanFrom } : {}),
			...(best.report.reply ? { reply: { ...best.report.reply, missing: [...best.report.reply.missing] } } : {}),
			...(best.error ? { error: best.error } : {}),
		};
	}

	/** role-reports: the report requests' receipts (one day's, or all), oldest first; no text. */
	reportReceipts(date?: string): RoleReportReceipt[] {
		return this.data.messages
			.filter((m) => m.kind === "report" && m.report && (!date || m.report.date === date))
			.map((m) => ({
				id: m.id,
				role: m.to.role,
				date: m.report?.date ?? "",
				at: m.at,
				state: m.state,
				...(m.targetChat ? { targetChat: m.targetChat } : {}),
				...(m.deliveredAt ? { deliveredAt: m.deliveredAt } : {}),
				...(m.report?.reply ? { reply: m.report.reply } : {}),
				...(m.error ? { error: m.error } : {}),
			}));
	}

	/**
	 * role-reports: the app's 6 am report job asks `role` for its report on `date` (the caller has
	 * shown the app token). Once per role and day, ever: asking again returns the first request
	 * (existing). Delivered like a role message; held while the owner has them paused.
	 */
	requestReport(input: { role?: unknown; date?: unknown; activity?: unknown }): RoleReportResult {
		const roleId = typeof input.role === "string" ? input.role.trim().toLowerCase() : "";
		const role = this.host.roles().find((r) => r.id === roleId);
		if (!role) return { ok: false, error: `there's no role "${oneLine(roleId || String(input.role ?? ""), 40)}"` };
		const date = typeof input.date === "string" ? input.date.trim() : "";
		const now = this.now();
		const problem = reportDateProblem(date, now);
		if (problem) return { ok: false, error: problem };
		const existing = this.data.messages.find(
			(m) => m.kind === "report" && m.to.role === role.id && m.report?.date === date,
		);
		if (existing) return { ok: true, record: existing, existing: true, paused: this.data.paused };
		if (!role.homeChat) return { ok: false, error: `${role.id} has no home chat` };
		const activity = cleanActivity(input.activity);
		const record: RoleMessageRecord = {
			id: newRoleMessageId((id) => !!this.byId(id)),
			at: now,
			from: { ...ROLE_REPORT_SENDER },
			to: { role: role.id, title: role.title },
			kind: "report",
			chain: 1,
			text: roleReportText(role.id, date, activity),
			state: "waiting",
			sends: 0,
			attempts: 0,
			report: { date, ...(activity ? { activity } : {}) },
		};
		this.data.messages.push(record);
		this.save();
		this.log(`${record.id} app (6 am report job) -> ${role.id} \u00b7 report ${date}`);
		this.kick();
		return { ok: true, record, existing: false, paused: this.data.paused };
	}

	/**
	 * stall-wake (Ops #284): the work check wakes a role about stalled work it leads (or, the owner's step, COO).
	 * Sent like a role request (after any running turn, starts a turn, retries), as the app's: outside the role
	 * message caps and guards (kind report), a chain of its own; stall-wake.ts keeps its own caps and ledger.
	 */
	requestStall(input: { role: string; items: RoleStallInfo["items"]; text: string }): RoleAppResult {
		const found = this.appReportRole(input.role);
		if (!found.ok) return found;
		if (!input.items.length) return { ok: false, error: "no stalled items" };
		const record = this.addAppReport(
			found.role,
			ROLE_STALL_SENDER,
			input.text,
			{ stall: { items: input.items.map((i) => ({ ...i })) } },
			(id, to) =>
				`${id} work check -> ${to} \u00b7 stalled work ${input.items.map((i) => `${i.kind} ${i.id} step ${i.step}`).join(", ")}`,
		);
		return { ok: true, record };
	}

	/**
	 * ci-alert (Ops #720): the CI watch tells a role's home chat that a CI run failed (or was cut off) or that a
	 * scheduled run never appeared (control socket ci_alert, after the app token was checked). Sent like requestStall
	 * (after any running turn, starts a turn, retries), as the app's: outside the role message caps and guards (kind
	 * report), a chain of its own. The server writes the text from the checked fields only (ci-alert.ts). One record
	 * per key: a key already in the store returns its first record (duplicate) and sends nothing.
	 */
	requestCiAlert(input: { role?: unknown; alert?: unknown }): CiAlertResult {
		const checked = checkCiAlert(input.alert);
		if (!checked.ok) return checked;
		if (typeof input.role !== "string") return { ok: false, error: "role must be a role id" };
		const found = this.appReportRole(input.role);
		if (!found.ok) return found;
		const alert = checked.alert;
		const key = ciAlertKey(alert);
		const first = this.data.messages.find((m) => m.ci?.key === key);
		if (first) {
			this.log(`${first.id} CI watch: the same alert again (${oneLine(key, 200)}), not sent`);
			return { ok: true, record: first, duplicate: true };
		}
		const ci: RoleCiInfo = { key, kind: alert.kind, repo: alert.repo, workflow: alert.workflow };
		for (const f of ["runId", "sha", "slot", "conclusion", "cancelReason", "limitMinutes", "event"] as const) {
			if (alert[f] !== undefined) Object.assign(ci, { [f]: alert[f] });
		}
		const record = this.addAppReport(
			found.role,
			ROLE_CI_SENDER,
			ciAlertText(alert),
			{ ci },
			(id, to) => `${id} CI watch -> ${to} \u00b7 ${ciAlertTitle(ci)} (${oneLine(key, 200)})`,
		);
		return { ok: true, record, duplicate: false };
	}

	/**
	 * script-notice (Ops #782): a script on this machine tells a role's home chat something (control socket
	 * script_notice, after the app token was checked). Every field is checked first (script-notice.ts
	 * checkScriptNotice); a bad one stores and sends nothing. As the app's: outside the role message caps and guards
	 * (kind report), a chain of its own, from { role "app", title: the sender's name, chat: its id }. An fyi is added
	 * without a turn; a request starts its own once the running turn has settled. With a key, the same sender, role
	 * and key again returns the first record (duplicate) and sends nothing. Never logs the text.
	 */
	requestScriptNotice(input: {
		role?: unknown;
		kind?: unknown;
		sender?: unknown;
		text?: unknown;
		key?: unknown;
	}): ScriptNoticeResult {
		const checked = checkScriptNotice(input);
		if (!checked.ok) return checked;
		const notice = checked.notice;
		const found = this.appReportRole(notice.role);
		if (!found.ok) return found;
		const to = found.role.id;
		const sender = notice.sender.id;
		if (notice.key !== undefined) {
			const key = scriptNoticeKey(sender, to, notice.key);
			const first = this.data.messages.find(
				(m) => m.script?.key !== undefined && scriptNoticeKey(m.script.sender, m.to.role, m.script.key) === key,
			);
			if (first) {
				this.log(`${first.id} ${sender}: the same notice again (${oneLine(notice.key, 200)}), not sent`);
				return { ok: true, record: first, duplicate: true };
			}
		}
		const script: RoleScriptInfo = {
			kind: notice.kind,
			sender,
			title: notice.sender.title,
			...(notice.key !== undefined ? { key: notice.key } : {}),
		};
		const record = this.addAppReport(
			found.role,
			{ role: "app", title: notice.sender.title, chat: sender, file: "" },
			notice.text,
			{ script },
			(id, role) =>
				`${id} ${sender} -> ${role} \u00b7 ${notice.kind}${notice.key !== undefined ? ` (${oneLine(notice.key, 200)})` : ""}`,
		);
		return { ok: true, record, duplicate: false };
	}

	/** script-notice: a refused notice (no token, a wrong one), in the server log (never the token or the text). */
	noteScriptNoticeRefused(role: unknown, why: string): void {
		const label = typeof role === "string" ? oneLine(role, 40) : "?";
		this.log(`refused a script notice for ${label}: ${why.slice(0, 200)}`);
	}

	/** ci-alert: a refused CI alert (no token, a wrong one), in the server log (never the token). */
	noteCiAlertRefused(role: unknown, why: string): void {
		const label = typeof role === "string" ? oneLine(role, 40) : "?";
		this.log(`refused a CI alert for ${label}: ${why.slice(0, 200)}`);
	}

	/** The app's reports (Initiatives page, work check, CI watch) go to a role's home chat: the role, or why not. */
	private appReportRole(roleInput: string): { ok: true; role: IdentityDef } | { ok: false; error: string } {
		const roleId = roleInput.trim().toLowerCase();
		const role = this.host.roles().find((r) => r.id === roleId);
		if (!role) return { ok: false, error: `there's no role "${oneLine(roleId, 40)}"` };
		if (!role.homeChat) return { ok: false, error: `${role.id} has no home chat` };
		return { ok: true, role };
	}

	/** The app's report record (kind report, chain 1, from `sender`), stored, logged and sent on its way. */
	private addAppReport(
		role: { id: string; title: string },
		sender: RoleMessageRecord["from"],
		text: string,
		extra: Pick<RoleMessageRecord, "initiative" | "stall" | "ci" | "script">,
		logLine: (id: string, to: string) => string,
	): RoleMessageRecord {
		const record: RoleMessageRecord = {
			id: newRoleMessageId((id) => !!this.byId(id)),
			at: this.now(),
			from: { ...sender },
			to: { role: role.id, title: role.title },
			kind: "report",
			chain: 1,
			text,
			state: "waiting",
			sends: 0,
			attempts: 0,
			...extra,
		};
		this.data.messages.push(record);
		this.save();
		this.log(logLine(record.id, role.id));
		this.kick();
		return record;
	}

	/** stall-wake: durable creation receipts recover any lost ledger line before the next cap calculation.
	 *  Include all recipients, not just the currently found stretches (their message still spent a cap slot). */
	stallHistory(): { stretch: string; step: number; to: string; at: number; id: string; owner?: true }[] {
		return this.data.messages.flatMap((m) =>
			(m.stall?.items ?? []).map((i) => ({
				stretch: `${i.kind}:${i.id}:${i.rule}:${i.since}`,
				step: i.step,
				to: m.to.role,
				at: m.at,
				id: m.id,
				...(i.owner ? { owner: true as const } : {}),
			})),
		);
	}

	/** stall-wake: a work-check record to `role` that already holds this step of this stretch (kind:id:rule:since). */
	stallStepSent(stretch: string, step: number, role: string): { id: string; at: number } | undefined {
		for (const m of this.data.messages) {
			if (!m.stall || m.to.role !== role) continue;
			if (m.stall.items.some((i) => i.step === step && `${i.kind}:${i.id}:${i.rule}:${i.since}` === stretch))
				return { id: m.id, at: m.at };
		}
		return undefined;
	}

	/** role-reports: a refused report request, in the server log (never the token). */
	noteReportRefused(role: unknown, date: unknown, why: string): void {
		const short = (v: unknown) => oneLine(String(v ?? "?"), 40);
		this.log(`refused a report request for ${short(role)} (${short(date)}): ${why.slice(0, 200)}`);
	}

	/** A message_role call that was refused, in the server log (who, to whom, what kind, why; not the text). */
	noteRefused(sender: RoleMessageSender | undefined, to: unknown, kind: unknown, why: string): void {
		const who = sender ? `${sender.role} (${sender.chat})` : "a chat";
		const short = (v: unknown) => String(v ?? "?").slice(0, 40);
		this.log(`refused ${who} -> ${short(to)} · ${short(kind)}: ${why.slice(0, 200)}`);
	}

	/** role-message-ladder: messages a role sent in the last hour (versioned policy; report requests aside). */
	/** role-message-ladder: the records accepted after `since` (the guard's hourly carry-over and rollback check). */
	recent(since: number): RoleMessageRecord[] {
		return this.data.messages.filter((m) => m.at > since);
	}

	peerNow(): number {
		return this.now();
	}
	peerHourlyRefusal(role: string): string | null {
		return roleMessagesHourlyRefusal(role, this.hourlyCount(role), this.policy, this.now());
	}

	hourlyCount(role: string, now = this.now()): number {
		return this.data.messages.filter((m) => m.kind !== "report" && m.from.role === role && now - m.at < HOUR_MS).length;
	}

	/** message_role: check and store a message (the sender is the server's, never the model's). The native
	 *  selected free-chain rule that the approval ladder replaces; kept for an unavailable guard. */
	send(sender: RoleMessageSender, input: RoleMessageSendInput): RoleMessageSendResult {
		if (this.persistenceUncertain)
			return { ok: false, error: "Not sent: native persistence is uncertain; recovery required" };
		const admission = this.nativeAdmission?.(sender, input);
		if (admission) return { ok: false, error: admission };
		const prepared = this.prepare(sender, input);
		if (!prepared.ok) return prepared;
		const originalDepth = prepared.draft.replyTo ? (this.byId(prepared.draft.replyTo)?.chain ?? 0) : 0;
		const chain = Math.max(sender.handling, originalDepth) + 1;
		if (chain > this.policy.depth.unapprovedThrough) {
			return {
				ok: false,
				error: `Not sent: this would be message ${chain} in one chain of role messages (the limit is ${this.policy.depth.unapprovedThrough}). Stop the back-and-forth and ask the owner how to go on.`,
			};
		}
		const now = this.now();
		const refused = roleMessagesHourlyRefusal(sender.role, this.hourlyCount(sender.role, now), this.policy, now);
		if (refused) return { ok: false, error: refused };
		const id = newRoleMessageId((x) => !!this.byId(x));
		return this.admit(this.recordOf(sender, prepared.draft, id, now, chain));
	}

	/** role-message-ladder: the native record for a checked draft (no store change). */
	recordOf(
		sender: RoleMessageSender,
		draft: RoleMessageDraft,
		id: string,
		at: number,
		chain: number,
		extra: { root?: string; parent?: string; target?: string; guard?: RoleMessageGuardTag } = {},
	): RoleMessageRecord {
		const { kind, replyTo, forOwner, initiative, tags } = draft;
		return {
			id,
			at,
			from: {
				role: sender.role,
				title: sender.title,
				chat: sender.chat,
				file: sender.file,
				...specialistStamp(sender),
			},
			to: { role: draft.to.role, title: draft.to.title },
			kind,
			...(replyTo ? { replyTo } : {}),
			chain,
			text: draft.text,
			state: "waiting",
			sends: 0,
			attempts: 0,
			...(forOwner
				? {
						forOwner: true,
						ownerIds: [...new Set(forOwner.ownerIds.map(String))].slice(0, OWNER_IDS_MAX),
						ownerChannel: ownerChannelOf(forOwner.ownerChannel) ?? null,
					}
				: {}),
			...(initiative ? { initiative } : {}),
			...(tags?.length ? { tags: [...tags] } : {}),
			...(extra.target ? { target: extra.target } : {}),
			...(extra.root ? { root: extra.root } : {}),
			...(extra.parent ? { parent: extra.parent } : {}),
			...(extra.guard ? { guard: { ...extra.guard } } : {}),
			...(sender.requester ? { requester: sender.requester } : {}),
		};
	}

	/** role-message-ladder: store an admitted record and start its delivery. Idempotent by id: a record already
	 *  here is confirmed, never stored twice. A preset target (a reply to the asking session) gets its delivery
	 *  check fields here, so the receiving chat can prove it. */
	admit(input: RoleMessageRecord, schedule: RoleMessageSchedule = inSchedulingContext): RoleMessageSendResult {
		if (this.persistenceUncertain || this.unconfirmedAdmissions.has(input.id))
			return { ok: false, error: "Native admission unknown: persistence not confirmed; no resend" };
		const existing = this.byId(input.id);
		const targetChatOf = (r: RoleMessageRecord) =>
			r.peer
				? `task #${r.peer.toTask}`
				: r.kind === "reply" && r.replyTo
					? `the chat that asked (${this.byId(r.replyTo)?.from.chat ?? "?"}), else its home chat`
					: "its home chat";
		if (existing) return { ok: true, record: existing, paused: this.data.paused, targetChat: targetChatOf(existing) };
		const record: RoleMessageRecord = structuredClone(input);
		const original = record.kind === "reply" && record.replyTo ? this.byId(record.replyTo) : undefined;
		if (record.target && !record.hash) {
			let size = 0;
			try {
				size = existsSync(record.target) ? statSync(record.target).size : 0;
			} catch {
				size = 0;
			}
			record.scanFrom = record.peer ? 0 : size;
			record.targetChat = record.targetChat ?? (record.peer ? `task #${record.peer.toTask}` : "the requesting chat");
		}
		this.data.messages.push(record);
		// The words the receiving chat will see (as step() hashes them), so it can prove the message.
		if (record.target && !record.hash)
			record.hash = sha1(roleMessageText(record, { ownerAnswer: !!this.ownerAnswerOf(record.id) }));
		if (original) {
			original.replyId = record.id;
			// A delivered message is answered now; one not yet seen in its chat becomes "replied" once it is
			// (step), so it is still delivered and gets its time.
			if (original.state === "delivered") original.state = "replied";
		}
		this.unconfirmedAdmissions.add(record.id);
		if (!this.save(schedule))
			return { ok: false, error: "Native admission unknown: persistence failed; no delivery acknowledged" };
		this.unconfirmedAdmissions.delete(record.id);
		this.log(
			`${record.id} ${record.from.role} (${record.from.chat}) -> ${record.to.role} · ${record.kind}${record.replyTo ? ` to ${record.replyTo}` : ""}, chain ${record.chain}${record.forOwner ? ", for the owner" : ""}${record.guard ? `, approval ${record.guard.phase}` : ""}`,
		);
		this.kick(schedule);
		try {
			if (!record.peer) this.host.sent?.(record);
		} catch (err) {
			this.log(`${record.id}: couldn't keep its decision record (${(err as Error).message})`);
		}
		return { ok: true, record, paused: this.data.paused, targetChat: targetChatOf(record) };
	}

	/** role-message-ladder: where a chat stands in a role-message chain, from its last user message. A header whose
	 *  record is gone (pruned, forged) or whose words differ is unknown, never a fresh start. A branch copy of the
	 *  exact delivered words keeps its place (exactTarget false). */
	causalityOf(sessionFile: string | undefined, lastUserText: string | undefined): RoleMessageCausality {
		const text = lastUserText ?? "";
		const id = roleMessageIdOf(text);
		if (!id) return { kind: "none" };
		const r = this.chainFact(id);
		if (!r?.hash) return { kind: "unknown", reason: "missing" };
		const hash = sha1(roleMessageEvidenceText(text));
		const handoff = this.byId(id)?.homeHandoff;
		if (handoff && sessionFile && samePath(handoff.file, sessionFile) && handoff.hash === hash)
			return { kind: "record", record: r, exactTarget: true };
		if (hash !== r.hash) return { kind: "unknown", reason: "contradictory" };
		return { kind: "record", record: r, exactTarget: !!sessionFile && !!r.target && samePath(r.target, sessionFile) };
	}

	/** role-message-ladder: check a message without the chain and hourly rules (the guard applies those). */
	prepare(
		sender: RoleMessageSender,
		input: RoleMessageSendInput,
	): { ok: true; draft: RoleMessageDraft } | { ok: false; error: string } {
		const kind = typeof input.kind === "string" ? (input.kind.trim().toLowerCase() as RoleMessageKind) : undefined;
		if (!kind || !ROLE_MESSAGE_KINDS.includes(kind)) {
			return { ok: false, error: `kind must be one of: ${ROLE_MESSAGE_KINDS.join(", ")}.` };
		}
		const text = typeof input.text === "string" ? input.text.trim() : "";
		if (!text) return { ok: false, error: "text is empty: say what you need, self-contained (paths, ids)." };
		if (text.length > ROLE_MESSAGE_TEXT_MAX) {
			return {
				ok: false,
				error: `text is ${text.length} characters; the most is ${ROLE_MESSAGE_TEXT_MAX}. Shorten it (point to a file for details).`,
			};
		}
		const roles = this.host.roles();
		const toId = typeof input.to === "string" ? input.to.trim().toLowerCase() : "";
		const to = roles.find((r) => r.id === toId);
		if (!to) return { ok: false, error: noRouteError(roles.map((r) => r.id)) }; // R-SPEC-PRIV-1: one text for all
		const initiativeCheck = checkInitiative(input.initiative);
		if (!initiativeCheck.ok) return { ok: false, error: initiativeCheck.error };
		const tagsCheck = tagRules.governMessageTags(this.host, input);
		if (!tagsCheck.ok) return { ok: false, error: tagsCheck.error };
		const replyTo = typeof input.replyTo === "string" ? input.replyTo.trim() : "";
		let original: RoleMessageRecord | undefined;
		if (kind === "reply") {
			if (!replyTo) return { ok: false, error: "kind reply needs replyTo: the id of the message you answer (rm-…)." };
			if (replyTo.startsWith("pn-")) return { ok: false, error: "Peer notes can only be answered with peer_note." };
			original = this.byId(replyTo);
			if (!original) return { ok: false, error: `There's no message ${replyTo} to reply to.` };
			if (original.kind === "report" && original.stall)
				return { ok: false, error: stallReplyRefusal(replyTo, original.stall.items) };
			if (original.kind === "report" && original.script) {
				const what = original.script.kind === "request" ? "request" : "notice";
				return {
					ok: false,
					error: `${replyTo} is a script's ${what} (from ${original.script.title}, ${original.script.sender}): a script can't read a reply. If it asks for something, act on it with your tools.`,
				};
			}
			if (original.kind === "report" && original.ci) {
				return {
					ok: false,
					error: `${replyTo} is the CI watch's alert: no reply is needed. Look into it with your tools (open the run, fix or queue the fix).`,
				};
			}
			if (original.kind === "report") {
				return {
					ok: false,
					error: `${replyTo} is the app's 6 am report request: answer it in your chat with the report, not with message_role.`,
				};
			}
			if (original.kind !== "question" && original.kind !== "request") {
				return {
					ok: false,
					error: `${replyTo} is ${original.kind === "fyi" ? "an FYI" : "a reply"}: it needs no reply.`,
				};
			}
			if (original.to.role !== sender.role) {
				return { ok: false, error: `${replyTo} was sent to ${original.to.role}, not to you (${sender.role}).` };
			}
			if (original.from.role !== to.id) {
				return {
					ok: false,
					error: `${replyTo} came from ${original.from.role}: send the reply to "${original.from.role}".`,
				};
			}
			if (original.replyId) {
				return {
					ok: false,
					error: `You already replied to ${replyTo} (${original.replyId}). For news since, send an fyi.`,
				};
			}
		} else {
			if (replyTo) return { ok: false, error: `replyTo is only for kind "reply".` };
			if (!to.homeChat) {
				return {
					ok: false,
					error: `${to.id} has no home chat yet, so it can't get messages. Ask the owner to give it one.`,
				};
			}
			if (samePath(to.homeChat, sender.file)) {
				return { ok: false, error: `This chat is ${to.id}'s home chat: that's you.` };
			}
			// Ops #624 (owner, 2026-10-28, AGENTS.md rule 35): a chat never messages its own role. A task
			// chat talks to its Lead through the queue (ask_lead, queue_done), not message_role. The home-chat
			// check above stays first, so a home chat still gets "that's you".
			if (to.id === sender.role) {
				return {
					ok: false,
					error: `You are already in ${to.id}'s department: do not message your own role. In a queued task chat, use ask_lead to ask your Lead a question or decision, or queue_done when the task is finished.`,
				};
			}
		}
		// Owner visibility and transport are separate; only server-derived sender context is accepted.
		const forOwner = (kind === "question" || kind === "request") && sender.forOwner ? sender.forOwner : undefined;
		// decision-records: given, else (a reply) its original's; "" = none on purpose.
		const initiative =
			initiativeCheck.value !== undefined
				? initiativeCheck.value
				: original
					? (original.initiative ?? this.host.initiativeOf?.(original.id) ?? "")
					: "";
		const tags = tagRules.messageDraftTags(this.host, sender, tagsCheck.value, original, kind === "reply");
		return {
			ok: true,
			draft: {
				kind,
				text,
				to: { role: to.id, title: to.title },
				replyTo: kind === "reply" ? replyTo : null,
				...(forOwner ? { forOwner } : {}),
				initiative,
				...(tags ? { tags } : {}),
			},
		};
	}

	/** Look at every waiting message once, one at a time. A call while that goes on makes it look once
	 *  more after it, and resolves when it is all done. */
	tick(): Promise<void> {
		if (this.deferredUntilStart) return Promise.resolve();
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			// Never finish before `running` is set: with nothing to wait on (paused, nothing waiting) the body
			// would run to its end at once, clear `running` first, and leave it set for good (no more ticks).
			await Promise.resolve();
			try {
				do {
					this.again = false;
					if (this.data.paused || this.stopped) break;
					for (const r of await this.orderedWaiting()) {
						if (this.data.paused || this.stopped) break;
						try {
							await this.step(r);
						} catch (err) {
							this.log(`${r.id}: ${(err as Error).message}`);
						}
					}
					if (this.host.helperHandoff) {
						for (const r of this.data.messages.filter(
							(m) => m.state === "delivered" && !m.replyId && !m.homeHandoff && !m.peer && !noTurn(m),
						)) {
							if (this.data.paused || this.stopped) break;
							try {
								await this.handoffToHome(r, this.host.helperHandoff);
							} catch {
								this.log(`${r.id}: HOME handoff held`);
							}
						}
					}
					for (const r of this.data.messages.filter((m) => m.peerReceipt === "pending")) {
						try {
							if (await settlePeerReceipt(r, this.host)) this.save();
						} catch (err) {
							this.log(`${r.id}: receipt pending (${(err as Error).message})`);
						}
					}
					// role-reports: the delivered report requests whose answer isn't checked yet.
					for (const r of this.data.messages.filter(
						(m) => m.kind === "report" && m.state !== "waiting" && m.state !== "failed" && m.report && !m.report.reply,
					)) {
						if (this.stopped) break;
						try {
							await this.checkReport(r);
						} catch (err) {
							this.log(`${r.id}: ${(err as Error).message}`);
						}
					}
				} while (this.again && !this.stopped);
			} finally {
				this.running = null;
			}
		})();
		return this.running;
	}

	/**
	 * role-reports: check a delivered report request's answer once its chat isn't working: final when the
	 * answer has the four headings, when a new user message came after it, when the chat has stayed idle
	 * REPORT_SETTLE_MS without them, or REPORT_GIVE_UP_MS after delivery. Only the result is kept.
	 */
	private async checkReport(r: RoleMessageRecord): Promise<void> {
		const info = r.report;
		if (!info || info.reply || !r.target) return;
		const now = this.now();
		const late = now - (r.deliveredAt ?? r.at) > REPORT_GIVE_UP_MS;
		const state = existsSync(r.target) ? this.host.chatState(r.target) : "closed";
		if (state === "working" && !late) {
			this.reportIdle.delete(r.id);
			return;
		}
		const scan = await reportReplyIn(r.target, r.scanFrom ?? 0, r.id);
		let final = late || scan.ended || scan.headings;
		if (!final) {
			const idle = this.reportIdle.get(r.id) ?? now;
			this.reportIdle.set(r.id, idle);
			final = now - idle >= REPORT_SETTLE_MS;
		}
		if (!final) return;
		this.reportIdle.delete(r.id);
		info.reply = {
			at: now,
			answered: scan.answered,
			headings: scan.headings,
			missing: scan.missing,
			chars: scan.chars,
		};
		if (scan.answered) r.state = "replied";
		this.save();
		const how = !scan.answered
			? "no answer"
			: scan.headings
				? "answered with the four headings"
				: `answered without ${scan.missing.join(", ")}`;
		this.log(`${r.id} ${r.to.role}'s report for ${info.date}: ${how} (${scan.chars} chars)`);
	}

	private fail(r: RoleMessageRecord, error: string): void {
		r.state = "failed";
		r.error = error;
		if (r.peer) r.peerReceipt = "pending";
		this.inFlight.delete(r.id);
		this.save();
		this.log(`${r.id} failed: ${error}`);
		this.deliverySettled(r, this.now());
	}

	/** decision-records (Ops #711): the host keeps a sent message's arrival or failure; that never stops a delivery. */
	private deliverySettled(r: RoleMessageRecord, at: number): void {
		if (r.peer || r.kind === "report") return;
		try {
			this.host.deliverySettled?.(r, at);
		} catch (err) {
			this.log(`${r.id}: couldn't keep its delivery record (${(err as Error).message})`);
		}
	}

	/** Where a message goes: the reply's asking chat (if still there and not a finished task's), else
	 *  the receiving role's home chat. */
	private async route(r: RoleMessageRecord): Promise<{ file: string; label: string } | { error: string }> {
		if (r.peer) return r.target ? { file: r.target, label: `task #${r.peer.toTask}` } : { error: "undelivered:moved" };
		if (r.kind === "reply" && r.replyTo) {
			const asked = this.byId(r.replyTo)?.from;
			if (asked?.file && existsSync(asked.file) && !(await taskChatFinished(asked.file))) {
				return { file: asked.file, label: asked.chat };
			}
		}
		const role = this.host.roles().find((x) => x.id === r.to.role);
		if (!role) return { error: `the role ${r.to.role} is gone` };
		if (!role.homeChat) return { error: `${r.to.role} has no home chat` };
		if (!existsSync(role.homeChat)) return { error: `${r.to.role}'s home chat transcript is missing` };
		return { file: role.homeChat, label: "home chat" };
	}

	private async handoffToHome(
		r: RoleMessageRecord,
		port: NonNullable<RoleMessageHost["helperHandoff"]>,
	): Promise<void> {
		if (this.persistenceUncertain || !this.data.messages.includes(r)) return;
		const handoff = await port.select(structuredClone(r));
		if (
			!handoff ||
			handoff.msgId !== r.id ||
			handoff.role !== r.to.role ||
			r.homeHandoff ||
			this.stopped ||
			this.data.paused ||
			this.host.chatState(handoff.file) === "working" ||
			!port.current(r, handoff)
		)
			return;
		const text = roleMessageText(r, { ownerAnswer: !!this.ownerAnswerOf(r.id) });
		const intent = { file: handoff.file, epoch: handoff.epoch, leaseId: handoff.leaseId, hash: sha1(text) };
		r.homeHandoff = intent;
		if (!this.save()) return;
		const current = () =>
			!this.stopped &&
			!this.data.paused &&
			!this.persistenceUncertain &&
			r.homeHandoff === intent &&
			port.current(r, handoff);
		// Unknown acceptance holds the original reservation. Only a definite busy refusal can clear it.
		const result = await port.dispatch(handoff.file, { current, compose: () => (current() ? text : undefined) });
		if (!result.ok && result.busy && r.homeHandoff === intent) {
			delete r.homeHandoff;
			this.save();
		}
	}

	private async step(
		r: RoleMessageRecord,
		delivery: Pick<RoleMessageHost, "deliver" | "note"> = this.host,
		resumeFile?: string,
	): Promise<void> {
		if (this.unconfirmedAdmissions.has(r.id)) return;
		const now = this.now();
		// Held while paused doesn't count: a held message gets a fresh day from the resume.
		if (!r.peer && now - Math.max(r.at, this.data.resumedAt ?? 0) > ROLE_MESSAGE_GIVE_UP_MS) {
			this.fail(r, r.error ? `not delivered within a day (last error: ${r.error})` : "not delivered within a day");
			return;
		}
		if (r.nextTryAt && now < r.nextTryAt) return;
		const text = roleMessageText(r, { ownerAnswer: !!this.ownerAnswerOf(r.id) });
		if (!r.peer && (!r.target || !existsSync(r.target))) {
			const route = await this.route(r);
			if ("error" in route) {
				this.fail(r, route.error);
				return;
			}
			let size = 0;
			try {
				size = statSync(route.file).size;
			} catch {
				size = 0;
			}
			r.target = route.file;
			r.targetChat = route.label;
			r.scanFrom = size;
			r.hash = sha1(text);
			this.inFlight.delete(r.id);
			this.save();
		}
		const target = r.target;
		if (!target) {
			this.fail(r, "undelivered:moved");
			return;
		}
		if (resumeFile && !samePath(target, resumeFile)) return; // a route changed while reopening
		if (await transcriptHasRoleMessage(target, r.scanFrom ?? 0, r.id)) {
			// Answered while on its way (the chat took it and replied before this look): "replied".
			r.state = r.replyId ? "replied" : "delivered";
			r.deliveredAt = now;
			delete r.nextTryAt;
			this.inFlight.delete(r.id);
			this.save();
			this.log(
				`${r.id} delivered to ${r.to.role} (${r.targetChat ?? "?"})${noTurn(r) ? ", added without a turn" : ""}`,
			);
			this.deliverySettled(r, now);
			return;
		}
		const state = this.host.chatState(target);
		const peer = r.peer ? await peerDeliveryGate(r, this.host, now, this.data.resumedAt ?? 0, state) : undefined;
		if (peer?.action === "failed") {
			this.fail(r, peer.reason!);
			return;
		}
		if (peer?.action === "defer") return;
		// CI must start its own app turn, never inherit a running owner's Telegram attribution.
		// A carry-on is also an existing turn: leave the alert in the outbox until it settles.
		// script-notice (Ops #782): a script's request likewise.
		if (needsOwnTurn(r) && (state === "working" || resumeFile)) return;
		const flight = this.inFlight.get(r.id);
		if (flight) {
			// It got in: it lands when the chat takes it (after its running turn).
			if (state === "working") {
				delete flight.idleSince;
				return;
			}
			flight.idleSince ??= now;
			if (now - flight.idleSince < SETTLE_MS) return;
			this.inFlight.delete(r.id); // the chat went idle without it: send it again
			this.log(`${r.id} got in but never landed; sending again`);
		}
		// Working chats accept follow-ups/notes now; the host lands them only at a safe boundary.
		// Keep the inFlight + transcript proof above: an admission is not a delivery.
		if (r.sends >= MAX_SENDS) {
			this.fail(r, `sent ${r.sends} times but it never landed in the chat`);
			return;
		}
		// An FYI starts no turn: it is added to the chat and read with its next message. queue-paused: so is
		// anything for a task's chat the owner paused; the chat reads it once the pause is lifted.
		const paused = !r.peer && !noTurn(r) && (await taskChatPaused(target));
		if (this.host.helperDelivery && !resumeFile && !r.peer && !paused && !noTurn(r)) {
			const selected = await this.host.helperDelivery(structuredClone(r), target);
			if (selected.kind === "defer") return;
			if (selected.kind === "helper-accepted") {
				if (recordHelperDelivery(r, selected, this.now())) {
					this.inFlight.delete(r.id);
					if (this.save()) this.deliverySettled(r, r.deliveredAt!);
				}
				// Invalid or superseded evidence never falls through to a second delivery.
				return;
			}
		}
		// quiet-turns: a message routed before an update changed its hint line goes in with the new text; the
		// store's hash follows what is sent, so the page still gets its stamp.
		if (r.hash !== sha1(text)) {
			r.hash = sha1(text);
			this.save();
		}
		const res = peer
			? await this.host.peerNote!(target, text, { turn: peer.turn === true, followUp: peer.action === "followup" })
			: noTurn(r) || paused
				? await delivery.note(target, text)
				: await delivery.deliver(target, text);
		if (res.ok && paused)
			this.log(`${r.id} added to ${r.targetChat ?? "?"} without a turn: its task is paused by the owner`);
		if (res.ok) {
			r.sends++;
			delete r.error;
			delete r.nextTryAt;
			this.inFlight.set(r.id, {});
			this.save();
			this.again = true; // look for it soon
			return;
		}
		if (res.busy) return;
		r.attempts++;
		r.error = res.error;
		r.nextTryAt = now + backoffMs(r.attempts);
		this.save();
		this.log(`${r.id} not delivered yet (${res.error}); next try in ${Math.round(backoffMs(r.attempts) / 1000)}s`);
	}
}
