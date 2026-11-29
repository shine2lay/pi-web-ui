/**
 * not-you-notices (Ops; Shine 2026-11-28, Ops home): "all the queue messages that does not come from should
 * not show "You" or look like my message `[Scheduled task OV follow-up`" and "this plugin terminal-bash-done
 * also should be collapsed, i dont care for it".
 * A user message the app or a script wrote reads its source, not "You"; a person's message keeps its label;
 * terminal-bash-done notes fold by default.
 */
import { describe, expect, it } from "vitest";
import { messageOriginOf, messageSourceOf } from "../../server/message-origin.js";
import { starterOf } from "../../server/quiet-turns.js";
import { defaultFoldLine } from "../../web/src/default-fold.js";
import type { Translate } from "../../web/src/i18n.js";
import { machineOriginOf, messageRoleLabel } from "../../web/src/message-role-label.js";
import type { UiMessage } from "../../web/src/types.js";

const t = ((key: string) => `<${key}>`) as Translate;
const said = (text: string, extra: Partial<UiMessage> = {}) =>
	({ role: "user", content: [{ type: "text", text }], ...extra }) as Pick<UiMessage, "role" | "sentBy" | "content">;

const CASES: Array<[string, string]> = [
	["[Scheduled task OV follow-up] check the queue", "scheduled"],
	["[定时任务 晨报] 检查", "scheduled"],
	["[Queue] Task #1: Tidy the notes\n\nThe user planned this task with you and approved the plan.", "queue"],
	["[Role message rm-0000abcd from temper (Temper), sent from its home chat · request]\nhi", "role"],
	['[Unanswered from attempt 2 — reply with message_role kind "reply", replyTo "rm-0000abcd"]\nhi', "role"],
	["An unanswered role message needs attention: rm-0000abcd; attempts: 3. It remains open.", "role"],
	["[Board] 2 new posts", "board"],
	["[Board order bp-0000abcd from coo · do the thing]\ntext", "board"],
	["(System: the command you ran in the background in terminal t1 has finished (exit code 0): npm test)", "system"],
	["（系统提醒：终端已结束）", "system"],
	["[Stall check] task #3 has not moved", "stall"],
	["pi-web-ui restarted at 10:42 (deploy). You were in the middle of a step; carry on.", "restart"],
];

describe("messageOriginOf: where an app- or script-written message comes from", () => {
	it.each(CASES)("%s -> %s", (text, origin) => {
		expect(messageOriginOf(text)).toBe(origin);
	});
	it("typed text, or a prefix later in the text, has no origin", () => {
		expect(messageOriginOf("please check the deploy log")).toBeNull();
		expect(messageOriginOf("what does [Queue] mean?")).toBeNull();
		expect(messageOriginOf("[Boardwalk] notes")).toBeNull();
		expect(messageOriginOf("")).toBeNull();
	});
	it("quiet-turns reads the same list: its starter kinds are unchanged", () => {
		expect(messageSourceOf("[Board order bp-0000abcd from coo · x]")).toBe("board-order");
		expect(starterOf({ role: "user", text: "[Scheduled task x] go" })).toEqual({ kind: "scheduled" });
		expect(starterOf({ role: "user", text: "[定时任务 x] go" })).toEqual({ kind: "scheduled" });
		expect(starterOf({ role: "user", text: "[Board order bp-0000abcd from coo · x]" })).toEqual({
			kind: "board-order",
		});
		expect(starterOf({ role: "user", text: "(System: x)" })).toBe("neutral");
		expect(starterOf({ role: "user", text: "[Queue] Task #1 (x) is done in its chat now" })).toEqual({
			kind: "queue-wake",
		});
		expect(starterOf({ role: "user", text: "[Queue] Task #1: plan" })).toBe("visible");
		// kept as before: an unanswered retry, a restart notice and a [Board] note start a visible turn.
		expect(starterOf({ role: "user", text: "[Unanswered from attempt 2 — reply]\nhi" })).toBe("visible");
		expect(starterOf({ role: "user", text: "pi-web-ui restarted at 10:42 (x)." })).toBe("visible");
		expect(starterOf({ role: "user", text: "hello" })).toBe("visible");
	});
});

describe("the header label of an app-written user message", () => {
	const LABEL: Record<string, string> = {
		scheduled: "<origin.scheduled>",
		queue: "<origin.queue>",
		role: "<origin.role>",
		board: "<origin.board>",
		system: "<origin.system>",
		stall: "<origin.stall>",
		restart: "<origin.restart>",
	};
	it.each(CASES)("%s reads its source, not You", (text, origin) => {
		expect(messageRoleLabel(said(text), t)).toBe(LABEL[origin]);
		expect(machineOriginOf(said(text))).toBe(origin);
	});
	it("a message with a recorded sender keeps the person, even with a prefix-looking text", () => {
		const m = said("[Scheduled task x] I typed this myself", { sentBy: { name: "Wai", login: "w@x" } });
		expect(messageRoleLabel(m, t)).toBe("Wai");
		expect(machineOriginOf(m)).toBeNull();
	});
	it("the owner's typed text keeps You", () => {
		expect(messageRoleLabel(said("please check the deploy log"), t)).toBe("<role.user>");
		expect(machineOriginOf(said("please check the deploy log"))).toBeNull();
	});
	it("other roles keep their label", () => {
		const a = { role: "assistant", content: [{ type: "text", text: "[Queue] x" }] } as Pick<
			UiMessage,
			"role" | "sentBy" | "content"
		>;
		expect(messageRoleLabel(a, t)).toBe("<role.assistant>");
		expect(machineOriginOf(a)).toBeNull();
	});
});

describe("terminal-bash-done notes fold by default", () => {
	const note = {
		role: "custom",
		customType: "terminal-bash-done",
		content: [
			{
				type: "text",
				text: "(System: the command you ran in the background in terminal t2 has finished (exit code 0): npm run build\nLast output:\nok)",
			},
		],
	} as Pick<UiMessage, "role" | "customType" | "content">;
	it("is folded, its row shows the first line", () => {
		expect(defaultFoldLine(note)).toEqual({
			kind: "terminal-done",
			line: "(System: the command you ran in the background in terminal t2 has finished (exit code 0): npm run build",
		});
	});
	it("queue reports still fold as Queue; the owner's message and other plugin notes don't fold", () => {
		expect(
			defaultFoldLine({ role: "user", content: [{ type: "text", text: "[Queue] Task #2 (x) is on hold" }] }),
		).toEqual({
			kind: "queue",
			line: "Task #2 (x) is on hold",
		});
		expect(defaultFoldLine({ role: "user", content: [{ type: "text", text: "hello" }] })).toBeNull();
		expect(
			defaultFoldLine({ role: "custom", customType: "terminal-idle", content: [{ type: "text", text: "x" }] }),
		).toBeNull();
	});
});
