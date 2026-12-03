/**
 * default-fold: the messages that show as one closed row until clicked, wherever they are in a chat, and the
 * line that row reads. Pure; display only (the transcript and what the model reads don't change).
 *  - queue: the queue's reports (queue-report-fold.ts, Ops #267);
 *  - terminal-done (not-you-notices; Shine 2026-11-28: "this plugin terminal-bash-done also should be
 *    collapsed, i dont care for it"): the app's note that a background terminal command finished
 *    (agent-service.ts, customType "terminal-bash-done"); its row reads the note's first line.
 */
import { queueReportFold } from "./queue-report-fold";
import type { UiMessage } from "./types";

export const TERMINAL_DONE_TYPE = "terminal-bash-done";

export interface DefaultFold {
	kind: "queue" | "terminal-done";
	line: string;
}

type Foldable = Pick<UiMessage, "role" | "customType" | "content">;

function firstLine(m: Foldable): string {
	const block = Array.isArray(m.content) ? m.content.find((b) => b.type === "text") : undefined;
	const text = (block as { text?: unknown } | undefined)?.text;
	if (typeof text !== "string") return "";
	return (text.split("\n").find((l) => l.trim()) ?? "").replace(/\s+/g, " ").trim();
}

/** The closed row of `m` when it folds by default; null: shown as before. */
export function defaultFoldLine(m: Foldable): DefaultFold | null {
	if (m.role === "custom" && m.customType === TERMINAL_DONE_TYPE) return { kind: "terminal-done", line: firstLine(m) };
	const queue = queueReportFold(m);
	return queue === null ? null : { kind: "queue", line: queue };
}
