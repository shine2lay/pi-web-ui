// ---------------------------------------------------------------------------
// role-message-tool.ts — message_role: a role chat messages another role (role-messages.ts)
// ---------------------------------------------------------------------------
// Registered in every pi-engine chat; pi-identity offers it only in chats that have a role (its
// role-only tools), and this tool refuses a chat without one, and helper chats (subagents). The sender
// is the calling chat's role as the server knows it — the model only says to whom, what kind and what.
// ---------------------------------------------------------------------------

import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { MESSAGE_ROLE_TOOL_NAME } from "./tool-manager.js";
import {
	ROLE_MESSAGE_TEXT_MAX,
	SAME_TEXT_ROLES,
	SAME_TEXT_WINDOW_MS,
	type RoleMessages,
	type RoleMessageSender,
	type RoleMessageSendInput,
} from "./role-messages.js";
import { AI_READER_POINTER, BOARD_ROUTING_RULE } from "./board-tool.js";
import type { RoleMessageGuardHost } from "./role-message-guard-host.js";
import { ROLE_MESSAGE_POLICY } from "./role-message-limits.js";
import { CONFIRM_NEW_TAG_DESCRIPTION } from "./shared/task-tag-governance.js";
import { proofCheckChatId, proofCheckOutgoing, type ProofCheckGate } from "./proof-check-messages.js";

/** board (task #76): what message_role's result adds when the same text went to several roles. */
export function sameTextHint(roles: readonly string[]): string {
	if (roles.length < SAME_TEXT_ROLES) return "";
	return `\nThe same text went to ${roles.length} roles in the last ${Math.round(SAME_TEXT_WINDOW_MS / 60_000)} minutes (${roles.join(", ")}): to tell several roles the same general info, post it once on the board instead (board, action post, kind news).`;
}

export { MESSAGE_ROLE_TOOL_NAME };
import { homeInboxApprovalsUnavailable, homeInboxReply, homeInboxStarted } from "./inbox-home-host.js";

/** Implemented by ClientSession (the chat this runtime belongs to). */
export interface MessageRoleHost {
	/** The sending chat as the server knows it; a string = why it can't send. */
	sender(): RoleMessageSender | string;
	/** Trusted bound-helper route, resolved from server session metadata; never ordinary-send fallback. */
	helperReply?(
		sender: RoleMessageSender,
	):
		| ((
				input: RoleMessageSendInput,
				callId: string,
		  ) => Promise<import("./role-message-guard-host.js").RoleMessageGuardSendResult>)
		| undefined;
	/** The server's role message service (absent: not wired). */
	service(): RoleMessages | undefined;
	/** role-message-ladder: the approval ladder (absent: native selected free-chain rule). */
	guard?(): RoleMessageGuardHost | undefined;
	/** Ops #1073: proof-check on QA's messages (absent: a QA chat's message is held). */
	proofCheck?(): ProofCheckGate | undefined;
}

export function makeMessageRoleTool(host: MessageRoleHost): ToolDefinition {
	return defineTool({
		name: MESSAGE_ROLE_TOOL_NAME,
		label: "Message another role",
		description:
			"Message a role (question/request/fyi/reply via replyTo); delivered after its turn (fyi waits, others wake; answers arrive later; no secrets). " +
			`${BOARD_ROUTING_RULE} ` +
			`Rate cap: ${ROLE_MESSAGE_POLICY.ordinary.acceptedPerOrigin} messages per rolling hour (Ops/Temper hourly-exempt). ` +
			`Chain 1 to ${ROLE_MESSAGE_POLICY.depth.unapprovedThrough} free; ${ROLE_MESSAGE_POLICY.depth.unapprovedThrough + 1} to ${ROLE_MESSAGE_POLICY.depth.lowerThrough} lead/COO grant; ${ROLE_MESSAGE_POLICY.depth.ownerFrom} or more Owner (use approval).`,
		promptSnippet: "message another role (question/request/fyi/reply); answers arrive later",
		parameters: Type.Object({
			to: Type.Optional(
				Type.String({ description: "The receiving role's id (from the roles list in your role section)." }),
			),
			kind: Type.Optional(
				Type.String({
					description:
						'"question" (you need an answer), "request" (you ask it to do work in its area), "fyi" (no answer needed) or "reply" (your one answer to a question or request you got).',
				}),
			),
			text: Type.Optional(
				Type.String({
					description: `The message, self-contained: what you need or what changed, with paths and ids; at most ${ROLE_MESSAGE_TEXT_MAX} characters. No secrets. ${AI_READER_POINTER}`,
				}),
			),
			replyTo: Type.Optional(
				Type.String({
					description: 'kind "reply" only: the id of the message you answer (rm-…, from its first line).',
				}),
			),
			initiative: Type.Optional(
				Type.String({
					description:
						'Optional: the initiative it belongs to, a short id (lowercase letters, digits, dashes; at most 60; like "team-in-temper"). A reply without one keeps its original\'s.',
				}),
			),
			tags: Type.Optional(
				Type.Array(Type.String(), {
					description:
						'Optional: tag slugs for grouping related work across roles (1-16 items, lowercase letters, digits, dashes; at most 60 chars each, e.g. ["roles-rework", "glanceability"]). A reply without tags inherits the original message\'s tags; a new message from a queued task without tags gets its task\'s project and tags; pass [] to clear. Old duplicate tags are rewritten to their canonical tag; a new tag that looks like an existing one is refused (see confirmNewTag).',
				}),
			),
			confirmNewTag: Type.Optional(Type.Boolean({ description: CONFIRM_NEW_TAG_DESCRIPTION })),
			grant: Type.Optional(
				Type.String({
					description:
						"Only when the tool asks for it: the grant id to use (a single matching grant is used by itself).",
				}),
			),
			approval: Type.Optional(
				Type.Object(
					{
						action: Type.String({
							description: '"request" (ask for a grant), "status" (one request) or "decide" (you are the approver).',
						}),
						requestId: Type.Optional(Type.String({ description: "status/decide: the request id (cr-…)." })),
						generation: Type.Optional(Type.String({ description: 'status/decide: its generation (default "1").' })),
						choice: Type.Optional(
							Type.String({
								description:
									'decide: "deny", "one_send", "requested_quantity", or "escalate_owner" (pass it to the owner, once).',
							}),
						),
						reason: Type.Optional(Type.String({ description: "decide: why, in one sentence." })),
						recipients: Type.Optional(
							Type.Array(Type.String(), { description: "request: the role ids you need to message." }),
						),
						participants: Type.Optional(
							Type.Array(Type.String(), {
								description: "request: other roles that may send in this chain under the grant.",
							}),
						),
						quantity: Type.Optional(
							Type.Integer({
								minimum: 1,
								maximum: ROLE_MESSAGE_POLICY.grant.maximumBusinessSends,
								description: `request: sends needed, 1 to ${ROLE_MESSAGE_POLICY.grant.maximumBusinessSends} (capped at message ${ROLE_MESSAGE_POLICY.depth.lowerThrough} for the authorised lead/COO); exact remainder, no clamping.`,
							}),
						),
						context: Type.Optional(
							Type.Object(
								{},
								{
									additionalProperties: true,
									description:
										"request: goal, progressAndChanges, whyNeeded, nextStepAndOutcome, timeCostRisk, exactCommunicationAuthority (strings); priorDecisions, declaredClaims (lists); outstandingQuestions (1+), optionsAndTradeoffs (2+), safetyScopeAndHolds (1+) (lists). All needed; at most 16 KB.",
								},
							),
						),
					},
					{
						description: `Approvals for messages ${ROLE_MESSAGE_POLICY.depth.unapprovedThrough + 1} and above in one chain. With it, to/kind/text aren't needed.`,
					},
				),
			),
		}),
		execute: async (_id, p, _signal, _onUpdate, _ctx) => {
			if (homeInboxApprovalsUnavailable() && (p.approval !== undefined || p.grant !== undefined))
				throw new Error("Temporary native baseline: advanced message approvals remain unavailable");
			const service = host.service();
			if (!service) throw new Error("Role messages aren't available in this app.");
			const sender = host.sender();
			if (typeof sender === "string") {
				service.noteRefused(undefined, p.to, p.kind, sender);
				throw new Error(sender);
			}
			const helperReply = host.helperReply?.(sender);
			if (helperReply && p.approval) throw new Error("E_RPI_ARG_DENIED");
			const guard = host.guard?.();
			if (p.approval) {
				if (!guard || guard.state.status !== "ready") {
					const why = `Approvals are unavailable right now (the ladder is off); messages ${ROLE_MESSAGE_POLICY.depth.unapprovedThrough + 1} and above can't be sent. Ask the owner how to go on.`;
					service.noteRefused(sender, p.to, "approval", why);
					throw new Error(why);
				}
				const out = await guard.approval(sender, p.approval, _id);
				if (!out.ok) {
					service.noteRefused(sender, p.to, "approval", out.text);
					throw new Error(out.text);
				}
				return { content: [{ type: "text", text: out.text }], details: out.details ?? {} };
			}
			// Ops #1073: a QA chat's text goes out only as proof-check allows (the stamp may be appended).
			let outgoing = p.text;
			if (typeof outgoing === "string" && outgoing.trim()) {
				const judged = await proofCheckOutgoing(host.proofCheck?.(), sender.role, {
					text: outgoing,
					surface: "message_role",
					chat: proofCheckChatId(sender.file),
					maxChars: ROLE_MESSAGE_TEXT_MAX,
				});
				if (!judged.ok) {
					service.noteRefused(sender, p.to, p.kind, judged.error.split("\n")[0]);
					throw new Error(judged.error);
				}
				outgoing = judged.text;
			}
			const input = {
				to: p.to,
				kind: p.kind,
				text: outgoing,
				replyTo: p.replyTo,
				initiative: p.initiative,
				...(p.tags !== undefined ? { tags: p.tags } : {}),
				...(p.confirmNewTag !== undefined ? { confirmNewTag: p.confirmNewTag } : {}),
			};
			if (!helperReply) await homeInboxStarted(); // Wait for the native HOME cutover after restart.
			const inbox = helperReply
				? await helperReply(p as RoleMessageSendInput, _id)
				: await homeInboxReply(sender, { ...input, grant: p.grant } as RoleMessageSendInput, _id);
			const res =
				inbox ?? (guard ? await guard.send(sender, { ...input, grant: p.grant }, _id) : service.send(sender, input));
			if (!res.ok) {
				service.noteRefused(sender, p.to, p.kind, res.error);
				const need = (res as { approvalRequired?: { hop: number; tier: "lower" | "owner"; approver: string } })
					.approvalRequired;
				if (need)
					return { content: [{ type: "text", text: res.error }], details: { state: "approval_required", ...need } };
				throw new Error(res.error);
			}
			const r = res.record;
			const sameText = sameTextHint(service.sameTextRecipients(sender.role, r.text));
			const answerComes =
				r.kind === "question" || r.kind === "request"
					? " The answer comes back to this chat as a new message: don't wait for it, carry on."
					: "";
			const text = res.paused
				? `Held ${r.id} (${r.kind} to ${r.to.role}): the owner has paused role messages. It is delivered once they are resumed.${answerComes}`
				: r.kind === "fyi"
					? `Sent ${r.id} (fyi to ${r.to.role}). It's added to ${res.targetChat} without starting a turn; that chat reads it with its next message.`
					: `Sent ${r.id} (${r.kind} to ${r.to.role}). It arrives in ${res.targetChat} after any running turn there.${answerComes}`;
			return {
				content: [{ type: "text", text: text + sameText }],
				details: {
					id: r.id,
					to: r.to.role,
					kind: r.kind,
					chain: r.chain,
					state: res.paused ? "held" : "waiting",
					...(r.initiative ? { initiative: r.initiative } : {}),
					...(r.tags?.length ? { tags: r.tags } : {}),
				},
			};
		},
	});
}
