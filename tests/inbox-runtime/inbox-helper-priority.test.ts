import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { InboxHomeHost } from "../../server/inbox-home-host.js";
import { composePriorityHelpers } from "../../server/inbox-helper-priority.js";
import { RoleMessages } from "../../server/role-messages.js";
import { A, B, clock, data, useGuardWorld, who, world } from "../unit/role-message-guard-host-harness.js";
import { inboxRepoFile } from "./inbox-repo-roots.js";

useGuardWorld();
it("installed baseline refuses composition before accessing the priority runtime", async () => {
	const w = await world();
	const priority = new InboxHomeHost(
		{
			roleMessagesFile: join(data, "role-messages.json"),
			ledgerFile: join(data, "unused-ledger.jsonl"),
			messages: w.rm,
			guard: w.host,
			now: clock,
		},
		() => w.roles,
		"temporary_native_baseline",
	);
	await expect(composePriorityHelpers({ priority } as Parameters<typeof composePriorityHelpers>[0])).rejects.toThrow(
		"E_RPI_HOME_ONLY",
	);
});
it("isolated priority composition accepts the original through the native delivery scan", async () => {
	const w = await world();
	const home = vi.fn(async () => ({ ok: true as const }));
	const file = join(data, "helper-priority-messages.json");
	let composed: Awaited<ReturnType<typeof composePriorityHelpers>>;
	const messages = new RoleMessages(
		file,
		{
			roles: () => w.roles,
			chatState: () => "working",
			deliver: home,
			note: home,
			helperDelivery: (row, target) => composed.helperDelivery(row, target),
		},
		clock,
	);
	try {
		const priority = new InboxHomeHost(
			{
				roleMessagesFile: file,
				ledgerFile: join(data, "helper-priority-ledger.jsonl"),
				messages,
				guard: w.host,
				now: clock,
			},
			() => w.roles,
		);
		composed = await composePriorityHelpers({
			priority,
			queueRoot: dirname(fileURLToPath(inboxRepoFile("pi-queue", "helper-launch.ts"))),
			defaults: { read: async () => ({ cwd: data, same: {} }), now: clock, wake: () => {} },
			queueHost: { home: (role) => (role === "beta" ? B : undefined), dispatch: async () => false },
			admission: (role, homeChat) => ({ role, homeChat, homeWorking: true, k: 3 }),
			launcher: {
				item: (_role, id) => {
					const row = messages.byId(id)!;
					return { msgId: id, sender: row.from.role, kind: row.kind, text: row.text };
				},
				client: async () => ({
					openTaskChat: async (_options, prepared) => {
						if (!prepared.current()) throw new Error("fixture stale before preflight");
						prepared.accepted("started");
						return {
							sessionFile: prepared.sessionManager.getSessionFile()!,
							conversationId: "fixture",
							started: Promise.resolve(),
						};
					},
				}),
			},
			lifecycle: {
				capacity: () => 3,
				seal: async () => ({
					tools: ["read"],
					toolSetSha: "fixture",
					ceilingPolicySha: "fixture",
					rolesConfigSha: "fixture",
				}),
				decideTool: async () => ({ allowed: false, code: "E_RPI_TOOL_DENIED" }),
				working: () => false,
				close: async () => true,
				archive: async () => {},
			},
		});
		const sent = messages.send(who(w, "alpha", A), { to: "beta", kind: "request", text: "Fixture original" });
		if (!sent.ok) throw new Error("fixture send refused");
		await priority.refresh();
		await vi.waitFor(async () => {
			await messages.tick();
			expect(messages.byId(sent.record.id)?.state).toBe("delivered");
		});
		const row = messages.byId(sent.record.id)!;
		expect(row.helperTransport).toBeDefined();
		expect(row.replyId).toBeUndefined();
		expect(priority.runtime.audit("beta", "beta").filter((line) => line.op === "claim")).toHaveLength(1);
		expect(home).not.toHaveBeenCalled();
	} finally {
		messages.stop();
	}
});
