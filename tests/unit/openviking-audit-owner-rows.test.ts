/**
 * `/api/openviking/audit` and the owner's own changes (spec-explorer-writes.md G7): the explorer's edit/delete rows
 * are served to every request (no owner check since Ops #1236), filtered by `?owner_only=true` and `?action=` before
 * `limit`, newest first, among the roles' writes.
 */
import { afterEach, describe, expect, it } from "vitest";
import { NOW } from "./openviking-daemon-fake.js";
import { explorerHarness, type ExplorerHarness } from "./openviking-explorer-harness.js";

const QA_NOTE = "viking://user/qa/memories/cases/c1.md";

let h: ExplorerHarness | null = null;
afterEach(async () => {
	await h?.close();
	h = null;
});

const roleRow = (minutesAgo: number) => ({
	timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
	action: "update",
	source: "lead_direct",
	role: "qa",
	uri: QA_NOTE,
	summary: "qa wrote",
});
const ownerRow = (action: "owner_edit" | "owner_delete", minutesAgo: number, id: string) => ({
	timestamp: new Date(NOW - minutesAgo * 60_000).toISOString(),
	role: "owner",
	source: "owner_explorer",
	action,
	operation_id: id,
	uri: QA_NOTE,
	outcome: "applied",
	undo_of: null,
	before_sha256: null,
	after_sha256: null,
	summary: "owner edited a note: 1 -> 2 bytes",
	diff: null,
	task_id: null,
	session_id: null,
});

/** Newest first: owner delete (1 min), role write (2), owner edit (3), role write (4). */
const start = async () => {
	h = await explorerHarness();
	h.seedChangelog([
		roleRow(4),
		ownerRow("owner_edit", 3, "op-1-0000000a"),
		roleRow(2),
		ownerRow("owner_delete", 1, "op-1-0000000b"),
	]);
	return h;
};

describe("/audit serves the owner's own changes to every request", () => {
	it("plain /audit: owner rows among role writes; owner_only and action filter them", async () => {
		const x = await start();
		const all = await x.call("GET", "/api/openviking/audit?limit=50");
		expect(all.status).toBe(200);
		expect(all.body).not.toHaveProperty("owner_events");
		expect(all.body.events.map((e: any) => e.action)).toEqual([
			"owner_delete",
			"role_memory_write",
			"owner_edit",
			"role_memory_write",
		]);
		const mine = await x.call("GET", "/api/openviking/audit?owner_only=true");
		expect(mine.status).toBe(200);
		expect(mine.body.events.map((e: any) => e.operation_id)).toEqual(["op-1-0000000b", "op-1-0000000a"]);
		const edits = await x.call("GET", "/api/openviking/audit?action=owner_edit");
		expect(edits.body.events.map((e: any) => e.operation_id)).toEqual(["op-1-0000000a"]);
	});

	it("owner_only counts before limit: role writes never push the owner's rows out", async () => {
		const x = await start();
		const one = await x.call("GET", "/api/openviking/audit?owner_only=true&limit=1");
		expect(one.body.events.map((e: any) => e.operation_id)).toEqual(["op-1-0000000b"]);
	});
});
