import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { RoleMessages, type RoleMessageHost } from "../../server/role-messages.js";
import type { HelperDeliveryDisposition } from "../../server/inbox-helper-delivery.js";
import { A, B, chat, clock, data, useGuardWorld, who, world } from "../unit/role-message-guard-host-harness.js";

useGuardWorld();
it("native delivery holds pending helpers and marks only qualified acceptance on the original", async () => {
	const w = await world();
	const deliver = vi.fn(async () => ({ ok: true as const }));
	let disposition: HelperDeliveryDisposition = { kind: "defer" };
	const select = vi.fn(async () => disposition);
	const host: RoleMessageHost = {
		roles: () => w.roles,
		chatState: () => "working",
		deliver,
		note: deliver,
		helperDelivery: select,
	};
	const store = new RoleMessages(join(data, "helper-delivery.json"), host, clock);
	try {
		const sent = store.send(who(w, "alpha", A), { to: "beta", kind: "request", text: "Fixture original" });
		if (!sent.ok) throw new Error("fixture send refused");
		const id = sent.record.id;
		await store.tick();
		expect(store.byId(id)?.state).toBe("waiting");
		expect(deliver).not.toHaveBeenCalled();
		const helper = chat("transport-helper");
		disposition = {
			kind: "helper-accepted",
			msgId: id,
			leaseId: "helper-lease",
			epoch: 1,
			file: helper,
			promptHash: "a".repeat(40),
		};
		await store.tick();
		await store.tick();
		expect(store.byId(id)).toMatchObject({
			id,
			text: "Fixture original",
			from: { role: "alpha" },
			to: { role: "beta" },
			target: helper,
			targetChat: "inbox helper",
			helperTransport: { leaseId: "helper-lease", epoch: 1, file: helper, promptHash: "a".repeat(40) },
			state: "delivered",
			sends: 1,
		});
		expect(store.byId(id)?.replyId).toBeUndefined();
		expect(store.rows(Number.POSITIVE_INFINITY)).toHaveLength(1);
		expect(select).toHaveBeenCalledWith(expect.objectContaining({ id }), B);
		expect(deliver).not.toHaveBeenCalled();
	} finally {
		store.stop();
	}
});
