import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { InboxHomeHost } from "../../server/inbox-home-host.js";
import type { GuardFileBoundary } from "../../server/role-message-guard-store.js";
import { A, B, data, send, useGuardWorld, who, world } from "./role-message-guard-host-harness.js";
import { setup } from "../inbox-runtime/inbox-world.js";

useGuardWorld();

// Owner chose temporary native baseline, not historical priority recovery. Keep the original
// success assertion intact as an explicitly expected failure; it is never restoration proof.
it.fails("historical priority recovery remains unproved after interrupted delivery publication", async () => {
	const h = await setup();
	// External crash harness only: the producer, guard transaction and transport stay real.
	const store = (
		h.w.host as unknown as {
			store: { options: { boundary: ((phase: GuardFileBoundary) => void) | null } };
		}
	).store;
	const journal = join(data, "role-message-guard", "gen-1", "journal.json");
	let interrupted = false;
	store.options.boundary = (phase) => {
		if (phase !== "commit:write") return;
		const prepared = JSON.parse(readFileSync(journal, "utf8"));
		if (
			prepared.identity?.operationId.startsWith("maintenance:outbox:") &&
			prepared.result?.delivery === "dispatched"
		) {
			interrupted = true;
			throw new Error("External crash before delivery publication commit");
		}
	};
	await send(h.w, "alpha", A, "beta", { kind: "fyi", text: "Synthetic delivery interruption" });
	expect(interrupted).toBe(true);
	expect(JSON.parse(readFileSync(journal, "utf8")).stage).toBe("prepared");
	store.options.boundary = null;
	h.w.host.stop();
	h.w.rm.stop();
	// world asserts the real host recovered; the regression currently fails here.
	const w = await world(h.w);
	const host = new InboxHomeHost({ ...h.runtime.ports, messages: w.rm, guard: w.host }, () => [
		{ id: "alpha", homeChat: A },
		{ id: "beta", homeChat: B },
	]);
	await host.start();
	const current = await send(w, "alpha", A, "beta");
	if (!current.ok) throw new Error("New canonical request was refused");
	const session = { agent: { followUp: vi.fn() }, sendCustomMessage: vi.fn() } as unknown as AgentSession;
	for (const id of [h.id, current.record.id]) {
		const input = { kind: "reply" as const, to: "alpha", replyTo: id, text: "Synthetic answer" };
		const result = await host.reply(who(w, "beta", B), input, `reply-${id}`);
		expect(result?.ok).toBe(true);
		await host.ended(B, "turn_completed", session);
		await host.reply(who(w, "beta", B), input, `retry-${id}`);
		expect(w.rm.rows(Infinity).filter((row) => row.replyTo === id)).toHaveLength(1);
		expect(w.rm.byId(id)?.replyId).toBeTruthy();
		await host.ended(B, "turn_completed", session);
	}
});
