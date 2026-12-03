import { INBOX_HELPER_HOST_KEY, type InboxHelperHost } from "./inbox-helper-host.js";
import { readInboxHelperBranch } from "./inbox-helper-branch.js";

interface LeadThinkingMethods {
	leadThinking?(sessionId: string): { level?: string; source: string; reason?: string };
	applyLeadThinking?(sessionId: string, level: string): { level?: string; source: string; reason?: string };
}
export type QueueExtensionMethods = Partial<InboxHelperQueueMethods> & LeadThinkingMethods;

export function queueExtensionFacade(
	impl: QueueExtensionMethods & { validateRawToolInvocation?: unknown },
): QueueExtensionMethods {
	return {
		...inboxHelperQueueFacade(impl),
		...(impl.leadThinking && impl.applyLeadThinking
			? { leadThinking: impl.leadThinking, applyLeadThinking: impl.applyLeadThinking }
			: {}),
	};
}

export type InboxHelperQueueMethods = Pick<
	InboxHelperHost,
	| "inboxHelperBinding"
	| "inboxHelperIdentity"
	| "inboxHelperReply"
	| "inboxQueueAdd"
	| "consumeHelperAdd"
	| "inboxRelease"
>;

/** One existing queue-host facade. Partial capability installation is a wiring error. */
export function inboxHelperQueueFacade(
	impl: Partial<InboxHelperQueueMethods> & { validateRawToolInvocation?: unknown },
): Partial<InboxHelperQueueMethods> {
	const methods = [
		impl.inboxHelperBinding,
		impl.inboxHelperIdentity,
		impl.inboxHelperReply,
		impl.inboxQueueAdd,
		impl.consumeHelperAdd,
		impl.inboxRelease,
	];
	if (methods.every((method) => method === undefined)) return {};
	if (!methods.every((method) => typeof method === "function") || typeof impl.validateRawToolInvocation !== "function")
		throw new Error("E_RPI_HELPER_ENTRY");
	return {
		inboxHelperBinding: (sessionId) => impl.inboxHelperBinding!(sessionId),
		inboxHelperIdentity: (sessionId, entries) => impl.inboxHelperIdentity!(sessionId, entries),
		inboxHelperReply: (sessionId, sender, input, callId) => impl.inboxHelperReply!(sessionId, sender, input, callId),
		inboxQueueAdd: (sessionId, params) => impl.inboxQueueAdd!(sessionId, params),
		consumeHelperAdd: (home, bearer) => impl.consumeHelperAdd!(home, bearer),
		inboxRelease: (sessionId, need, note) => impl.inboxRelease!(sessionId, need, note),
	};
}
/** Full-branch provenance is checked even when the transport or session registration is missing. */
export function verifiedInboxHelperIdentity(
	sessionId: string,
	entries: Parameters<InboxHelperHost["inboxHelperIdentity"]>[1],
) {
	const branch = [...entries];
	const parsed = readInboxHelperBranch(branch);
	if (parsed.result === "invalid") throw Object.assign(new Error("E_RPI_HELPER_ENTRY"), { code: "E_RPI_HELPER_ENTRY" });
	const binding = installedInboxHelpers()?.inboxHelperIdentity?.(sessionId, branch);
	if ((parsed.result === "valid") !== Boolean(binding))
		throw Object.assign(new Error("E_RPI_HELPER_ENTRY"), { code: "E_RPI_HELPER_ENTRY" });
	return binding;
}
/** Look up the same frozen host object; no secondary registry or cached authority. */
export function installedInboxHelpers(): Partial<InboxHelperQueueMethods> | undefined {
	return (globalThis as Record<symbol, unknown>)[INBOX_HELPER_HOST_KEY] as Partial<InboxHelperQueueMethods> | undefined;
}
