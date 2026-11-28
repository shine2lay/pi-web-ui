import { afterEach, expect, it, vi } from "vitest";
import { configureInboxHelperReader } from "../../server/inbox-helper-branch.js";
import { verifiedInboxHelperIdentity } from "../../server/inbox-helper-queue-facade.js";
import { INBOX_HELPER_HOST_KEY } from "../../server/inbox-helper-host.js";
import { makeMessageRoleTool } from "../../server/role-message-tool.js";
import { roleMessageText } from "../../server/role-messages.js";
import { B, who, useGuardWorld } from "../unit/role-message-guard-host-harness.js";
import { inboxRepoFile } from "./inbox-repo-roots.js";
import { setup } from "./inbox-world.js";

const canonical = await import(inboxRepoFile("pi-identity", "inbox-helper/entry.ts").href);
const globals = globalThis as Record<symbol, unknown>;
const previous = globals[INBOX_HELPER_HOST_KEY];
useGuardWorld();
afterEach(() => {
	if (previous === undefined) delete globals[INBOX_HELPER_HOST_KEY];
	else globals[INBOX_HELPER_HOST_KEY] = previous;
});
const ordinary = { type: "custom", customType: "identity", data: { v: 1, id: "beta", via: "queue" } };
function branch(msgId: string) {
	return [
		{
			type: "custom",
			customType: "identity",
			data: { v: 1, id: "beta", via: "inbox-helper", inbox: { msgId, leaseId: "orphan", epoch: 1, homeChat: B } },
		},
		ordinary,
	];
}
it("before canonical bootstrap helper evidence denies the whole branch, ordinary nonhelper stays ordinary", () => {
	delete globals[INBOX_HELPER_HOST_KEY];
	expect(() => verifiedInboxHelperIdentity("orphan", branch("rm-fixture"))).toThrow("E_RPI_UNKNOWN");
	expect(verifiedInboxHelperIdentity("ordinary", [ordinary])).toBeUndefined();
});
it.each(["missing host", "unregistered session"])(
	"helper to ordinary tail with %s cannot dispatch ordinary send, native reply or approval",
	async (state) => {
		configureInboxHelperReader(canonical.readInboxHelperEntry);
		const h = await setup();
		const native = vi.fn();
		if (state === "missing host") delete globals[INBOX_HELPER_HOST_KEY];
		else globals[INBOX_HELPER_HOST_KEY] = { inboxHelperIdentity: () => undefined, inboxHelperReply: native };
		const guard = vi.spyOn(h.w.host, "send");
		const approval = vi.spyOn(h.w.host, "approval");
		const ordinarySend = vi.spyOn(h.w.rm, "send");
		const tool = makeMessageRoleTool({
			service: () => h.w.rm,
			guard: () => h.w.host,
			sender: () => who(h.w, "beta", B, roleMessageText(h.w.rm.byId(h.id)!)),
			helperReply: () => {
				verifiedInboxHelperIdentity("orphan", branch(h.id));
				return undefined;
			},
		});
		await expect(
			tool.execute(
				"reply",
				{ kind: "reply", to: "alpha", replyTo: h.id, text: "must not send" },
				undefined,
				undefined,
				{} as never,
			),
		).rejects.toThrow("E_RPI_HELPER_ENTRY");
		await expect(
			tool.execute("approval", { approval: { action: "request" } }, undefined, undefined, {} as never),
		).rejects.toThrow("E_RPI_HELPER_ENTRY");
		expect(guard).not.toHaveBeenCalled();
		expect(approval).not.toHaveBeenCalled();
		expect(ordinarySend).not.toHaveBeenCalled();
		expect(native).not.toHaveBeenCalled();
		expect(h.w.rm.byId(h.id)?.replyId).toBeUndefined();
	},
);
it("ordinary nonhelper native reply remains available with no helper host", async () => {
	configureInboxHelperReader(canonical.readInboxHelperEntry);
	delete globals[INBOX_HELPER_HOST_KEY];
	const h = await setup();
	const tool = makeMessageRoleTool({
		service: () => h.w.rm,
		guard: () => h.w.host,
		sender: () => who(h.w, "beta", B, roleMessageText(h.w.rm.byId(h.id)!)),
		helperReply: () => {
			expect(verifiedInboxHelperIdentity("ordinary", [ordinary])).toBeUndefined();
			return undefined;
		},
	});
	await tool.execute(
		"ordinary-reply",
		{ kind: "reply", to: "alpha", replyTo: h.id, text: "ordinary reply" },
		undefined,
		undefined,
		{} as never,
	);
	expect(typeof h.w.rm.byId(h.id)?.replyId).toBe("string");
});
