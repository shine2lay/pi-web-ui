import { expect, it } from "vitest";
import { InboxRuntime, type InboxQueuePort } from "../../server/inbox-runtime.js";
import { claimInboxHelper, taskInboxHelper } from "../../server/inbox-helper-coordinator.js";
import { B, chat, who, useGuardWorld } from "../unit/role-message-guard-host-harness.js";
import { fixture, plan } from "./inbox-queue-fixture.js";
import { claimOf, setup } from "./inbox-world.js";

useGuardWorld();
async function world() {
	const f = fixture();
	const port: InboxQueuePort = {
		homeSession: f.home.file,
		accept: async (intent) => {
			await f.home.command(f.mint(intent));
			return f.results.at(-1)!;
		},
		find: async (opKey) => {
			for (const task of f.home.state().tasks) {
				const inputs = task.origin?.inputs as Array<{ opKey?: string; payloadSha256?: string }> | undefined;
				const origin = inputs?.find((input) => input.opKey === opKey);
				if (origin?.payloadSha256) return { queuedTask: task.id, payloadSha256: origin.payloadSha256 };
			}
			return undefined;
		},
	};
	const h = await setup(port);
	const claim = claimOf(
		await claimInboxHelper(h.runtime, h.key, { kind: "helper", role: "beta", session: chat("recovery-helper") }),
	);
	return { h, claim, f, port };
}
it("canonical runtime entrypoints delegate helper claim and task to the single implementation", async () => {
	const h = await setup();
	const claim = await h.runtime.claim(h.key, { kind: "helper", role: "beta", session: chat("entry-helper") });
	expect(claim).toHaveProperty("leaseId");
	const w = await world();
	expect(await w.h.runtime.task(w.claim, plan, "operation")).toMatchObject({ status: "accepted" });
	expect(w.f.home.state().tasks).toHaveLength(1);
});
it("restart reconciles task journal without asking reply guard and leaves HOME a reply-only continuation", async () => {
	const w = await world();
	const accept = w.port.accept;
	w.port.accept = async (intent) => {
		await accept(intent);
		throw new Error("after card append");
	};
	await expect(taskInboxHelper(w.h.runtime, w.claim, plan, "operation")).rejects.toThrow("after card append");
	const resolved: string[] = [];
	w.h.runtime.ports.queue = (role) => {
		resolved.push(role);
		return role === "beta" ? w.port : undefined;
	};
	const restarted = new InboxRuntime(w.h.runtime.ports);
	await restarted.recover();
	expect(resolved.length > 0 && resolved.every((role) => role === "beta")).toBe(true);
	const view = restarted.read("beta");
	if (view.status !== "ok") throw new Error("unknown view");
	expect(view.items[0].lifecycle.effect).toMatchObject({
		kind: "task",
		status: "accepted",
		queuedTask: String(w.f.home.state().tasks[0].id),
	});
	expect(view.items[0].route).toBe("home_only");
	expect(view.items[0].lifecycle.receipt.semantic).toBeNull();
	const home = claimOf(await restarted.claim(w.h.key, { kind: "home", role: "beta", session: B }));
	expect(await restarted.task(home, plan, "second")).toMatchObject({ status: "refused", code: "E_RPI_CONFLICT" });
	const reply = { kind: "reply" as const, to: "alpha", replyTo: w.h.id, text: "Queued as task" };
	expect(await restarted.reply(home, who(w.h.w, "beta", B, ""), reply, "home-continuation")).toHaveProperty(
		"resultRef",
	);
	expect(await restarted.reply(home, who(w.h.w, "beta", B, ""), reply, "home-repeat")).toMatchObject({
		code: "E_RPI_ALREADY_REPLIED",
	});
	expect(w.f.home.state().tasks).toHaveLength(1);
});
it("HOME takeover after task acceptance fences old helper and retains original task id", async () => {
	const w = await world();
	await taskInboxHelper(w.h.runtime, w.claim, plan, "operation");
	const home = claimOf(await w.h.runtime.claim(w.h.key, { kind: "home", role: "beta", session: B }));
	expect(home.epoch).toBeGreaterThan(w.claim.epoch);
	expect(() => w.h.runtime.requireCurrent(w.claim)).toThrow("E_RPI_STALE_LEASE");
	await expect(taskInboxHelper(w.h.runtime, w.claim, plan, "late")).rejects.toThrow("E_RPI_STALE_LEASE");
	expect(
		await w.h.runtime.reply(
			w.claim,
			who(w.h.w, "beta", w.claim.session, ""),
			{ kind: "reply", to: "alpha", replyTo: w.h.id, text: "late continuation" },
			"late-reply",
		),
	).toMatchObject({ code: "E_RPI_STALE_LEASE" });
	expect(w.h.w.rm.byId(w.h.id)?.replyId).toBeUndefined();
	expect(w.f.home.state().tasks).toHaveLength(1);
});
it("HOME can take over a helper with no effect but skips an acceptance critical section", async () => {
	const w = await world();
	await w.h.runtime.coordinate(w.h.key, async () => {
		expect(await w.h.runtime.claim(w.h.key, { kind: "home", role: "beta", session: B })).toEqual({ skipped: true });
	});
	expect(await w.h.runtime.claim(w.h.key, { kind: "home", role: "beta", session: B })).toHaveProperty("leaseId");
	expect(() => w.h.runtime.requireCurrent(w.claim)).toThrow("E_RPI_STALE_LEASE");
});
it("qualified no-effect recovery preserves helper eligibility and permits a fresh fenced same-intent attempt", async () => {
	const w = await world();
	const accept = w.port.accept;
	w.port.accept = async () => {
		throw new Error("before card append");
	};
	await expect(taskInboxHelper(w.h.runtime, w.claim, plan, "operation")).rejects.toThrow("before card append");
	const restarted = new InboxRuntime(w.h.runtime.ports);
	await restarted.recover();
	const read = restarted.read("beta");
	if (read.status !== "ok") throw new Error("unknown view");
	expect(read.items[0].route).toBe("helper_eligible");
	expect(read.items[0].lifecycle).toMatchObject({ state: "open", lease: null, receipt: { semantic: null } });
	const next = claimOf(await restarted.claim(w.h.key, { kind: "helper", role: "beta", session: chat("retry-helper") }));
	w.port.accept = accept;
	expect(await restarted.task(next, plan, "not-a-new-operation")).toMatchObject({
		status: "accepted",
		replyOwed: true,
	});
	await expect(restarted.task(w.claim, plan, "late-old-helper")).rejects.toThrow("E_RPI_STALE_LEASE");
	const intents = restarted
		.audit("beta", "beta")
		.filter((line) => line.op === "effect_intent" && line.effect === "task");
	expect(intents.map((line) => (line.op === "effect_intent" ? line.opRef : ""))).toEqual(["operation", "operation"]);
	expect(w.f.home.state().tasks).toHaveLength(1);
	expect(w.h.w.rm.byId(w.h.id)?.replyId).toBeUndefined();
});
it("unknown task journal holds recovery and cannot be treated as a reply receipt", async () => {
	const w = await world();
	w.port.accept = async () => {
		throw new Error("before append");
	};
	await expect(taskInboxHelper(w.h.runtime, w.claim, plan, "operation")).rejects.toThrow("before append");
	w.port.find = async () => {
		throw new Error("unknown journal");
	};
	await new InboxRuntime(w.h.runtime.ports).recover();
	expect(w.h.runtime.audit("beta", "beta").some((line) => line.op === "effect_done")).toBe(false);
	expect(await w.h.runtime.claim(w.h.key, { kind: "home", role: "beta", session: B })).not.toHaveProperty("leaseId");
	expect(w.h.w.rm.byId(w.h.id)?.replyId).toBeUndefined();
});
