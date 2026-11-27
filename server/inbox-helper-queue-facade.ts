import type { InboxHelperHost } from "./inbox-helper-host.js";

export type InboxHelperQueueMethods = Pick<
	InboxHelperHost,
	"inboxHelperBinding" | "inboxQueueAdd" | "consumeHelperAdd"
>;

/** One existing queue-host facade. Partial capability installation is a wiring error. */
export function inboxHelperQueueFacade(
	impl: Partial<InboxHelperQueueMethods> & { validateRawToolInvocation?: unknown },
): Partial<InboxHelperQueueMethods> {
	const methods = [impl.inboxHelperBinding, impl.inboxQueueAdd, impl.consumeHelperAdd];
	if (methods.every((method) => method === undefined)) return {};
	if (!methods.every((method) => typeof method === "function") || typeof impl.validateRawToolInvocation !== "function")
		throw new Error("E_RPI_HELPER_ENTRY");
	return {
		inboxHelperBinding: (sessionId) => impl.inboxHelperBinding!(sessionId),
		inboxQueueAdd: (sessionId, params) => impl.inboxQueueAdd!(sessionId, params),
		consumeHelperAdd: (home, bearer) => impl.consumeHelperAdd!(home, bearer),
	};
}
