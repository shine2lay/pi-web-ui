import { appendFileSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { loadHelperAuthority } from "../../server/inbox-helper-authority.js";
const rawAdapter = process.env.INBOX_RAW_ADAPTER;
const identityRoot = process.env.INBOX_IDENTITY_ROOT;
if (!rawAdapter || !identityRoot)
	throw new Error("INBOX_RAW_ADAPTER and INBOX_IDENTITY_ROOT required for helper host transport");
const { createToolRawInvocationStore } = await import(pathToFileURL(rawAdapter).href);
import { expect, it, vi } from "vitest";
import { inboxRepoFile } from "./inbox-repo-roots.js";
const { canonSha, sortNames, toolSetSha } = (await import(
	inboxRepoFile("pi-identity", "specialists/canon.ts").href
)) as typeof import("../../../pi-identity/specialists/canon.ts");
import {
	InboxHelperHost,
	inboxHelperBinding,
	INBOX_HELPER_HOST_KEY,
	type InboxHelperHostPorts,
	type InboxHelperRegistryHost,
} from "../../server/inbox-helper-host.js";
import { runQueueCloseChat, type QueueCloseHostContext } from "../../server/queue-chat-lane.js";
import { A, B, chat, send, who, useGuardWorld } from "../../tests/unit/role-message-guard-host-harness.js";
import { setup } from "./inbox-world.js";
import { caseOf } from "./inbox-corpora.js";
import { fixture as queueFixture, plan } from "./inbox-queue-fixture.js";
import { makeMessageRoleTool } from "../../server/role-message-tool.js";
import { makeInboxReleaseTool } from "../../server/inbox-helper-release-tool.js";
import { InboxHelperController } from "../../server/inbox-helper-controller.js";
import { selectHelperHomeHandoff } from "../../server/inbox-helper-handoff.js";
import { configuredHelperAdmission } from "../../server/inbox-helper-policy.js";
import { defaultSettings, parseRoleConfig } from "../../server/identity-config.js";
import { installQueueHost, type QueueHostImpl } from "../../server/queue-host.js";
import { roleMessageText } from "../../server/role-messages.js";

useGuardWorld();
async function hostFixture(queue?: import("../../server/inbox-runtime.js").InboxQueuePort) {
	const h = await setup(queue);
	const sessions = new Map<string, string>();
	const launched: string[] = [];
	const closed: string[] = [];
	const archived: string[] = [];
	let busy = false;
	let closeFails = false;
	let serial = 0;
	let host: InboxHelperHost;
	const closeHost: QueueCloseHostContext = {
		clients: new Map([
			[
				"fixture",
				{
					releaseQueueChat: (file) => {
						if (closeFails) return false;
						closed.push(file);
						return true;
					},
				},
			],
		]),
		stateStore: { removeRecent: () => {} },
		queueSessionFor: () => null,
		queueLaneRoles: { roleOfHomeChat: () => "beta" },
	};
	const tools = sortNames(["read", "message_role", "inbox_release"]);
	const seal = {
		tools,
		toolSetSha: toolSetSha(tools),
		ceilingPolicySha: canonSha({ allowed: tools }),
		rolesConfigSha: canonSha({ beta: {} }),
	};
	const ports: InboxHelperHostPorts = {
		runtime: h.runtime,
		prepare: async () => true,
		capacity: () => 3,
		abandon: () => {},
		home: (role) => (role === "beta" ? (queue?.homeSession ?? B) : undefined),
		allocate: () => {
			const id = `helper-${++serial}`;
			const file = chat(id);
			sessions.set(id, file);
			return { sessionId: id, sessionFile: file };
		},
		// Fixed external resolver responses exercise host delegation, never duplicate its policy.
		seal: vi.fn(async () => seal),
		decideTool: vi.fn(async () => ({ allowed: false as const, code: "E_RPI_TOOL_DENIED" })),
		append: (file, customType, data) =>
			appendFileSync(file, `${JSON.stringify({ type: "custom", customType, data })}\n`),
		launch: async (binding, hooks) => {
			expect(host.inboxHelperBinding(binding.sessionId)?.leaseId).toBe(binding.leaseId);
			const entries = readFileSync(binding.sessionFile, "utf8")
				.split("\n")
				.filter(Boolean)
				.map((line) => JSON.parse(line));
			expect(
				entries
					.filter((e) => e.type === "custom")
					.map((e) => e.customType)
					.slice(0, 3),
			).toEqual(["identity", "inbox-helper-seal", "inbox-helper-binding"]);
			const identity = entries.find((e) => e.customType === "identity").data;
			expect(Object.keys(identity).sort()).toEqual(["id", "inbox", "v", "via"]);
			expect(identity.via).toBe("inbox-helper");
			expect(identity.inbox.leaseId).toBe(binding.leaseId);
			expect(entries.find((e) => e.customType === "inbox-helper-seal").data).toEqual(seal);
			expect(
				h.runtime.audit("beta", "beta").some((line) => line.op === "claim" && line.leaseId === binding.leaseId),
			).toBe(true);
			launched.push(binding.sessionId);
			hooks.gate("started");
			hooks.ended();
		},
		working: () => busy,
		close: (id) => runQueueCloseChat(closeHost, sessions.get(id)!, () => {}),
		archive: async (id) => {
			archived.push(id);
		},
	};
	host = new InboxHelperHost(ports);
	// External fixture transport only: capture original events and resolve actual dependency APIs.
	// Production never substitutes this wrapper for the real SDK pre-prepare event subscription.
	const originals = createToolRawInvocationStore();
	const dispatches = new Map<string, (original: unknown) => Promise<unknown>>();
	ports.entries = (id) =>
		readFileSync(sessions.get(id)!, "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line));
	ports.registeredDispatch = (id, name) => dispatches.get(`${id}:${name}`);
	ports.authority = await loadHelperAuthority(identityRoot!, {
		binding: (id) => host.inboxHelperBinding(id),
		validateRawToolInvocation: (sessionId, toolCallId, toolName) =>
			originals.validate(
				{ sessionId, toolCallId, toolName },
				{
					type: "object",
					properties: { path: { type: "string" } },
					additionalProperties: false,
				},
			),
		decideTool: (id, name, original) => ports.decideTool(id, name, original),
	});
	const call = host.call.bind(host);
	let callSerial = 0;
	host.call = async (sessionId, name, args, dispatch) => {
		const toolCallId = `external-fixture-${++callSerial}`;
		originals.capture(sessionId, { type: "tool_execution_start", toolCallId, toolName: name, args });
		dispatches.set(`${sessionId}:${name}`, dispatch);
		try {
			return await call(sessionId, name, args, dispatch, toolCallId);
		} finally {
			originals.release({ sessionId, toolCallId, toolName: name });
		}
	};
	return {
		h,
		host,
		ports,
		launched,
		closed,
		archived,
		sessions,
		busy: (v: boolean) => {
			busy = v;
		},
		failClose: (v: boolean) => {
			closeFails = v;
		},
	};
}
it("GREEN inert global H1 accessor provides no fabricated binding", () => {
	expect(inboxHelperBinding("unbound-session")).toBeUndefined();
});
it.each(["live", "stale", "unknown"])("H1 installed queue-host transport preserves %s binding result", (state) => {
	const globals = globalThis as Record<symbol, unknown>;
	const previous = globals[INBOX_HELPER_HOST_KEY];
	const binding = { role: "beta", msgId: "rm-00000001", leaseId: "L1", epoch: 1, homeChat: B };
	const host: InboxHelperRegistryHost = {
		inboxHelperBinding: () => {
			if (state === "live") return binding;
			throw Object.assign(new Error("Fixture host authority"), {
				code: state === "stale" ? "E_RPI_STALE_LEASE" : "E_RPI_UNKNOWN",
			});
		},
	};
	globals[INBOX_HELPER_HOST_KEY] = host;
	try {
		if (state === "live") expect(inboxHelperBinding("fixture")).toEqual(binding);
		else {
			let code: unknown;
			try {
				inboxHelperBinding("fixture");
			} catch (error) {
				code = (error as { code?: unknown }).code;
			}
			expect(code).toBe(state === "stale" ? "E_RPI_STALE_LEASE" : "E_RPI_UNKNOWN");
		}
	} finally {
		if (previous === undefined) delete globals[INBOX_HELPER_HOST_KEY];
		else globals[INBOX_HELPER_HOST_KEY] = previous;
	}
});
it("H1 claim and three binding entries precede launch; same role capped at three", async () => {
	caseOf("helper", "C-HSPAWN-11");
	const f = await hostFixture();
	for (let n = 0; n < 3; n++) expect((await send(f.h.w, "alpha", A, "beta")).ok).toBe(true);
	await Promise.all([
		f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 }),
		f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 }),
	]);
	expect(f.launched.length).toBe(3);
	expect(new Set(f.launched).size).toBe(3);
	expect(f.host.live("beta")).toBe(3);
	expect(f.ports.seal).toHaveBeenCalled();
});
it("canonical owner-configured four reaches real helper admission without a fifth slot", async () => {
	const f = await hostFixture();
	for (let n = 0; n < 4; n++) expect((await send(f.h.w, "alpha", A, "beta")).ok).toBe(true);
	const role = { id: "beta", homeChat: B, role: parseRoleConfig({ inbox: { helpers: 4 } }, defaultSettings()) };
	const admission = configuredHelperAdmission(role, true);
	f.ports.capacity = () => configuredHelperAdmission(role, true).k;
	await Promise.all([f.host.admit(admission), f.host.admit(admission)]);
	expect(f.host.live("beta")).toBe(4);
	expect(f.h.runtime.audit("beta", "beta").filter((line) => line.op === "claim")).toHaveLength(4);
});
it.each(["preparation", "claim"])("owner lowering capacity during %s creates no fourth helper", async (point) => {
	const f = await hostFixture();
	for (let n = 0; n < 4; n++) expect((await send(f.h.w, "alpha", A, "beta")).ok).toBe(true);
	let capacity: 3 | 4 = 4,
		preparations = 0;
	Object.assign(f.ports, { capacity: () => capacity });
	f.ports.prepare = async () => {
		if (++preparations === 4 && point === "preparation") capacity = 3;
		return true;
	};
	const allocate = f.ports.allocate;
	f.ports.allocate = (role) => {
		const result = allocate(role);
		if (preparations === 4 && point === "claim")
			queueMicrotask(() => {
				capacity = 3;
			});
		return result;
	};
	await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 4 });
	expect(f.host.live("beta")).toBe(3);
	expect(f.h.runtime.audit("beta", "beta").filter((line) => line.op === "claim")).toHaveLength(3);
});
it("deferred worker defaults leave the original unclaimed and create no chat", async () => {
	const f = await hostFixture();
	f.ports.prepare = async () => false;
	const allocate = vi.spyOn(f.ports, "allocate");
	expect(await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 })).toEqual([]);
	expect(allocate).not.toHaveBeenCalled();
	expect(f.h.runtime.audit("beta", "beta")).toHaveLength(0);
	expect(f.h.w.rm.byId(f.h.id)?.replyId).toBeUndefined();
});
it("C-HSPAWN-2 idle HOME and one request writes no helper entries", async () => {
	caseOf("helper", "C-HSPAWN-2");
	const f = await hostFixture();
	expect(await f.host.admit({ role: "beta", homeChat: B, homeWorking: false, k: 3 })).toHaveLength(0);
	expect(f.sessions.size).toBe(0);
	expect(f.h.runtime.audit("beta", "beta")).toHaveLength(0);
});
it.each([true, false])(
	"controller holds a concurrent original and requires matching preflight evidence (%s)",
	async (matches) => {
		const f = await hostFixture();
		const row = f.h.w.rm.byId(f.h.id)!;
		const controller = new InboxHelperController(f.host, (role) => ({ role, homeChat: B, homeWorking: true, k: 3 }));
		let finish!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			finish = resolve;
		});
		f.ports.launch = async (binding, hooks) => {
			entered();
			await gate;
			hooks.gate("started");
			controller.accepted({
				kind: "helper-accepted",
				msgId: binding.msgId,
				leaseId: binding.leaseId,
				epoch: binding.epoch + (matches ? 0 : 1),
				file: binding.sessionFile,
				promptHash: "a".repeat(40),
			});
		};
		const selecting = controller.select(row, B);
		await started;
		try {
			expect(await controller.select(row, B)).toEqual({ kind: "defer" });
		} finally {
			finish();
		}
		expect(await selecting).toMatchObject({ kind: matches ? "helper-accepted" : "defer" });
		expect(f.h.runtime.audit("beta", "beta").filter((line) => line.op === "claim")).toHaveLength(1);
	},
);
it("pending native preflight refuses after deliberate HOME takeover without releasing HOME's lease", async () => {
	const f = await hostFixture();
	const observations: (string | undefined)[] = [];
	f.ports.launch = async (_binding, hooks) => {
		observations.push(hooks.givenUp());
		await f.h.runtime.claim(f.h.key, { kind: "home", role: "beta", session: B });
		observations.push(hooks.givenUp());
		throw new Error("native freshness refused");
	};
	expect(await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 })).toEqual([]);
	expect(observations).toEqual([undefined, "E_RPI_STALE_LEASE"]);
	const lines = f.h.runtime.audit("beta", "beta");
	expect(lines.filter((line) => line.op === "release")).toHaveLength(0);
	expect(lines.filter((line) => line.op === "claim").at(-1)).toMatchObject({ holder: { kind: "home", session: B } });
});
it("C-HSPAWN-13 launch failure releases claim and records crashed/spawn_failed", async () => {
	caseOf("helper", "C-HSPAWN-13");
	const f = await hostFixture();
	f.ports.launch = async () => {
		throw new Error("Injected creation failure");
	};
	await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const lines = f.h.runtime.audit("beta", "beta");
	expect(lines.some((l) => l.op === "release" && l.reason === "spawn_failed")).toBe(true);
	expect(lines.some((l) => l.op === "attempt" && l.outcome === "crashed" && l.cause === "spawn_failed")).toBe(true);
	expect(f.host.live("beta")).toBe(0);
});
it.each(["bash", "queue_reply", "dynamic_late_tool"])(
	"H2 %s denied before dispatch by canonical decision port",
	async (name) => {
		caseOf("helper", "C-HTOOL-2");
		const f = await hostFixture();
		const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
		const dispatch = vi.fn(async () => undefined);
		expect(await f.host.call(helper.sessionId, name, {}, dispatch)).toEqual({
			allowed: false,
			code: "E_RPI_TOOL_DENIED",
		});
		expect(dispatch).not.toHaveBeenCalled();
	},
);
it("H2 every allowed-name call uses current canonical decision; denial is not bypassed", async () => {
	caseOf("helper", "C-HTOOL-6");
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const dispatch = vi.fn(async () => undefined);
	f.ports.decideTool = vi.fn(async () => ({ allowed: true as const }));
	expect(await f.host.call(helper.sessionId, "read", { path: "/fixture" }, dispatch)).toEqual({ allowed: true });
	expect(dispatch).toHaveBeenCalledTimes(1);
	f.ports.decideTool = vi.fn(async () => ({ allowed: false as const, code: "E_RPI_TOOL_DENIED" }));
	expect(await f.host.call(helper.sessionId, "read", { path: "/fixture" }, dispatch)).toEqual({
		allowed: false,
		code: "E_RPI_TOOL_DENIED",
	});
	expect(f.ports.decideTool).toHaveBeenCalledWith(helper.sessionId, "read", { path: "/fixture" });
	expect(dispatch).toHaveBeenCalledTimes(1);
});
it("H4 working chat never closes; failed close retries without re-launch", async () => {
	caseOf("helper", "C-HCLOSE-1");
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	f.busy(true);
	await f.host.end(helper.sessionId, "turn_ended_unanswered");
	expect(f.closed).toHaveLength(0);
	f.busy(false);
	f.failClose(true);
	await f.host.reconcile();
	expect(f.host.live("beta")).toBe(1);
	f.failClose(false);
	await f.host.reconcile();
	await f.host.reconcile();
	expect(f.closed).toHaveLength(1);
	expect(f.archived).toEqual([helper.sessionId]);
	expect(f.launched).toHaveLength(1);
	expect(f.host.live("beta")).toBe(0);
});
it("H3 release need routes same original HOME, no semantic answer", async () => {
	caseOf("helper", "C-HREL-6");
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	await f.host.release(helper.sessionId, "owner_consent");
	const read = f.h.runtime.read("beta");
	if (read.status !== "ok") throw new Error("Expected whole read");
	const item = read.items.find((i) => i.key === f.h.key)!;
	expect(item.route).toBe("home_only");
	expect(item.effectivePriority).toBe("P1");
	expect(item.lifecycle.receipt.semantic).toBeNull();
	expect(f.h.w.rm.byId(f.h.id)?.replyId).toBeUndefined();
});

it("restores registry from actual branch and canonical current lease without a new claim", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const before = f.h.runtime.audit("beta", "beta").length;
	const restored = new InboxHelperHost(f.ports);
	restored.restore(helper.sessionId, helper.sessionFile);
	restored.restore(helper.sessionId, helper.sessionFile);
	expect(restored.inboxHelperBinding(helper.sessionId)).toEqual(f.host.inboxHelperBinding(helper.sessionId));
	expect(restored.live("beta")).toBe(1);
	expect(f.h.runtime.audit("beta", "beta")).toHaveLength(before);
});
it("production call without original invocation provenance refuses before dispatch", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const dispatch = vi.fn(async () => undefined);
	expect(
		await InboxHelperHost.prototype.call.call(f.host, helper.sessionId, "read", { path: "unproven" }, dispatch),
	).toEqual({ allowed: false, code: "E_RPI_TOOL_DENIED" });
	expect(dispatch).not.toHaveBeenCalled();
});
it("current branch is reread and a later identity cannot downgrade the helper", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	f.ports.append(helper.sessionFile, "identity", { v: 1, id: "beta", via: "queue" });
	const dispatch = vi.fn(async () => undefined);
	expect((await f.host.call(helper.sessionId, "read", { path: "file" }, dispatch)).allowed).toBe(false);
	expect(dispatch).not.toHaveBeenCalled();
});
it("actual helper host routes task acceptance through secret capability to native HOME once", async () => {
	const q = queueFixture();
	let host: InboxHelperHost;
	const queue: import("../../server/inbox-runtime.js").InboxQueuePort = {
		homeSession: q.home.file,
		accept: (intent, opRef) => host.acceptTask(intent, opRef),
		find: async (opKey) => {
			for (const task of q.home.state().tasks) {
				const inputs = task.origin?.inputs as Array<{ opKey?: string; payloadSha256?: string }> | undefined;
				const origin = inputs?.find((input) => input.opKey === opKey);
				if (origin?.payloadSha256) return { queuedTask: task.id, payloadSha256: origin.payloadSha256 };
			}
			return undefined;
		},
	};
	const f = await hostFixture(queue);
	const roles: string[] = [];
	f.h.runtime.ports.queue = (role) => {
		roles.push(role);
		return role === "beta" ? queue : undefined;
	};
	host = f.host;
	const bearers: string[] = [];
	f.ports.taskTransport = {
		find: queue.find,
		requireHomeReady: async (_claim, intent) => {
			if (intent.homeSession !== q.home.file || !q.home.state().autoApprove) throw new Error("HOME not ready");
		},
		dispatch: async (home, bearer) => {
			expect(home).toBe(q.home.file);
			bearers.push(bearer);
			await q.home.command(bearer);
			return true;
		},
	};
	q.host.consumeHelperAdd = (home, bearer) => host.consumeHelperAdd(home, bearer);
	const [helper] = await host.admit({ role: "beta", homeChat: q.home.file, homeWorking: true, k: 3 });
	const result = await host.inboxQueueAdd(helper.sessionId, plan);
	expect(result).toMatchObject({ status: "accepted", replyOwed: true, semanticReceipt: null });
	expect(await host.inboxQueueAdd(helper.sessionId, plan)).toEqual(result);
	expect(q.home.state().tasks).toHaveLength(1);
	expect(q.helper.state().tasks).toHaveLength(0);
	expect(bearers).toHaveLength(1);
	expect(roles.length > 0 && roles.every((role) => role === "beta")).toBe(true);
	const ledger = JSON.stringify(f.h.runtime.audit("beta", "beta"));
	const transcript = readFileSync(helper.sessionFile, "utf8");
	expect(ledger.includes(bearers[0])).toBe(false);
	expect(transcript.includes(bearers[0])).toBe(false);
	expect(f.h.w.rm.byId(f.h.id)?.replyId).toBeUndefined();
});
it("native message tool uses bound helper coordinator, not ordinary send or approval fallback", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const source = f.h.w.rm.byId(f.h.id)!;
	const sender = who(f.h.w, "beta", helper.sessionFile, roleMessageText(source));
	const tool = makeMessageRoleTool({
		service: () => f.h.w.rm,
		guard: () => f.h.w.host,
		sender: () => sender,
		helperReply: (boundSender) => (input, id) => f.host.inboxHelperReply(helper.sessionId, boundSender, input, id),
	});
	const approval = vi.spyOn(f.h.w.host, "approval");
	await expect(
		tool.execute("forbidden-owner-ask", { approval: { action: "request" } }, undefined, undefined, {} as never),
	).rejects.toThrow("E_RPI_ARG_DENIED");
	expect(approval).not.toHaveBeenCalled();
	await tool.execute(
		"bound-helper-reply",
		{ kind: "reply", to: "alpha", replyTo: f.h.id, text: "Fixture reply" },
		undefined,
		undefined,
		{} as never,
	);
	expect(typeof f.h.w.rm.byId(f.h.id)?.replyId).toBe("string");
	expect(
		f.h.runtime.audit("beta", "beta").filter((line) => line.op === "effect_done" && line.effect === "reply"),
	).toHaveLength(1);
	expect(
		f.h.w.rm.rows(Number.POSITIVE_INFINITY).filter((row) => row.kind === "reply" && row.replyTo === f.h.id),
	).toHaveLength(1);
});
it("unregistered helper with an ordinary identity tail refuses before ordinary authority", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const branch = [
		...f.ports.entries!(helper.sessionId),
		{ type: "custom", customType: "identity", data: { v: 1, id: "beta", via: "queue" } },
	];
	expect(() => f.host.inboxHelperIdentity("unregistered", branch)).toThrow("E_RPI_HELPER_ENTRY");
});
it("changed canonical HOME fences the helper without rebinding its original journal entry", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	f.ports.home = () => chat("changed-home");
	expect(() => f.host.inboxHelperBinding(helper.sessionId)).toThrow("E_RPI_STALE_LEASE");
	await expect(f.host.inboxQueueAdd(helper.sessionId, plan)).rejects.toThrow("E_RPI_STALE_LEASE");
	expect(f.h.runtime.audit("beta", "beta").some((line) => line.op === "effect_intent")).toBe(false);
});
it("explicit release selects the same delivered original and is invalidated by a newer HOME claim", async () => {
	const f = await hostFixture();
	const home = (role: string) => (role === "beta" ? B : undefined);
	const row = f.h.w.rm.byId(f.h.id)!;
	expect(row.state).toBe("delivered");
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	expect(await selectHelperHomeHandoff(f.h.runtime, row, home)).toBeUndefined();
	await f.host.release(helper.sessionId, "check");
	expect(await selectHelperHomeHandoff(f.h.runtime, row, home)).toEqual({
		msgId: row.id,
		role: "beta",
		file: B,
		epoch: helper.epoch,
		leaseId: helper.leaseId,
	});
	await f.h.runtime.claim(f.h.key, { kind: "home", role: "beta", session: B });
	expect(await selectHelperHomeHandoff(f.h.runtime, row, home)).toBeUndefined();
	expect(f.h.w.rm.byId(f.h.id)?.replyId).toBeUndefined();
});
it("native release returns the original to HOME and stores only the optional note hash", async () => {
	const f = await hostFixture();
	const [helper] = await f.host.admit({ role: "beta", homeChat: B, homeWorking: true, k: 3 });
	const globals = globalThis as Record<symbol, unknown>;
	const before = globals[INBOX_HELPER_HOST_KEY];
	const host = Object.assign(f.host, { validateRawToolInvocation: () => ({ status: "unavailable" }) });
	const remove = installQueueHost(host as unknown as QueueHostImpl);
	try {
		const tool = makeInboxReleaseTool();
		const ctx = {
			sessionManager: {
				getSessionId: () => helper.sessionId,
				getBranch: () => [...f.ports.entries!(helper.sessionId)],
			},
		};
		const note = "Fixture-only reason requiring HOME review";
		await tool.execute("release", { need: "check", note }, undefined, undefined, ctx as never);
		const lines = f.h.runtime.audit("beta", "beta");
		const release = lines.find((line) => line.op === "release");
		expect(release).toMatchObject({
			op: "release",
			reason: "needs_home",
			need: "check",
			noteSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
		});
		expect(JSON.stringify(lines).includes(note)).toBe(false);
		expect(f.h.w.rm.byId(f.h.id)?.replyId).toBeUndefined();
		await expect(
			tool.execute("ordinary", { need: "check" }, undefined, undefined, {
				sessionManager: { getSessionId: () => "ordinary", getBranch: () => [] },
			} as never),
		).rejects.toThrow("E_RPI_HELPER_ENTRY");
	} finally {
		remove();
		if (before === undefined) delete globals[INBOX_HELPER_HOST_KEY];
		else globals[INBOX_HELPER_HOST_KEY] = before;
	}
});
