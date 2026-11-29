import { expect, it, vi } from "vitest";
import { A, useGuardWorld } from "./role-message-guard-host-harness.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";

// Ops #1180: after a restart COO's message_role was refused with "cutover not ready" (17:27:37, 17:27:46)
// while the HOME inbox was still starting. A send now waits for that start, bounded; admission is unchanged.
useGuardWorld();
const deferred = () => {
	let release!: () => void, fail!: (error: Error) => void;
	const gate = new Promise<void>((resolve, reject) => {
		release = resolve;
		fail = reject;
	});
	return { gate, release, fail };
};
const sent = (h: Awaited<ReturnType<typeof baselineFixture>>, text: string) =>
	h.w.rm.rows(Infinity).filter((r) => h.w.rm.byId(r.id)?.text === text);
const settledSoon = (p: Promise<unknown>) =>
	Promise.race([
		p.then(
			() => true,
			() => true,
		),
		new Promise((r) => setTimeout(() => r(false), 100)),
	]);

it("a send issued while the HOME inbox is still starting is delivered once after the start", async () => {
	const start = deferred();
	const h = await baselineFixture(false, { gate: start.gate });
	const text = "Synthetic send during start-up";
	const sending = h.invoke("alpha", A, { kind: "request", to: "beta", text });
	expect(await settledSoon(sending)).toBe(false);
	expect(sent(h, text)).toHaveLength(0);
	start.release();
	await h.started;
	await sending;
	expect(sent(h, text)).toHaveLength(1);
	expect(h.w.host.state.status).toBe("degraded");
});

it("a send while the start failed is refused at once with today's text", async () => {
	const start = deferred();
	vi.spyOn(console, "error").mockImplementation(() => {});
	const h = await baselineFixture(false, { gate: start.gate });
	start.fail(new Error("Synthetic start failure"));
	await h.started;
	const text = "Synthetic send after failed start";
	await expect(h.invoke("alpha", A, { kind: "request", to: "beta", text })).rejects.toThrow(
		"Temporary native baseline unavailable: cutover not ready",
	);
	expect(sent(h, text)).toHaveLength(0);
});

it("a send still waiting when the bound runs out is refused with today's text", async () => {
	const start = deferred();
	const h = await baselineFixture(false, { gate: start.gate, waitMs: 50 });
	const text = "Synthetic send past the bound";
	await expect(h.invoke("alpha", A, { kind: "request", to: "beta", text })).rejects.toThrow(
		"Temporary native baseline unavailable: cutover not ready",
	);
	expect(sent(h, text)).toHaveLength(0);
	start.release();
	await h.started;
	expect(sent(h, text)).toHaveLength(0);
});
