import fs, { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { InboxLedger } from "../../server/inbox-ledger.js";
import { homePriority, homeView } from "../../server/inbox-home-reader.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";
import { A, B, clock, useGuardWorld } from "./role-message-guard-host-harness.js";
useGuardWorld();
it("ordering never reads ledger, preserves unknown ids and native positions, and leaves pins untouched", async () => {
	const h = await baselineFixture();
	await h.invoke("alpha", A, { kind: "request", to: "beta", text: "Second" });
	const pins = [...h.host.retentionPins()];
	const rows = h.w.rm.rows(Infinity).map((r) => h.w.rm.byId(r.id)!);
	const requests = rows.filter((r) => r.kind === "request").sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
	const ledger = vi.spyOn(InboxLedger.prototype, "read").mockImplementation(() => {
		throw new Error("Ordering read forbidden ledger");
	});
	const guard = vi.spyOn(h.w.host, "state", "get").mockImplementation(() => {
		throw new Error("Ordering read forbidden guard");
	});
	const writes = [
		vi.spyOn(fs, "writeFileSync"),
		vi.spyOn(fs, "appendFileSync"),
		vi.spyOn(fs, "writeSync"),
		vi.spyOn(fs, "renameSync"),
	];
	try {
		const input = [
			{ id: "rm-unknown", passive: false },
			...requests
				.slice()
				.reverse()
				.map((r) => ({ id: r.id, passive: false })),
		];
		expect(await h.host.select(B, input)).toEqual([...requests.map((r) => r.id), "rm-unknown"]);
		const foreign = { ...requests[0], id: "rm-foreign", to: { role: "gamma", title: "Gamma" } };
		const ordered = await h.host.orderWaiting([requests[1], foreign, requests[0]]);
		expect(ordered.map((r) => r.id)).toEqual([requests[0].id, foreign.id, requests[1].id]);
		expect(ledger).not.toHaveBeenCalled();
		expect(guard).not.toHaveBeenCalled();
		for (const write of writes) expect(write).not.toHaveBeenCalled();
	} finally {
		ledger.mockRestore();
		guard.mockRestore();
		for (const write of writes) write.mockRestore();
	}
	expect([...h.host.retentionPins()]).toEqual(pins);
	expect(readFileSync(h.ledgerFile).equals(h.ledgerBytes)).toBe(true);
	expect(readFileSync(h.journal).equals(h.journalBytes)).toBe(true);
});
it("metadata failure stays P2 and ordering failure returns every native row", async () => {
	const h = await baselineFixture();
	const r = h.w.rm.byId(h.id)!;
	const ports = {
		now: clock,
		senderTask: () => {
			throw new Error("Unknown sender metadata");
		},
	};
	expect(homePriority(r, [r], ports).effectivePriority).toBe("P2");
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(h.host, "refresh").mockRejectedValue(new Error("Planted advisory read failure"));
	const input = [
		{ id: "rm-missing", passive: false },
		{ id: h.id, passive: false },
	];
	expect(await h.host.select(B, input)).toEqual(input.map((r) => r.id));
	expect(await h.host.orderWaiting([r])).toEqual([r]);
	expect(log).toHaveBeenCalled();
	await h.answer(h.id);
	expect(Boolean(h.w.rm.byId(h.id)?.replyId)).toBe(true);
});
it("journal-free classification/aging and full home projection share priority", async () => {
	const h = await baselineFixture();
	const r = h.w.rm.byId(h.id)!;
	for (const age of [0, 46 * 60_000]) {
		const ports = { ...h.runtime.ports, now: () => r.at + age };
		const projected = homeView(r, [r], new InboxLedger(h.ledgerFile).read(), ports);
		const pure = homePriority(r, [r], ports);
		expect(projected).toMatchObject({
			class: pure.class,
			basePriority: pure.basePriority,
			effectivePriority: pure.effectivePriority,
			promotedAt: pure.promotedAt,
		});
	}
});
