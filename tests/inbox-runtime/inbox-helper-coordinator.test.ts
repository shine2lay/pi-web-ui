import { expect, it } from "vitest";
import { claimInboxHelper, taskInboxHelper } from "../../server/inbox-helper-coordinator.js";
import type { InboxQueuePort } from "../../server/inbox-runtime.js";
import { B, chat, useGuardWorld } from "../unit/role-message-guard-host-harness.js";
import { fixture, plan } from "./inbox-queue-fixture.js";
import { claimOf, setup } from "./inbox-world.js";

useGuardWorld();
function actualQueue() {
	const f = fixture();
	const port: InboxQueuePort = {
		homeSession: f.home.file,
		async accept(intent) {
			await f.home.command(f.mint(intent));
			const result = f.results.at(-1);
			if (!result) throw new Error("HOME acceptance missing");
			return result;
		},
		async find(opKey) {
			for (const task of f.home.state().tasks) {
				const inputs = task.origin?.inputs as Array<{ opKey?: string; payloadSha256?: string }> | undefined;
				const input = inputs?.find((row) => row.opKey === opKey);
				if (input?.payloadSha256) return { queuedTask: task.id, payloadSha256: input.payloadSha256 };
			}
			return undefined;
		},
	};
	return { f, port };
}
async function world() {
	const { f, port } = actualQueue();
	const h = await setup(port);
	const lease = claimOf(
		await claimInboxHelper(h.runtime, h.key, { kind: "helper", role: "beta", session: chat("helper-coordinator") }),
	);
	return { h, lease, f, port };
}
it("actual canonical lock admits only one concurrent helper", async () => {
	const h = await setup();
	const results = await Promise.all(
		["one", "two"].map((name) =>
			claimInboxHelper(h.runtime, h.key, { kind: "helper", role: "beta", session: chat(name) }),
		),
	);
	expect(results.filter((result) => "leaseId" in result)).toHaveLength(1);
	expect(results.filter((result) => "code" in result)).toEqual([{ code: "E_RPI_CLAIMED" }]);
});
it("actual HOME queue accepts once across concurrent retries; original remains unanswered", async () => {
	const { h, lease, f } = await world();
	const results = await Promise.all(
		["attempt-one", "attempt-two"].map((ref) => taskInboxHelper(h.runtime, lease, plan, ref)),
	);
	expect(results[0]).toMatchObject({ status: "accepted", replyOwed: true, semanticReceipt: null });
	expect(results[1]).toEqual(results[0]);
	expect(f.home.state().tasks).toHaveLength(1);
	expect(f.helper.state().tasks).toHaveLength(0);
	expect(h.w.rm.byId(h.id)?.replyId).toBeUndefined();
	const read = h.runtime.read("beta");
	if (read.status !== "ok") throw new Error("read failed");
	expect(read.items[0].lifecycle.receipt.semantic).toBeNull();
	expect(read.items[0].lifecycle.effect?.queuedTask).toBe(String(f.home.state().tasks[0].id));
});
it("after-append crash retry finds same task without reacceptance", async () => {
	const { h, lease, f, port } = await world();
	const normal = port.accept;
	let calls = 0;
	port.accept = async (intent) => {
		calls++;
		await normal(intent);
		throw new Error("injected post-append crash");
	};
	await expect(taskInboxHelper(h.runtime, lease, plan, "first")).rejects.toThrow("injected post-append crash");
	port.accept = async (intent) => {
		calls++;
		return normal(intent);
	};
	expect(await taskInboxHelper(h.runtime, lease, plan, "retry")).toMatchObject({
		status: "accepted",
		queuedTask: f.home.state().tasks[0].id,
	});
	expect(calls).toBe(1);
	expect(f.home.state().tasks).toHaveLength(1);
	expect(h.w.rm.byId(h.id)?.replyId).toBeUndefined();
});
it("changed body conflicts and HOME skips key while journal acceptance holds lock", async () => {
	const { h, lease, f, port } = await world();
	const normal = port.accept;
	port.accept = async (intent) => {
		expect(await h.runtime.claim(h.key, { kind: "home", role: "beta", session: B })).toEqual({ skipped: true });
		return normal(intent);
	};
	await taskInboxHelper(h.runtime, lease, plan, "first");
	expect(await taskInboxHelper(h.runtime, lease, { ...plan, title: "changed" }, "retry")).toMatchObject({
		status: "refused",
		code: "E_RPI_CONFLICT",
		queuedTask: f.home.state().tasks[0].id,
	});
	expect(f.home.state().tasks).toHaveLength(1);
});
