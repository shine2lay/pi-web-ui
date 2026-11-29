// Real native baseline + registered HOME boundary; no model calls or payload inspection.
import { appendFileSync, readFileSync } from "node:fs";
import { Agent, type AgentMessage, type AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { installHomeInboxBoundary } from "../../server/inbox-home-host.js";
import { noteAtRoleMailBoundary } from "../../server/role-mail-boundary.js";
import { roleMessageText } from "../../server/role-messages.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";
import { A, B, chat, clock, setNow, useGuardWorld } from "./role-message-guard-host-harness.js";

useGuardWorld();
const turn = {
	message: { role: "assistant", content: [], stopReason: "stop" },
	toolResults: [],
	context: { messages: [], tools: [] },
	newMessages: [],
} as unknown as AgentTurnContext;
function boundary() {
	const provider = vi.fn(() => {
		throw new Error("No model calls");
	});
	const agent = new Agent({ streamFn: provider });
	const listeners: Array<Parameters<AgentSession["subscribe"]>[0]> = [];
	const session = {
		agent,
		sessionFile: B,
		subscribe: (listener: Parameters<AgentSession["subscribe"]>[0]) => {
			listeners.push(listener);
			return () => {};
		},
		sendCustomMessage: vi.fn(async () => {}),
	} as unknown as AgentSession;
	installHomeInboxBoundary(session);
	return {
		agent,
		provider,
		session,
		consume: (message: AgentMessage) => {
			for (const listener of listeners) listener({ type: "message_start", message });
			appendFileSync(B, JSON.stringify({ type: "message", message }) + "\n");
		},
	};
}
function message(record: Parameters<typeof roleMessageText>[0] & { at: number }): AgentMessage {
	return { role: "user", timestamp: record.at, content: [{ type: "text", text: roleMessageText(record) }] };
}
it.each(["P0", "P1"])(
	"native HOME orders verified %s then FIFO without claiming; native reply remains single",
	async (priority) => {
		const h = await baselineFixture();
		const worker = chat("ordering-worker"),
			queue = chat("ordering-queue");
		const append = (file: string, data: Record<string, unknown>) =>
			appendFileSync(
				file,
				JSON.stringify({ type: "custom", customType: "queue", data: { v: 1, ts: clock(), ...data } }) + "\n",
			);
		append(worker, {
			op: "assigned",
			id: 7,
			plan: { title: "Priority source" },
			from: { file: queue, title: "Queue" },
		});
		append(queue, { op: "add", id: 7, plan: { title: "Priority source" }, priority });
		append(queue, { op: "run" });
		append(queue, { op: "start", id: 7, lane: true });
		append(queue, { op: "chat", id: 7, file: worker, title: "Worker" });
		setNow(clock() + 1);
		await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Later ordinary request" });
		await h.invoke("alpha", worker, { kind: "request", to: "beta", text: "Verified high priority" });
		const requests = h.w.rm
			.rows(Infinity)
			.map((r) => h.w.rm.byId(r.id)!)
			.filter((r) => r.kind === "request");
		const high = requests.find((r) => r.from.file === worker)!;
		const ordinary = requests.filter((r) => r.id !== high.id).sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
		const reversed = [...ordinary].reverse().concat(high);
		expect(
			await h.host.select(
				B,
				reversed.map((r) => ({ id: r.id, passive: false })),
			),
		).toEqual([high.id, ...ordinary.map((r) => r.id)]);
		const b = boundary();
		for (const row of reversed) b.agent.followUp(message(row));
		expect((await b.agent.finishTurn!(turn))?.action).toBe("continue");
		const packet = await b.agent.prepareNextTurnWithContext!(turn);
		expect(packet?.messages).toEqual([message(high)]);
		b.consume(packet!.messages![0]);
		await h.answer(high.id);
		await expect(h.answer(high.id)).rejects.toThrow();
		expect(h.w.rm.rows(Infinity).filter((r) => r.replyTo === high.id)).toHaveLength(1);
		expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
		expect(readFileSync(h.journal).equals(h.journalBytes)).toBe(true);
		expect(b.provider).not.toHaveBeenCalled();
	},
);
it("native HOME completed turn admits one action and at most twenty passive notes", async () => {
	const h = await baselineFixture();
	const b = boundary();
	b.agent.followUp(message(h.w.rm.byId(h.id)!));
	await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Second actionable" });
	const second = h.w.rm.rows(Infinity).find((r) => r.kind === "request" && r.id !== h.id)!;
	b.agent.followUp(message(h.w.rm.byId(second.id)!));
	for (let n = 0; n < 23; n++) {
		await h.invoke("alpha", A, { kind: "fyi", to: "beta", text: `Passive ${n}` });
		const note = h.w.rm.rows(Infinity).find((r) => h.w.rm.byId(r.id)?.text === `Passive ${n}`)!;
		await noteAtRoleMailBoundary(b.session, {
			customType: "role-message",
			content: roleMessageText(h.w.rm.byId(note.id)!),
			display: true,
		});
	}
	await b.agent.finishTurn!(turn);
	const packet = await b.agent.prepareNextTurnWithContext!(turn);
	expect(packet?.messages?.filter((m) => m.role === "user")).toHaveLength(1);
	expect(packet?.messages).toHaveLength(21);
	expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
});
