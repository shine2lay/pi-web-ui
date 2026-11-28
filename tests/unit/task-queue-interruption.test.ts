import { userInfo } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { apply } from "../../server/task-queue-apply.js";
import { replayState } from "../../server/task-queue-replay.js";
import { PI_QUEUE_READERS_KEY } from "../../server/pi-queue-readers.js";
import type { State } from "../../server/task-queue-fields.js";

const pkg = process.env.PI_QUEUE_PKG ?? join(userInfo().homedir, "projects", "pi-queue");
const { replay } = await import(/* @vite-ignore */ pathToFileURL(join(pkg, "queue-ops.ts")).href);
const plan = { title: "Replay", goal: "g", doneWhen: "d", decided: "d", steps: "s", verify: "v", mustNot: "m" };
const interrupt = { v: 1, op: "interrupt", id: 1, event: "abort:session:turn", ts: 100 };
const base = [
	{ v: 1, op: "add", id: 1, plan, ts: 1 },
	{ v: 1, op: "start", id: 1, lane: true, ts: 2 },
];
function compare(ops: object[]) {
	const s: State = { tasks: [], running: false, autoApprove: false, autoStart: false, lanes: 3 };
	for (const op of ops) apply(s, op);
	const canonical = replay(ops.map((data) => ({ type: "custom", customType: "queue", data })));
	const project = (t: any) => ({
		status: t.status,
		wait: t.wait,
		lastInterruption: t.lastInterruption,
		pendingContinuation: t.pendingContinuation,
		question: t.question,
		card: t.card,
		startedAt: t.startedAt,
	});
	expect(project(s.tasks[0])).toEqual(project(canonical.tasks[0]));
	const slots = globalThis as Record<symbol, unknown>,
		previous = slots[PI_QUEUE_READERS_KEY];
	try {
		slots[PI_QUEUE_READERS_KEY] = {
			version: 1,
			replay,
			readWork: () => {
				throw new Error("not used");
			},
		};
		const projected = replayState(
			ops.map((data) => ({ type: "custom", customType: "queue", data })),
			undefined,
		);
		expect(project(projected.tasks[0])).toEqual(project(canonical.tasks[0]));
	} finally {
		if (previous === undefined) delete slots[PI_QUEUE_READERS_KEY];
		else slots[PI_QUEUE_READERS_KEY] = previous;
	}
	return s.tasks[0];
}

it("mirrors working, stopped-card and consumed interruption replay", () => {
	for (const legacy of [[], [{ v: 1, op: "stuck", id: 1, question: "Carry on?", card: "stopped", ts: 3 }]]) {
		const ops = [...base, ...legacy, interrupt];
		expect(compare(ops).wait?.interruption).toBe(interrupt.event);
		expect(compare([...ops, { ...interrupt, ts: 101 }]).wait?.since).toBe(100);
		const resumed = compare([...ops, { v: 1, op: "resume", id: 1, ts: 102 }, interrupt]);
		expect(resumed.status).toBe("working");
		expect(resumed.lastInterruption).toBe(interrupt.event);
	}
});

it("mirrors durable pending admission and exact turn-start acknowledgement", () => {
	const admitted = [...base, interrupt, { v: 1, op: "resume", id: 1, ts: 101 }];
	expect(compare(admitted).pendingContinuation).toBe(interrupt.event);
	expect(compare([...admitted, { v: 1, op: "continued", id: 1, event: "wrong", ts: 102 }]).pendingContinuation).toBe(
		interrupt.event,
	);
	expect(
		compare([...admitted, { v: 1, op: "continued", id: 1, event: interrupt.event, ts: 103 }]).pendingContinuation,
	).toBeUndefined();
	for (const op of [
		{ op: "done", summary: "done" },
		{ op: "drop", why: "cancelled" },
		{ op: "stuck", question: "Approval?" },
		{ ...interrupt, event: "E2" },
	]) {
		expect(compare([...admitted, { v: 1, id: 1, ts: 104, ...op }]).pendingContinuation).toBeUndefined();
	}
});

it("mirrors refusal for protected states, holds, stops and invalid identities", () => {
	for (const op of [
		{ op: "stuck", question: "Carry on?" },
		{ op: "ask", question: "Choose", n: 1 },
		{ op: "done", summary: "done" },
		{ op: "drop", why: "cancelled" },
		{ op: "remove" },
		{ op: "hold", why: "owner pause", by: "panel" },
		{ op: "pause", reason: "user" },
		{ op: "pause", reason: "stopped" },
	]) {
		const t = compare([...base, { v: 1, id: 1, ts: 3, ...op }, interrupt]);
		expect(t.lastInterruption).toBeUndefined();
	}
	for (const event of ["", " ", null, 1])
		expect(compare([...base, { ...interrupt, event }]).lastInterruption).toBeUndefined();
});
