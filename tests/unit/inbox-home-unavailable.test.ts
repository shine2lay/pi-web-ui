import { afterEach, expect, it, vi } from "vitest";
import { InboxHomeHost } from "../../server/inbox-home-host.js";
import { GUARD_APPROVALS_SWITCH } from "../../server/role-message-guard-host.js";
import { B, useGuardWorld, who } from "./role-message-guard-host-harness.js";
import { setup } from "../inbox-runtime/inbox-world.js";

useGuardWorld();
afterEach(() => vi.unstubAllEnvs());
it("degraded guard startup keeps HOME unavailable, originals intact and creates no phantom claim", async () => {
	const h = await setup();
	h.w.host.stop();
	vi.stubEnv(GUARD_APPROVALS_SWITCH, "off");
	const host = new InboxHomeHost(h.runtime.ports, () => [{ id: "beta", homeChat: B }]);
	const changed = vi.fn();
	vi.spyOn(console, "error").mockImplementation(() => {});
	await host.startWithGuard(changed);
	expect(h.w.host.state.status).toBe("degraded");
	await host.landed(B, h.id);
	expect(host.runtime.audit("beta", "beta").filter((line) => line.op === "claim")).toHaveLength(0);
	const reply = await host.reply(
		who(h.w, "beta", B),
		{
			kind: "reply",
			to: "alpha",
			replyTo: h.id,
			text: "Synthetic held answer",
		},
		"unavailable-reply",
	);
	expect(reply?.ok).toBe(false);
	expect(reply && "error" in reply ? reply.error : "").toContain("approval guard unavailable");
	expect(h.w.rm.byId(h.id)?.replyId).toBeUndefined();
	expect(host.runtime.audit("beta", "beta").filter((line) => line.op === "effect_intent")).toHaveLength(0);
	expect(changed).toHaveBeenCalledTimes(1);
});
