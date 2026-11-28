import { appendFileSync } from "node:fs";
import { expect, it } from "vitest";
import { helperHomeQueueTransport } from "../../server/inbox-helper-home-queue.js";
import { inboxDigest } from "../../server/inbox-home-reader.js";
import { fixture, plan } from "./inbox-queue-fixture.js";

function world() {
	const f = fixture();
	// External fixture augmentation supplies the real SDK's session header, never a production fixture branch.
	f.home.entries.unshift({ type: "session", id: f.home.id } as unknown as (typeof f.home.entries)[number]);
	f.home.append("queue", { v: 1, op: "autonomy", setting: "autoApprove", value: true, queueId: f.home.id, ts: 3 });
	let home = f.home.file;
	let dispatches = 0;
	const transport = helperHomeQueueTransport("backend", f.home.file, {
		home: () => home,
		dispatch: async (_target, bearer) => {
			dispatches++;
			await f.home.command(bearer);
			return true;
		},
	});
	const payloadSha256 = inboxDigest(plan);
	const intent = { ...f.grant, payloadSha256, requester: { ...f.grant.requester, payloadSha256 } };
	return {
		f,
		transport,
		intent,
		moveHome: () => {
			home += ".changed";
		},
		dispatches: () => dispatches,
	};
}
it("helper launch profile rereads the same qualified canonical HOME journal", async () => {
	const w = world();
	expect(await w.transport.readLaunchProfile()).toBeUndefined();
	w.f.home.append("queue", {
		v: 1,
		op: "profile",
		queueId: w.f.home.id,
		model: "anthropic/claude-opus-5-5",
		thinking: "low",
		ts: 4,
	});
	expect(await w.transport.readLaunchProfile()).toMatchObject({ model: "anthropic/claude-opus-5-5", thinking: "low" });
	w.f.home.append("queue", { v: 1, op: "profile", queueId: w.f.home.id, thinking: "high", ts: 5 });
	expect(await w.transport.readLaunchProfile()).toMatchObject({ thinking: "high" });
	w.moveHome();
	await expect(w.transport.readLaunchProfile()).rejects.toThrow("E_RPI_UNKNOWN");
	expect(w.dispatches()).toBe(0);
});
it("qualified actual HOME journal returns removed/dropped helper cards without display filtering", async () => {
	const w = world();
	expect(await w.transport.find(w.intent.opKey)).toBeUndefined();
	await w.f.home.command(w.f.mint(w.intent));
	const receipt = await w.transport.find(w.intent.opKey);
	expect(receipt).toEqual({ queuedTask: 1, payloadSha256: w.intent.payloadSha256 });
	w.f.home.append("queue", { v: 1, op: "remove", id: 1, ts: 10 });
	expect(await w.transport.find(w.intent.opKey)).toEqual(receipt);
	expect(w.dispatches()).toBe(0);
});
it("partial or malformed journal refuses qualification, never empty absence", async () => {
	const w = world();
	appendFileSync(w.f.home.file, '{"type":');
	await expect(w.transport.find(w.intent.opKey)).rejects.toThrow("E_RPI_UNKNOWN");
	appendFileSync(w.f.home.file, "\n");
	await expect(w.transport.find(w.intent.opKey)).rejects.toThrow("E_RPI_UNKNOWN");
	expect(w.dispatches()).toBe(0);
});
it("changed canonical HOME and paused approval both prevent capability admission", async () => {
	const w = world();
	const claim = { key: "rm:rm-12345678", session: w.f.helper.file, leaseId: "L1", epoch: 1 };
	await w.transport.requireHomeReady(claim, w.intent);
	w.f.home.append("queue", { v: 1, op: "pause", reason: "user", ts: 4 });
	await expect(w.transport.requireHomeReady(claim, w.intent)).rejects.toThrow("E_RPI_NEEDS_HOME");
	w.moveHome();
	await expect(w.transport.find(w.intent.opKey)).rejects.toThrow("E_RPI_UNKNOWN");
	expect(w.dispatches()).toBe(0);
});
