// §4p (Ops #1206): lead shrink omits old notices with a native context_edit. The readers that use a notice as
// delivery or dedup evidence must still find it, so nothing is delivered again: inbox delivery proof reads the
// chat file, the Board mark reads the raw branch. Both are checked here on a real SDK session after omission.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { BOARD_CUSTOM_TYPE, boardChatState } from "../../server/role-board.js";
import { transcriptHasRoleMessage } from "../../server/role-message-transcript.js";

const dirs: string[] = [];
afterEach(() => {
	for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function homeWithOmittedNotices() {
	const dir = mkdtempSync(join(tmpdir(), "notice-omission-"));
	dirs.push(dir);
	const sm = SessionManager.create(dir, dir);
	sm.appendMessage({ role: "user", content: "old request", timestamp: 1 });
	const rm = sm.appendCustomMessageEntry("role-message", "[Role message rm-0a1b2c3d from backend] hello", true);
	const board = sm.appendCustomMessageEntry(BOARD_CUSTOM_TYPE, "[Board] 1 new post", true, {
		v: 1,
		epoch: "e1",
		upTo: 7,
		open: ["bp-00000001"],
	});
	sm.appendMessage({ role: "user", content: "current request", timestamp: 2 });
	for (const id of [rm, board]) sm.appendContextEdit(id, null);
	const file = sm.getSessionFile()!;
	return { file, rm, board, reopened: SessionManager.open(file, dir) };
}

describe("notice readers after a context_edit omission", () => {
	it("the model no longer sees the omitted notices", () => {
		const h = homeWithOmittedNotices();
		const visible = h.reopened.buildSessionProjection().entries.filter((e) => e.messages.length > 0);
		expect(visible.map((e) => e.sourceEntry.id)).not.toContain(h.rm);
		expect(visible.map((e) => e.sourceEntry.id)).not.toContain(h.board);
	});

	it("inbox delivery proof still finds the omitted role message in the chat file", async () => {
		const h = homeWithOmittedNotices();
		expect(await transcriptHasRoleMessage(h.file, 0, "rm-0a1b2c3d")).toBe(true);
		expect(await transcriptHasRoleMessage(h.file, 0, "rm-ffffffff")).toBe(false);
	});

	it("the Board mark is still read from the omitted note on the raw branch", () => {
		const h = homeWithOmittedNotices();
		expect(boardChatState(h.reopened.getBranch()).mark).toMatchObject({ epoch: "e1", upTo: 7, open: ["bp-00000001"] });
	});
});
