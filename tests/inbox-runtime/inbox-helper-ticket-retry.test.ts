import { expect, it } from "vitest";
import { InboxHelperTickets } from "../../server/inbox-helper-tickets.js";
import { claimInboxHelper, taskInboxHelper } from "../../server/inbox-helper-coordinator.js";
import { InboxRuntime, type InboxClaim, type InboxQueuePort } from "../../server/inbox-runtime.js";
import { chat, useGuardWorld } from "../unit/role-message-guard-host-harness.js";
import { fixture, plan } from "./inbox-queue-fixture.js";
import { claimOf, setup } from "./inbox-world.js";

useGuardWorld();
async function world() {
	const f = fixture();
	let claim: InboxClaim;
	let runtime: InboxRuntime;
	const broker = new InboxHelperTickets((c) => runtime.requireCurrent(c));
	f.host.consumeHelperAdd = (home, token) => broker.consumeHelperAdd(home, token);
	let unknown = false,
		burned = false,
		loseAck = false;
	const tokens: string[] = [];
	const refs: string[] = [];
	const port: InboxQueuePort = {
		homeSession: f.home.file,
		async find(opKey) {
			if (unknown) throw new Error("unreadable journal");
			for (const task of f.home.state().tasks) {
				const inputs = task.origin?.inputs as Array<{ opKey?: string; payloadSha256?: string }> | undefined;
				const input = inputs?.find((row) => row.opKey === opKey);
				if (input?.payloadSha256) return { queuedTask: task.id, payloadSha256: input.payloadSha256 };
			}
			return undefined;
		},
		accept: (intent, opRef) => {
			if (!opRef) throw new Error("stable operation reference missing");
			refs.push(opRef);
			return broker.accept(claim, intent, opRef, {
				find: port.find,
				requireHomeReady: async () => {
					const state = f.home.state();
					if (!state.autoApprove || state.pausedReason || state.hold || intent.homeSession !== f.home.file)
						throw new Error("E_RPI_NEEDS_HOME");
				},
				dispatch: async (home, token) => {
					expect(home).toBe(f.home.file);
					tokens.push(token);
					if (burned) {
						burned = false;
						broker.consumeHelperAdd(home, token);
						throw new Error("burned before append");
					}
					await f.home.command(token);
					if (loseAck) throw new Error("lost acknowledgement");
					return true;
				},
			});
		},
	};
	const h = await setup(port);
	runtime = h.runtime;
	claim = claimOf(
		await claimInboxHelper(runtime, h.key, { kind: "helper", role: "beta", session: chat("retry-helper") }),
	);
	return {
		h,
		f,
		broker,
		port,
		claim,
		tokens,
		refs,
		unknown: () => {
			unknown = true;
		},
		burn: () => {
			burned = true;
		},
		lose: () => {
			loseAck = true;
		},
	};
}
it("burned before append retries with fresh bearer and same nonsecret operation", async () => {
	const w = await world();
	w.burn();
	expect(await taskInboxHelper(w.h.runtime, w.claim, plan, "operation-one")).toMatchObject({
		status: "refused",
		code: "E_RPI_UNKNOWN",
	});
	expect(w.f.home.state().tasks).toHaveLength(0);
	expect(await taskInboxHelper(w.h.runtime, w.claim, plan, "ignored-retry-handle")).toMatchObject({
		status: "accepted",
		replyOwed: true,
	});
	expect(w.refs).toEqual(["operation-one", "operation-one"]);
	expect(w.tokens).toHaveLength(2);
	expect(w.tokens[0] === w.tokens[1]).toBe(false);
	for (const token of w.tokens) expect(w.broker.consumeHelperAdd(w.f.home.file, token)).toBeUndefined();
	expect(w.f.home.state().tasks).toHaveLength(1);
	const ledger = JSON.stringify(w.h.runtime.audit("beta", "beta"));
	for (const token of w.tokens) expect(ledger.includes(token)).toBe(false);
	expect(w.h.w.rm.byId(w.h.id)?.replyId).toBeUndefined();
});
it("lost acknowledgement returns journal task and retry mints no bearer", async () => {
	const w = await world();
	w.lose();
	const first = await taskInboxHelper(w.h.runtime, w.claim, plan, "operation-one");
	expect(first).toMatchObject({ status: "accepted" });
	expect(await taskInboxHelper(w.h.runtime, w.claim, plan, "retry")).toEqual(first);
	expect(w.tokens).toHaveLength(1);
	expect(w.f.home.state().tasks).toHaveLength(1);
});
it("unknown journal is never absence and mints zero tickets", async () => {
	const w = await world();
	w.unknown();
	await expect(taskInboxHelper(w.h.runtime, w.claim, plan, "operation-one")).rejects.toThrow("unreadable journal");
	expect(w.tokens).toHaveLength(0);
	expect(w.f.home.state().tasks).toHaveLength(0);
});
it("changed payload and ended lease cannot rebind an operation", async () => {
	const w = await world();
	w.burn();
	await taskInboxHelper(w.h.runtime, w.claim, plan, "operation-one");
	expect(await taskInboxHelper(w.h.runtime, w.claim, { ...plan, title: "changed" }, "retry")).toMatchObject({
		status: "refused",
		code: "E_RPI_CONFLICT",
	});
	await w.h.runtime.end(w.claim, "crashed");
	await expect(taskInboxHelper(w.h.runtime, w.claim, plan, "retry")).rejects.toThrow("E_RPI_STALE_LEASE");
	expect(w.tokens).toHaveLength(1);
	expect(w.f.home.state().tasks).toHaveLength(0);
});
it("late burned bearer and concurrent retry make one actual HOME card", async () => {
	const w = await world();
	w.burn();
	await taskInboxHelper(w.h.runtime, w.claim, plan, "operation-one");
	const old = w.tokens[0];
	await Promise.all([
		w.f.home.command(old),
		taskInboxHelper(w.h.runtime, w.claim, plan, "retry"),
		taskInboxHelper(w.h.runtime, w.claim, plan, "retry-two"),
	]);
	expect(w.f.home.state().tasks).toHaveLength(1);
	expect(w.tokens).toHaveLength(2);
});
it("restart preserves original ledger operation reference", async () => {
	const w = await world();
	w.burn();
	await taskInboxHelper(w.h.runtime, w.claim, plan, "operation-one");
	const restarted = new InboxRuntime(w.h.runtime.ports);
	expect(await taskInboxHelper(restarted, w.claim, plan, "new-handle")).toMatchObject({ status: "accepted" });
	expect(w.refs).toEqual(["operation-one", "operation-one"]);
	expect(w.f.home.state().tasks).toHaveLength(1);
});
