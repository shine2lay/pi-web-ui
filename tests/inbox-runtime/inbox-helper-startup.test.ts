import { writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { recoverHelperInput } from "../../server/inbox-helper-startup.js";
import { loadHelperAuthority } from "../../server/inbox-helper-authority.js";
import { helperPrompt } from "../../server/inbox-helper-launch.js";
import { B, chat, useGuardWorld } from "../unit/role-message-guard-host-harness.js";
import { inboxRepoFile } from "./inbox-repo-roots.js";
import { claimOf, setup } from "./inbox-world.js";

useGuardWorld();
it.each(["exact", "torn", "absent", "wrong epoch"])(
	"restart reconciles only qualified native input (%s)",
	async (mode) => {
		const f = await setup();
		const file = chat("startup-helper");
		const claim = claimOf(await f.runtime.claim(f.key, { kind: "helper", role: "beta", session: file }));
		const row = f.w.rm.byId(f.id)!;
		const payload = () => ({ msgId: f.id, sender: row.from.role, kind: row.kind, text: row.text });
		const root = dirname(fileURLToPath(inboxRepoFile("pi-identity", "config.ts")));
		const authority = await loadHelperAuthority(root, {
			binding: () => undefined,
			decideTool: async () => ({ allowed: false, code: "E_RPI_TOOL_DENIED" }),
		});
		const decisions = await import(inboxRepoFile("pi-identity", "inbox-helper/decision.ts").href);
		const entries: unknown[] = [
			{ type: "session", id: "fixture" },
			{
				type: "custom",
				customType: "identity",
				data: {
					v: 1,
					via: "inbox-helper",
					id: "beta",
					inbox: {
						msgId: f.id,
						leaseId: claim.leaseId,
						epoch: claim.epoch + (mode === "wrong epoch" ? 1 : 0),
						homeChat: B,
					},
				},
			},
		];
		entries.push({
			type: "custom",
			customType: "inbox-helper-seal",
			data: decisions.sealInboxHelper(null, ["read"], {}, {}),
		});
		if (mode !== "absent")
			entries.push({ type: "message", message: { role: "user", content: helperPrompt(payload()) } });
		writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n" + (mode === "torn" ? "{" : ""));
		f.runtime.ports.qualifiedOrphanHelper = (orphan) => recoverHelperInput(f.runtime, orphan, authority, payload);
		await f.runtime.recover();
		const view = f.runtime.read("beta");
		if (view.status !== "ok") throw new Error("fixture reader failed");
		expect(view.items[0].lifecycle.state).toBe(mode === "exact" ? "open" : "claimed");
		expect(f.w.rm.byId(f.id)?.replyId).toBeUndefined();
		expect(f.w.rm.byId(f.id)?.target).toBe(B); // Preserve previous HOME delivery facts.
	},
);
