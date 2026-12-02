import { expect, it, vi } from "vitest";
import { A, useGuardWorld } from "./role-message-guard-host-harness.js";
import { baselineFixture } from "../helpers/native-baseline-fixture.js";
import { HOME_INBOX_START_WAIT_MS } from "../../server/inbox-home-host.js";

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

// Ops #1231: the start only begins once the restart's carry-on and queue chats are open, which took up to
// 532 s in the week to 12-02 (06:11:46 restart, cutover 06:20:38). Frontend #434 sent about 133 s after the
// restart and needed 399 s more; the old 120 s wait refused it. The installed bound must cover that.
it("a send that needs 399 s for a slow start (12-02 06:11:46) is delivered once it settles, with the installed bound", async () => {
	const start = deferred();
	const h = await baselineFixture(false, { gate: start.gate, waitMs: HOME_INBOX_START_WAIT_MS });
	const log = vi.spyOn(console, "log");
	log.mockClear();
	const text = "Synthetic send during a slow start";
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	let sending: Promise<void>;
	try {
		const before = vi.getTimerCount();
		sending = h.invoke("alpha", A, { kind: "request", to: "beta", text });
		for (let i = 0; i < 1000 && vi.getTimerCount() === before; i++) await new Promise((r) => setImmediate(r));
		expect(vi.getTimerCount()).toBeGreaterThan(before); // the send is waiting on its bound
		await vi.advanceTimersByTimeAsync(399_000);
	} finally {
		vi.useRealTimers();
	}
	expect(await settledSoon(sending)).toBe(false);
	expect(sent(h, text)).toHaveLength(0);
	start.release();
	await h.started;
	await sending;
	expect(sent(h, text)).toHaveLength(1);
	expect(
		log.mock.calls
			.flat()
			.filter((l) =>
				/^\[home-inbox\] cutover ready in \d+ ms after server start \(began at \d+ ms; guard \d+ ms\)$/.test(String(l)),
			),
	).toHaveLength(1);
});

it("a send while the start failed is refused at once with today's text", async () => {
	const start = deferred();
	vi.spyOn(console, "error").mockImplementation(() => {});
	const log = vi.spyOn(console, "log");
	log.mockClear();
	const h = await baselineFixture(false, { gate: start.gate });
	start.fail(new Error("Synthetic start failure"));
	await h.started;
	expect(
		log.mock.calls
			.flat()
			.filter((l) =>
				/^\[home-inbox\] cutover failed in \d+ ms after server start \(began at \d+ ms; guard \d+ ms\): Synthetic start failure$/.test(
					String(l),
				),
			),
	).toHaveLength(1);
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
