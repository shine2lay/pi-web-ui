import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { nativeBaselinePins, INSTALLED_HOME_INBOX_MODE } from "../../server/inbox-native-baseline.js";
import { A, B, chat, clock, useGuardWorld, who } from "./role-message-guard-host-harness.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";

useGuardWorld();
it("temporary native baseline delivers eligible old/new replies once without repairing the old guard or ledger", async () => {
	const h = await baselineFixture();
	expect(INSTALLED_HOME_INBOX_MODE).toBe("temporary_native_baseline");
	await expect(h.answer(h.id)).rejects.toThrow(/accounting window/);
	h.completeAccounting();
	await h.answer(h.id);
	await expect(h.answer(h.id)).rejects.toThrow();
	await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Synthetic new request" });
	const newest = h.w.rm.rows(Infinity).find((r) => r.kind === "request" && r.id !== h.id)!;
	await h.answer(newest.id);
	for (const id of [h.id, newest.id]) {
		expect(Boolean(h.w.rm.byId(id)?.replyId)).toBe(true);
		expect(h.w.rm.rows(Infinity).filter((r) => r.replyTo === id)).toHaveLength(1);
	}
	await h.host.landed(B, h.id);
	await h.host.ended(B, "turn_completed", { agent: { followUp: vi.fn() } } as unknown as AgentSession);
	expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
	expect(readFileSync(h.journal).equals(h.journalBytes)).toBe(true);
	expect(h.w.host.state.status).toBe("degraded");
});
it("worker-origin request replies return through the registered tool to that worker", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	const worker = chat("baseline-worker"),
		queue = chat("baseline-queue");
	const append = (file: string, data: Record<string, unknown>) =>
		appendFileSync(
			file,
			`${JSON.stringify({ type: "custom", customType: "queue", data: { v: 1, ts: clock(), ...data } })}\n`,
		);
	append(worker, { op: "assigned", id: 7, plan: { title: "Synthetic" }, from: { file: queue, title: "Queue" } });
	append(queue, { op: "add", id: 7, plan: { title: "Synthetic" } });
	append(queue, { op: "run" });
	append(queue, { op: "start", id: 7, lane: true });
	append(queue, { op: "chat", id: 7, file: worker, title: "Worker" });
	await h.invoke("alpha", worker, { kind: "request", to: "beta", text: "Synthetic worker request" });
	const original = h.w.rm.rows(Infinity).find((r) => h.w.rm.byId(r.id)?.from.file === worker)!;
	await h.answer(original.id);
	expect(h.w.rm.byId(h.w.rm.byId(original.id)!.replyId!)?.target).toBe(worker);
});
it("old ambiguous reply effects remain held and their ledger pins survive native mode", async () => {
	const h = await baselineFixture(true);
	h.completeAccounting();
	expect(nativeBaselinePins(h.ledgerFile).has(h.id)).toBe(true);
	await expect(h.answer(h.id)).rejects.toThrow(/query-only/);
	expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
	expect(readFileSync(h.journal).equals(h.journalBytes)).toBe(true);
});
it("native boundary refuses unknown causality, missing depth, stale HOME, wrong target and advanced approvals", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	const input = { kind: "reply", to: "alpha", replyTo: h.id, text: "Synthetic answer" };
	const sender = who(h.w, "beta", B, "");
	for (const bad of [
		{ ...sender, handling: undefined },
		{ ...sender, guard: { ...sender.guard!, lastUserText: "[Role message rm-ffffffff from alpha]" } },
		{ ...sender, guard: { ...sender.guard!, isHome: false } },
	])
		expect(h.w.rm.send(bad as typeof sender, input).ok).toBe(false);
	await expect(h.invoke("beta", B, { ...input, to: "gamma" })).rejects.toThrow(/ownership\/target/);
	await expect(h.invoke("beta", B, { ...input, grant: "unproven" })).rejects.toThrow(/approvals remain unavailable/);
	expect(h.w.rm.byId(h.id)?.replyId).toBeUndefined();
});
it("source drift, ledger drift and missing pins never authorize another write or prune", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	writeFileSync(h.roleMessagesFile, readFileSync(h.roleMessagesFile, "utf8") + " ");
	await expect(h.answer(h.id)).rejects.toThrow(/writer\/source/);
	writeFileSync(h.ledgerFile, "torn");
	expect(() => nativeBaselinePins(h.ledgerFile)).toThrow();
});
it("native save failure returns unknown and never dispatches the unconfirmed reply", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	const persistence = (h.w.rm as unknown as { persistence: { saveStore(...args: unknown[]): void } }).persistence;
	vi.spyOn(persistence, "saveStore").mockImplementationOnce(() => {
		throw new Error("Planted native save failure");
	});
	const got = h.w.got.length;
	await expect(h.answer(h.id)).rejects.toThrow(/persistence failed/);
	await h.w.rm.tick();
	expect(h.w.got.length).toBe(got);
	expect(
		JSON.parse(readFileSync(h.roleMessagesFile, "utf8")).messages.find((r: { id: string }) => r.id === h.id).replyId,
	).toBeUndefined();
	await expect(h.answer(h.id)).rejects.toThrow(/persistence is uncertain/);
});
