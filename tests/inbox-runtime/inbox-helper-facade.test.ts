import { afterEach, expect, it } from "vitest";
import { installQueueHost, QUEUE_HOST_KEY, type QueueHostImpl } from "../../server/queue-host.js";
import { inboxHelperBinding } from "../../server/inbox-helper-host.js";
import { inboxRepoFile } from "./inbox-repo-roots.js";

const identity = await import(inboxRepoFile("pi-identity", "inbox-helper/host.ts").href);
const memory = await import(inboxRepoFile("pi-openviking", "src/v2/specialist-zone.ts").href);
const decisions = await import(inboxRepoFile("pi-identity", "inbox-helper/decision.ts").href);
const globalHost = globalThis as Record<symbol, unknown>;
const previous = globalHost[QUEUE_HOST_KEY];
afterEach(() => {
	if (previous === undefined) delete globalHost[QUEUE_HOST_KEY];
	else globalHost[QUEUE_HOST_KEY] = previous;
});
const binding = { role: "beta", msgId: "rm-12345678", leaseId: "L1", epoch: 1, homeChat: "/fixture/home" };
function implementation(): QueueHostImpl {
	return {
		validateRawToolInvocation: () => ({ status: "unavailable" }),
		inboxHelperBinding: (id: string) => (id === "fixture-session" ? binding : undefined),
		inboxHelperIdentity: (id: string) => (id === "fixture-session" ? binding : undefined),
		inboxHelperReply: async () => ({ ok: false, error: "E_RPI_UNKNOWN" }),
		inboxRelease: async () => undefined,
		inboxQueueAdd: async () => ({ status: "refused", code: "E_RPI_UNKNOWN" }),
		consumeHelperAdd: () => undefined,
	} as unknown as QueueHostImpl;
}
function context() {
	const { role, ...inbox } = binding;
	return {
		sessionManager: {
			getSessionId: () => "fixture-session",
			getBranch: () => [
				{ type: "custom", customType: "identity", data: { v: 1, id: role, via: "inbox-helper", inbox } },
				{
					type: "custom",
					customType: "inbox-helper-seal",
					data: decisions.sealInboxHelper(null, ["read", "viking_read"], {}, {}),
				},
			],
		},
	};
}
it("actual frozen queue-host facade joins identity and OpenViking canonical helper readers", () => {
	const remove = installQueueHost(implementation());
	expect(Object.isFrozen(globalHost[QUEUE_HOST_KEY])).toBe(true);
	expect(inboxHelperBinding("fixture-session")).toEqual(binding);
	expect(identity.verifiedHelper(context(), {})?.id).toBe("beta");
	expect(memory.entryIdentityFromCtx(context())).toEqual({ id: "beta" });
	remove();
	expect(() => identity.verifiedHelper(context(), {})).toThrow();
	expect(memory.entryIdentityFromCtx(context())).toBe("unusable");
});
it("stale binding remains stale across installed facade and canonical memory refuses fallback", () => {
	const impl = implementation();
	impl.inboxHelperBinding = () => {
		throw Object.assign(new Error("E_RPI_STALE_LEASE"), { code: "E_RPI_STALE_LEASE" });
	};
	installQueueHost(impl);
	expect(() => identity.verifiedHelper(context(), {})).toThrow("E_RPI_STALE_LEASE");
	expect(memory.entryIdentityFromCtx(context())).toBe("unusable");
});
it("partial helper facade or missing raw-provenance callback cannot be installed", () => {
	const partial = implementation();
	delete partial.consumeHelperAdd;
	expect(() => installQueueHost(partial)).toThrow("E_RPI_HELPER_ENTRY");
	const noRaw = implementation();
	delete noRaw.validateRawToolInvocation;
	expect(() => installQueueHost(noRaw)).toThrow("E_RPI_HELPER_ENTRY");
});
it("ordinary host with no helper capability stays unchanged", () => {
	installQueueHost({} as QueueHostImpl);
	expect(inboxHelperBinding("fixture-session")).toBeUndefined();
});
