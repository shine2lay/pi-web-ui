/**
 * The label in a message's header: who or what the message is from.
 * sent-by (Ops #972, #1052): a user message with a recorded sender (`sentBy`, from the Tailscale login)
 * names that person instead of "You", the same for every viewer (Shine 2026-11-20: "instead of "You" it
 * shows the sender correctly"). No recorded sender (older messages, local access, slash commands,
 * code-added cards, unsent bubbles) keeps "You".
 * not-you-notices (Ops; Shine 2026-11-28: "all the queue messages that does not come from should not show
 * "You" or look like my message"): a user message with no recorded sender whose text starts with an app or
 * script head (message-origin.ts) names its source instead ("Scheduled task", "Queue", "System", …).
 */
import { messageOriginOf, type MessageOrigin } from "../../server/message-origin.js";
import type { Translate } from "./i18n";
import type { UiMessage } from "./types";

type LabelledMessage = Pick<UiMessage, "role" | "sentBy"> & Partial<Pick<UiMessage, "content">>;

export function roleLabel(role: string, t: Translate): string {
	switch (role) {
		case "user":
			return t("role.user");
		case "assistant":
			return t("role.assistant");
		case "toolResult":
			return t("role.tool");
		case "bashExecution":
			return t("role.bash");
		case "branchSummary":
			return t("role.branch");
		case "compactionSummary":
			return t("role.compaction");
		default:
			return role;
	}
}

/** The recorded sender of a user message, if any (its login is the label's tooltip). */
export function messageSender(message: LabelledMessage): UiMessage["sentBy"] {
	return message.role === "user" ? message.sentBy : undefined;
}

/** Where a user message nobody typed came from (the app, a script); null: a person's, or not a user message. */
export function machineOriginOf(message: LabelledMessage): MessageOrigin | null {
	if (message.role !== "user" || message.sentBy || !Array.isArray(message.content)) return null;
	const first = message.content.find((b) => b.type === "text") as { text?: unknown } | undefined;
	return typeof first?.text === "string" ? messageOriginOf(first.text) : null;
}

export function messageRoleLabel(message: LabelledMessage, t: Translate): string {
	const origin = machineOriginOf(message);
	if (origin) return t(`origin.${origin}`);
	return messageSender(message)?.name ?? roleLabel(message.role, t);
}
