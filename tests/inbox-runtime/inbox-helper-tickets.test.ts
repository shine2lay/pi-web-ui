import { expect, it, vi } from "vitest";
import { InboxHelperTickets } from "../../server/inbox-helper-tickets.js";
import { claimInboxHelper, inboxEffectKey } from "../../server/inbox-helper-coordinator.js";
import { inboxDigest } from "../../server/inbox-home-reader.js";
import { chat, useGuardWorld } from "../unit/role-message-guard-host-harness.js";
import { claimOf, setup } from "./inbox-world.js";

useGuardWorld();
async function fixture() {
	const h = await setup();
	const claim = claimOf(
		await claimInboxHelper(h.runtime, h.key, { kind: "helper", role: "beta", session: chat("ticket-helper") }),
	);
	const broker = new InboxHelperTickets((c) => h.runtime.requireCurrent(c));
	const opKey = inboxEffectKey(h.key, "task");
	const payloadSha256 = inboxDigest({ title: "test" });
	const intent = {
		homeSession: "home-session",
		effectId: "a".repeat(64),
		opKey,
		payloadSha256,
		params: { title: "test" },
		requester: {
			kind: "role" as const,
			role: "alpha",
			id: h.id,
			message: "request" as const,
			via: "inbox-helper" as const,
			opKey,
			payloadSha256,
		},
	};
	return { h, claim, broker, intent };
}
it("192-bit transient ticket binds target, consumes once and settles once", async () => {
	const { broker, claim, intent } = await fixture();
	const finish = vi.fn();
	const token = broker.mint(claim, intent, finish, "operation-one");
	expect(token).toMatch(/^[0-9a-f]{48}$/);
	expect(broker.consumeHelperAdd("other-home", token)).toBeUndefined();
	const consumed = broker.consumeHelperAdd(intent.homeSession, token)!;
	expect(consumed.request).toEqual(intent);
	expect(broker.consumeHelperAdd(intent.homeSession, token)).toBeUndefined();
	const result = { status: "accepted" as const, queuedTask: 1, replyOwed: true as const, semanticReceipt: null };
	consumed.finish(result);
	consumed.finish(result);
	expect(finish).toHaveBeenCalledTimes(1);
});
it("ended lease cannot consume a ticket; no HOME effect callback runs", async () => {
	const { h, broker, claim, intent } = await fixture();
	const finish = vi.fn();
	const token = broker.mint(claim, intent, finish, "operation-one");
	await h.runtime.end(claim, "turn_ended_unanswered");
	expect(broker.consumeHelperAdd(intent.homeSession, token)).toBeUndefined();
	expect(finish).not.toHaveBeenCalled();
});
it("revoked capability refuses while its original lease still exists", async () => {
	const { broker, claim, intent } = await fixture();
	const token = broker.mint(claim, intent, vi.fn(), "operation-one");
	broker.revoke(claim);
	expect(broker.consumeHelperAdd(intent.homeSession, token)).toBeUndefined();
});
it("mint snapshots body; caller mutation cannot change HOME request", async () => {
	const { broker, claim, intent } = await fixture();
	const token = broker.mint(claim, intent, vi.fn(), "operation-one");
	intent.params.title = "changed";
	expect(broker.consumeHelperAdd("home-session", token)?.request.params.title).toBe("test");
});
