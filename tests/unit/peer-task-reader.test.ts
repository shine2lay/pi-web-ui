/**
 * peer-task-reader (QA256 F1): a waiting peer note asks for its target task on every delivery step. The reader
 * parsed the whole home chat file on the web thread each time (a 308 MB file on 2026-11-28: over half of the main
 * thread's samples, and one full collection every 3 s). It now goes through the one incremental queue reader.
 *
 * Call counts and byte counts only, no wall clock.
 */
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const wholeFileReads: string[] = [];
vi.mock("node:fs", async (original) => {
	const real = await original<typeof import("node:fs")>();
	return {
		...real,
		readFileSync: ((file: unknown, ...rest: unknown[]) => {
			if (typeof file === "string" && file.endsWith("home.jsonl")) wholeFileReads.push(file);
			return (real.readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
		}) as typeof real.readFileSync,
	};
});
const { readPeerTask } = await import("../../server/peer-note-runtime.js");
const { forgetAllQueueEntries, queueEntriesReadStats } = await import("../../server/queue-entries-tail.js");

const q = (op: Record<string, unknown>) =>
	JSON.stringify({ type: "custom", customType: "queue", data: { v: 1, ...op } });
const header = JSON.stringify({ type: "session", version: 3, id: "home-1", timestamp: "t", cwd: "/" });
const filler = JSON.stringify({ type: "message", message: { role: "user", content: "x".repeat(4000) } });

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "peer-task-reader-"));
	wholeFileReads.length = 0;
	forgetAllQueueEntries();
});
afterEach(() => {
	forgetAllQueueEntries();
	rmSync(dir, { recursive: true, force: true });
});

it("asking for a peer task again reads no bytes of an unchanged home chat, and never the whole file at once", async () => {
	const home = join(dir, "home.jsonl");
	const lines = [
		header,
		q({ op: "run", queueId: "home-1", ts: 1 }),
		q({ op: "add", id: 7, plan: { title: "t" }, ts: 2 }),
	];
	for (let i = 0; i < 200; i++) lines.push(filler);
	writeFileSync(home, `${lines.join("\n")}\n`);

	const first = await readPeerTask(home, 7);
	expect(first).toMatchObject({ id: 7, queue: home });
	const afterFirst = queueEntriesReadStats.bytes;
	expect(afterFirst).toBeGreaterThan(800_000);

	for (let i = 0; i < 5; i++) expect(await readPeerTask(home, 7)).toMatchObject({ id: 7 });
	expect(queueEntriesReadStats.bytes).toBe(afterFirst);

	// A later queue entry is still seen, for the price of the new bytes only.
	const more = `${q({ op: "add", id: 8, plan: { title: "u" }, ts: 3 })}\n`;
	appendFileSync(home, more);
	expect(await readPeerTask(home, 8)).toMatchObject({ id: 8 });
	expect(queueEntriesReadStats.bytes - afterFirst).toBe(Buffer.byteLength(more));
	expect(wholeFileReads).toEqual([]);
});

it("a task that is not there, and a home chat that is gone, both answer null", async () => {
	const home = join(dir, "home.jsonl");
	writeFileSync(home, `${[header, q({ op: "run", queueId: "home-1", ts: 1 })].join("\n")}\n`);
	expect(await readPeerTask(home, 99)).toBeNull();
	expect(await readPeerTask(join(dir, "gone", "home.jsonl"), 1)).toBeNull();
});
