import { appendFileSync } from "node:fs";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { configureInboxHome, InboxHomeHost } from "../../server/inbox-home-host.js";
import { makeMessageRoleTool } from "../../server/role-message-tool.js";
import { A, B, G, chat, clock, useGuardWorld, who, type World } from "./role-message-guard-host-harness.js";
import { setup } from "../inbox-runtime/inbox-world.js";

useGuardWorld();
afterEach(() => configureInboxHome(undefined));

async function invoke(w: World, role: string, file: string, id: string, input: Record<string, unknown>) {
	const tool = makeMessageRoleTool({ sender: () => who(w, role, file), service: () => w.rm, guard: () => w.host });
	await tool.execute(id, input, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
	await w.rm.tick();
}

it("registered role tool routes a queued worker request and exactly one HOME reply to the requesting worker", async () => {
	const h = await setup();
	const worker = chat("alpha-worker"),
		queue = chat("alpha-queue");
	const entry = (file: string, data: Record<string, unknown>) =>
		appendFileSync(
			file,
			`${JSON.stringify({ type: "custom", customType: "queue", data: { v: 1, ts: clock(), ...data } })}\n`,
		);
	entry(worker, { op: "assigned", id: 7, plan: { title: "Synthetic worker" }, from: { file: queue, title: "Queue" } });
	entry(queue, { op: "add", id: 7, plan: { title: "Synthetic worker" } });
	entry(queue, { op: "run" });
	entry(queue, { op: "start", id: 7, lane: true });
	entry(queue, { op: "chat", id: 7, file: worker, title: "Worker" });
	const host = new InboxHomeHost(h.runtime.ports, () => [
		{ id: "alpha", homeChat: A },
		{ id: "beta", homeChat: B },
	]);
	await host.start();
	configureInboxHome(host);
	await invoke(h.w, "alpha", worker, "worker-request", {
		kind: "request",
		to: "beta",
		text: "Synthetic worker request",
	});
	const request = h.w.rm.rows(Infinity).find((row) => h.w.rm.byId(row.id)?.from.file === worker);
	if (!request) throw new Error("Registered producer did not persist worker request");
	const reply = { kind: "reply", to: "alpha", replyTo: request.id, text: "Synthetic worker answer" };
	await invoke(h.w, "beta", B, "worker-answer", reply);
	const first = h.w.rm.byId(request.id)?.replyId;
	expect(Boolean(first)).toBe(true);
	await invoke(h.w, "beta", B, "worker-answer-retry", reply);
	expect(h.w.rm.rows(Infinity).filter((row) => row.replyTo === request.id)).toHaveLength(1);
	expect(h.w.rm.byId(first!)?.target).toBe(worker);
	const session = { agent: { followUp: vi.fn() }, sendCustomMessage: vi.fn() } as unknown as AgentSession;
	await host.ended(B, "turn_completed", session);
	expect(host.runtime.alarm("beta", "beta").count).toBe(0);
});

it("registered outer tool refuses unknown and unowned originals without creating a reply effect", async () => {
	const h = await setup();
	const host = new InboxHomeHost(h.runtime.ports, () => [
		{ id: "beta", homeChat: B },
		{ id: "gamma", homeChat: G },
	]);
	await host.start();
	configureInboxHome(host);
	await expect(
		invoke(h.w, "beta", B, "unknown", {
			kind: "reply",
			to: "alpha",
			replyTo: "rm-absent",
			text: "Synthetic reply",
		}),
	).rejects.toThrow(/no message/);
	await expect(
		invoke(h.w, "gamma", G, "unowned", {
			kind: "reply",
			to: "alpha",
			replyTo: h.id,
			text: "Synthetic reply",
		}),
	).rejects.toThrow();
	expect(h.w.rm.rows(Infinity).filter((row) => row.kind === "reply")).toHaveLength(0);
	expect(host.runtime.audit("beta", "beta").filter((line) => line.op === "effect_intent")).toHaveLength(0);
	expect(Boolean(h.w.rm.byId(h.id))).toBe(true);
});
