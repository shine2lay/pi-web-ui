import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { RoleMessages, roleMessageText, type RoleMessageHost } from "../../server/role-messages.js";
import { pruneRoleMessages } from "../../server/role-messages-source.js";
import { nativeBaselinePins } from "../../server/inbox-native-baseline.js";
import { A, B, chat, clock, role, useGuardWorld } from "./role-message-guard-host-harness.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";

useGuardWorld();
it("current 12-depth and 40-hour native limits remain enforced", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	let original = h.w.rm.byId(h.id)!;
	for (let depth = 2; depth <= 12; depth++) {
		const senderRole = original.to.role,
			senderFile = senderRole === "beta" ? B : A;
		await h.invoke(
			senderRole,
			senderFile,
			{ kind: "request", to: original.from.role, text: "Synthetic chain step" },
			roleMessageText(original),
		);
		original = h.w.rm.byId(h.w.rm.rows(Infinity)[0].id)!;
		expect(original.chain).toBe(depth);
	}
	await expect(
		h.invoke(
			original.to.role,
			original.to.role === "beta" ? B : A,
			{ kind: "reply", to: original.from.role, replyTo: original.id, text: "Synthetic depth refusal" },
			"",
		),
	).rejects.toThrow(/message 13/);
	while (h.w.rm.hourlyCount("alpha") < 40)
		await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Synthetic hourly charge" });
	await expect(h.invoke("alpha", A, { kind: "request", to: "beta", text: "Synthetic hourly refusal" })).rejects.toThrow(
		/40/,
	);
});
// Shine 2026-11-28 (ask:toolu_01QtbfUHXnfuT2RJcLLB1h7c), on the one-hour refusal after every restart:
// "lets just drop it altogether". Five installs in one day kept lead-to-lead messages refused all day.
it("a capped role sends right after a restart, and its saved rows still count toward 40 an hour", async () => {
	const h = await baselineFixture();
	// No completeAccounting(): the service has only just started.
	await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Synthetic first send after restart" });
	expect(h.w.rm.hourlyCount("alpha")).toBeGreaterThan(0);
	while (h.w.rm.hourlyCount("alpha") < 40)
		await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Synthetic hourly charge" });
	await expect(h.invoke("alpha", A, { kind: "request", to: "beta", text: "Synthetic hourly refusal" })).rejects.toThrow(
		/40/,
	);
});
it("policy-exempt Ops remains exempt, not a new quota override", async () => {
	const h = await baselineFixture();
	const ops = chat("ops-home");
	h.w.roles.push(role("ops", ops));
	await h.invoke("ops", ops, { kind: "request", to: "beta", text: "Synthetic exempt request" });
	expect(h.w.rm.rows(Infinity).some((row) => row.from === "ops")).toBe(true);
});
it("an existing unanswered wrapper verifies original words and depth, but changed words do not", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	const original = h.w.rm.byId(h.id)!;
	const text = `[Unanswered from attempt 2 — reply with message_role kind "reply", replyTo "${h.id}"]\n${roleMessageText(original)}`;
	expect(h.w.rm.handlingDepth(B, text)).toBe(original.chain);
	expect(h.w.rm.causalityOf(B, text).kind).toBe("record");
	expect(h.w.rm.causalityOf(B, text + "changed").kind).toBe("unknown");
	await h.invoke("beta", B, { kind: "reply", to: "alpha", replyTo: h.id, text: "Synthetic wrapped answer" }, text);
	expect(h.w.rm.rows(Infinity).filter((r) => r.replyTo === h.id)).toHaveLength(1);
});
it("racing replies have one native effect and persisted linkage survives a fresh reader", async () => {
	const h = await baselineFixture();
	h.completeAccounting();
	const results = await Promise.allSettled([h.answer(h.id), h.answer(h.id)]);
	expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
	expect(h.w.rm.rows(Infinity).filter((r) => r.replyTo === h.id)).toHaveLength(1);
	const nativeHost = (h.w.rm as unknown as { host: RoleMessageHost }).host;
	const fresh = new RoleMessages(h.roleMessagesFile, nativeHost, clock);
	try {
		expect(fresh.byId(h.id)?.replyId).toBe(h.w.rm.byId(h.id)?.replyId);
	} finally {
		fresh.stop();
	}
});
it("old effect pins retain both original and accepted reply through canonical pruning", async () => {
	const h = await baselineFixture(true);
	const rows = JSON.parse(readFileSync(h.roleMessagesFile, "utf8")).messages;
	const original = rows.find((row: { id: string }) => row.id === h.id);
	const fillers = Array.from({ length: 1001 }, (_, i) => ({
		...original,
		id: `synthetic-${i}`,
		kind: "fyi",
		replyId: undefined,
	}));
	const result = pruneRoleMessages(
		[...rows, ...fillers],
		clock() + 7_200_000,
		() => nativeBaselinePins(h.ledgerFile),
		() => {},
	);
	expect(result.retained.some((r) => r.id === h.id)).toBe(true);
	expect(result.retained.some((r) => r.id === original.replyId)).toBe(true);
	expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
});
