/** Ops #1842: ordering the waiting role messages runs every 3 s; it must read nothing when there is nothing to order,
 *  and each queue chat once however many of its tasks' chats sent a message. */
import { beforeEach, expect, it, vi } from "vitest";

const reads = vi.hoisted(() => [] as string[]);
const sources = vi.hoisted(() => ({ rows: [] as { from: { file: string } }[] }));
vi.mock("../../server/role-messages.js", async (original) => ({
	...(await original<typeof import("../../server/role-messages.js")>()),
	queueEntriesOf: async (file: string) => {
		reads.push(file);
		return [];
	},
}));
vi.mock("../../server/own-task.js", () => ({
	ownTaskOf: () => ({ id: 1, done: false, held: false, queueChat: "/queue.jsonl" }),
}));
vi.mock("../../server/inbox-home-reader.js", async (original) => ({
	...(await original<typeof import("../../server/inbox-home-reader.js")>()),
	readHomeMessages: () => sources.rows,
}));

import { InboxHomeHost } from "../../server/inbox-home-host.js";
import type { InboxRuntimePorts } from "../../server/inbox-runtime.js";
import type { RoleMessageRecord } from "../../server/role-messages.js";

const host = () =>
	new InboxHomeHost(
		{ roleMessagesFile: "/m.json", messages: { registerNativeAdmission: () => {} } } as unknown as InboxRuntimePorts,
		() => [],
		"temporary_native_baseline",
	);
const row = (id: string) => ({ id, to: { role: "x" }, from: { file: `/${id}.jsonl` } }) as unknown as RoleMessageRecord;

beforeEach(() => {
	reads.length = 0;
	sources.rows = Array.from({ length: 40 }, (_, i) => ({ from: { file: `/sender-${i}.jsonl` } }));
});

it("reads nothing for no or one waiting message", async () => {
	const h = host();
	const one = [row("a")];
	expect(await h.orderWaiting([])).toEqual([]);
	expect(await h.orderWaiting(one)).toEqual(one);
	expect(reads).toEqual([]);
});

it("reads a queue chat shared by 40 senders once per refresh", async () => {
	const h = host();
	const rows = [row("a"), row("b")];
	expect(await h.orderWaiting(rows)).toEqual(rows);
	expect(reads.filter((f) => f === "/queue.jsonl")).toHaveLength(1);
	expect(reads).toHaveLength(41);
	await h.orderWaiting(rows); // the next tick looks again: nothing is kept over from the last one
	expect(reads.filter((f) => f === "/queue.jsonl")).toHaveLength(2);
});
