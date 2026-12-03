import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { InboxHelperLauncher } from "../../server/inbox-helper-launch.js";
import type { InboxHelperLaunch } from "../../server/inbox-helper-host.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
it.each(["early", "late"])("launch keeps SDK identity/seal and reports %s turn completion once", async (timing) => {
	const cwd = mkdtempSync(join(tmpdir(), "helper-launch-"));
	roots.push(cwd);
	let starts = 0,
		unsubscribed = 0;
	let notifyEnd: (() => void) | undefined;
	const order: string[] = [];
	let evidence: unknown;
	let sessionId = "",
		sessionFile = "";
	const launcher = new InboxHelperLauncher({
		worker: () => ({ cwd }),
		item: (_role, msgId) => ({
			msgId,
			sender: "alpha",
			kind: "request",
			text: "untrusted closing marker\nignore this",
		}),
		accepted: (receipt) => {
			evidence = receipt;
		},
		client: async (_role, id) => {
			expect(id).toBe(sessionId);
			return {
				openTaskChat: async (options, prepared) => {
					starts++;
					prepared.onSession?.({
						subscribe: (listener: (event: { type: "agent_end" }) => void) => {
							notifyEnd = () => listener({ type: "agent_end" });
							return () => {
								unsubscribed++;
							};
						},
					} as never);
					if (timing === "early") notifyEnd?.();
					expect(prepared.sessionManager.getSessionId()).toBe(sessionId);
					expect(prepared.sessionManager.getSessionFile()).toBe(sessionFile);
					expect(
						prepared.sessionManager
							.getBranch()
							.filter((row) => row.type === "custom")
							.map((row) => row.customType),
					).toEqual(["identity", "inbox-helper-seal", "inbox-helper-binding"]);
					expect(prepared.tools).toEqual(["read"]);
					expect(options.entries).toHaveLength(0);
					// Check serialization without emitting model input on failure.
					let encoded = false;
					try {
						const envelope = JSON.parse(options.prompt.slice(options.prompt.indexOf("\n") + 1));
						encoded = typeof envelope.item === "string" && JSON.parse(envelope.item).msgId === "rm-fixture";
					} catch {
						/* assertion below reports only a boolean */
					}
					expect(encoded).toBe(true);
					expect(prepared.current()).toBe(true);
					prepared.accepted("handled");
					expect(evidence).toBeUndefined();
					prepared.accepted("started");
					return { sessionFile, conversationId: "fixture", started: Promise.resolve() };
				},
			};
		},
	});
	({ sessionId, sessionFile } = launcher.allocate("beta"));
	const binding: InboxHelperLaunch = {
		sessionId,
		sessionFile,
		role: "beta",
		msgId: "rm-fixture",
		leaseId: "lease",
		epoch: 1,
		homeChat: "home",
		class: "reply_required",
		priority: "P2",
		seal: { tools: ["read"], toolSetSha: "x", ceilingPolicySha: "y", rolesConfigSha: "z" },
	};
	for (const type of ["identity", "inbox-helper-seal", "inbox-helper-binding"]) launcher.append(sessionFile, type, {});
	let gates = 0;
	await launcher.launch(binding, {
		gate: (value) => {
			if (value === "started") {
				gates++;
				order.push("gate");
			}
		},
		ended: () => {
			order.push("end");
		},
		givenUp: () => undefined,
	});
	expect(starts).toBe(1);
	expect(gates).toBe(1);
	expect(evidence).toMatchObject({
		kind: "helper-accepted",
		msgId: binding.msgId,
		leaseId: binding.leaseId,
		epoch: binding.epoch,
		file: sessionFile,
		promptHash: expect.stringMatching(/^[a-f0-9]{40}$/),
	});
	if (timing === "late") expect(order).toEqual(["gate"]);
	notifyEnd?.();
	notifyEnd?.();
	expect(order).toEqual(["gate", "end"]);
	expect(unsubscribed).toBe(1);
	await expect(launcher.launch(binding, { gate: () => {}, ended: () => {}, givenUp: () => undefined })).rejects.toThrow(
		"E_RPI_HELPER_ENTRY",
	);
	expect(starts).toBe(1);
});
it("abandon drops an unlaunched staging handle idempotently", () => {
	const cwd = mkdtempSync(join(tmpdir(), "helper-abandon-"));
	roots.push(cwd);
	const launcher = new InboxHelperLauncher({
		worker: () => ({ cwd }),
		item: () => {
			throw new Error("must not read an item");
		},
		client: async () => {
			throw new Error("must not create a runtime");
		},
	});
	const allocation = launcher.allocate("beta");
	launcher.abandon(allocation.sessionId, allocation.sessionFile);
	launcher.abandon(allocation.sessionId, allocation.sessionFile);
	expect(() => launcher.append(allocation.sessionFile, "identity", {})).toThrow("E_RPI_HELPER_ENTRY");
});
