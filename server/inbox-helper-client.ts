import type { HelperLaunchClient } from "./inbox-helper-launch.js";

export interface InboxHelperClientHost {
	/** Existing AgentService pseudo-client boundary; no helper queue/task is created. */
	withQueueClient<T>(clientId: string, action: (client: HelperLaunchClient) => Promise<T>): Promise<T>;
}

/** Per-session native client, never HOME's client or the shared queue worker lane. */
export function inboxHelperClient(host: InboxHelperClientHost, role: string, sessionId: string): HelperLaunchClient {
	if (!role || !sessionId) throw new Error("E_RPI_HELPER_ENTRY");
	const clientId = `inbox-helper:${encodeURIComponent(role)}:${encodeURIComponent(sessionId)}`;
	return {
		openTaskChat: (options, prepared) =>
			host.withQueueClient(clientId, (client) => client.openTaskChat(options, prepared)),
	};
}
