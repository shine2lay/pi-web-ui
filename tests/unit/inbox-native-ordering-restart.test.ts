// Native delivery receipts, fresh boundary and fresh source reader; no inbox journal protocol.
import { appendFileSync, readFileSync } from "node:fs";
import { Agent, type AgentMessage, type AgentTurnContext } from "@earendil-works/pi-agent-core";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { installHomeInboxBoundary } from "../../server/inbox-home-host.js";
import { RoleMessages, type RoleMessageHost } from "../../server/role-messages.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";
import { A, B, clock, setNow, useGuardWorld } from "./role-message-guard-host-harness.js";
useGuardWorld();
const turn = {
	message: { role: "assistant", content: [], stopReason: "stop" },
	toolResults: [],
	context: { messages: [], tools: [] },
	newMessages: [],
} as unknown as AgentTurnContext;
function freshBoundary() {
	const agent = new Agent({
		streamFn: () => {
			throw new Error("No model calls");
		},
	});
	const listeners: Array<Parameters<AgentSession["subscribe"]>[0]> = [];
	const session = {
		agent,
		sessionFile: B,
		subscribe: (f: Parameters<AgentSession["subscribe"]>[0]) => {
			listeners.push(f);
			return () => {};
		},
		sendCustomMessage: vi.fn(async () => {}),
	} as unknown as AgentSession;
	installHomeInboxBoundary(session);
	return {
		agent,
		consume: (message: AgentMessage) => {
			for (const f of listeners) f({ type: "message_start", message });
			appendFileSync(B, JSON.stringify({ type: "message", message }) + "\n");
		},
	};
}
it("native packet restart retains buffered actionables exactly once; abort consumes none", async () => {
	const h = await baselineFixture();
	let boundary = freshBoundary();
	const native = (h.w.rm as unknown as { host: RoleMessageHost }).host;
	native.chatState = () => "working";
	native.deliver = async (_file, text) => {
		boundary.agent.followUp({ role: "user", timestamp: clock(), content: [{ type: "text", text }] });
		return { ok: true };
	};
	const ids: string[] = [];
	for (let n = 0; n < 3; n++) {
		await h.invoke("alpha", A, { kind: "request", to: "beta", text: `Restart buffered ${n}` });
		ids.push(h.w.rm.rows(Infinity).find((r) => h.w.rm.byId(r.id)?.text === `Restart buffered ${n}`)!.id);
	}
	const abort = new AbortController();
	abort.abort();
	await boundary.agent.finishTurn!(turn, abort.signal);
	expect(await boundary.agent.prepareNextTurnWithContext!(turn)).toBeUndefined();
	await boundary.agent.finishTurn!(turn);
	const first = await boundary.agent.prepareNextTurnWithContext!(turn);
	expect(first?.messages).toHaveLength(1);
	boundary.consume(first!.messages![0]);
	await h.w.rm.tick();
	h.w.rm.stop(); // crash: remaining boundary memory is discarded
	boundary = freshBoundary();
	const restarted = new RoleMessages(h.roleMessagesFile, native, clock);
	try {
		setNow(clock() + 180_000);
		await restarted.tick();
		for (let n = 0; n < 2; n++) {
			await boundary.agent.finishTurn!(turn);
			const packet = await boundary.agent.prepareNextTurnWithContext!(turn);
			expect(packet?.messages).toHaveLength(1);
			boundary.consume(packet!.messages![0]);
			await restarted.tick();
		}
		for (const id of ids) {
			expect(restarted.byId(id)?.state).toBe("delivered");
			expect(readFileSync(B, "utf8").split(`[Role message ${id} `)).toHaveLength(2);
		}
		expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
	} finally {
		restarted.stop();
	}
});
