import { expect, it } from "vitest";
import { inboxHelperClient, type InboxHelperClientHost } from "../../server/inbox-helper-client.js";
import type { HelperLaunchClient } from "../../server/inbox-helper-launch.js";

it("same-role helpers use distinct native clients and overlap without the shared task lane", async () => {
	const clients: string[] = [];
	const active = new Set<string>();
	let overlap = 0;
	let release!: () => void;
	const together = new Promise<void>((resolve) => {
		release = resolve;
	});
	const prepared = { sessionManager: {} as never, tools: ["read"], current: () => true, accepted: () => {} };
	const options = { cwd: "/fixture", name: "helper", prompt: "", entries: [] };
	const host: InboxHelperClientHost = {
		async withQueueClient<T>(clientId: string, action: (client: HelperLaunchClient) => Promise<T>) {
			clients.push(clientId);
			active.add(clientId);
			overlap = Math.max(overlap, active.size);
			if (active.size === 2) release();
			try {
				await together;
				return await action({
					openTaskChat: async (gotOptions, gotPrepared) => {
						expect(gotOptions === options).toBe(true);
						expect(gotPrepared === prepared).toBe(true);
						return { sessionFile: `/fixture/${clientId}`, conversationId: clientId, started: Promise.resolve() };
					},
				});
			} finally {
				active.delete(clientId);
			}
		},
	};
	await Promise.all(["one", "two"].map((id) => inboxHelperClient(host, "beta", id).openTaskChat(options, prepared)));
	expect(clients).toEqual(["inbox-helper:beta:one", "inbox-helper:beta:two"]);
	expect(overlap).toBe(2);
	expect(active.size).toBe(0);
});
it("client identifiers cannot collide across role/session separators", () => {
	const ids: string[] = [];
	const host: InboxHelperClientHost = {
		withQueueClient: async (id) => {
			ids.push(id);
			throw new Error("fixture stopped");
		},
	};
	const prepared = { sessionManager: {} as never, tools: [], current: () => true, accepted: () => {} };
	const options = { cwd: "/fixture", name: "helper", prompt: "", entries: [] };
	return Promise.all([
		expect(inboxHelperClient(host, "a:b", "c").openTaskChat(options, prepared)).rejects.toThrow("fixture stopped"),
		expect(inboxHelperClient(host, "a", "b:c").openTaskChat(options, prepared)).rejects.toThrow("fixture stopped"),
	]).then(() => {
		expect(new Set(ids).size).toBe(2);
	});
});
