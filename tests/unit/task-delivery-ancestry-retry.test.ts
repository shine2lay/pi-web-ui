/** Ops #1842: a commit git doesn't have is asked about once per ANCESTRY_RETRY_MS, not on every overview. */
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));

import { ANCESTRY_RETRY_MS, checkCommitAncestor } from "../../server/shared/task-delivery-resolver.js";

beforeEach(() => {
	vi.useFakeTimers();
	execFile.mockReset();
});
afterEach(() => vi.useRealTimers());

const answer = (code: number | null) =>
	execFile.mockImplementationOnce((_cmd, _args, _opts, done: (err: unknown) => void) =>
		queueMicrotask(() => done(code === null ? null : Object.assign(new Error("git"), { code }))),
	);

it("waits before it asks git again about a missing commit, then keeps the answer", async () => {
	const ask = () => checkCommitAncestor("pi-web-ui", "aaaaaaa1", "bbbbbbb1", undefined, true);
	answer(128);
	for (let i = 0; i < 50; i++) {
		expect(ask()).toBe(false);
		await Promise.resolve();
	}
	expect(execFile).toHaveBeenCalledTimes(1);
	vi.advanceTimersByTime(ANCESTRY_RETRY_MS);
	answer(null); // the commit is there now
	ask();
	await Promise.resolve();
	expect(ask()).toBe(true);
	vi.advanceTimersByTime(ANCESTRY_RETRY_MS * 2);
	expect(ask()).toBe(true);
	expect(execFile).toHaveBeenCalledTimes(2);
});
