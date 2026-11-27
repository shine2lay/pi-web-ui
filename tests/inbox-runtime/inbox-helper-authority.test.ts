import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { loadHelperAuthority } from "../../server/inbox-helper-authority.js";

const identityRoot = process.env.INBOX_IDENTITY_ROOT;
const rawAdapter = process.env.INBOX_RAW_ADAPTER;
if (!identityRoot || !rawAdapter)
	throw new Error("INBOX_IDENTITY_ROOT and INBOX_RAW_ADAPTER required for actual dependency join");
const { createToolRawInvocationStore } = await import(pathToFileURL(rawAdapter).href);
const key = { sessionId: "helper-session", toolCallId: "call-1", toolName: "read" };
const binding = { role: "ops", msgId: "rm-123", leaseId: "lease", epoch: 1, homeChat: "home" };
const entries = [
	{
		type: "custom",
		customType: "identity",
		data: {
			v: 1,
			id: "ops",
			via: "inbox-helper",
			inbox: { msgId: binding.msgId, leaseId: binding.leaseId, epoch: 1, homeChat: "home" },
		},
	},
];
async function world(capture = true) {
	const store = createToolRawInvocationStore();
	const original = { path: "file" };
	if (capture)
		store.capture(key.sessionId, {
			type: "tool_execution_start",
			toolCallId: key.toolCallId,
			toolName: key.toolName,
			args: original,
		});
	let live = binding;
	let decisions = 0;
	const authority = await loadHelperAuthority(identityRoot!, {
		binding: () => live,
		validateRawToolInvocation: (sessionId, toolCallId, toolName) =>
			store.validate(
				{ sessionId, toolCallId, toolName },
				{
					type: "object",
					properties: { path: { type: "string" } },
					required: ["path"],
					additionalProperties: false,
				},
			),
		decideTool: async () => {
			decisions++;
			return { allowed: true };
		},
	});
	return {
		authority,
		original,
		store,
		decisions: () => decisions,
		stale: () => {
			live = { ...binding, epoch: 2 };
		},
	};
}
it("consumes actual canonical reader and raw adapter without prepared-argument fallback", async () => {
	const w = await world();
	w.original.path = "mutated";
	const result = await w.authority.authorize(key, entries);
	expect(result).toEqual({ allowed: true, args: { path: "file" } });
	if (result.allowed) expect(Object.isFrozen(result.args)).toBe(true);
	expect(w.decisions()).toBe(1);
});
it("missing original capture refuses before ceiling dispatch", async () => {
	const w = await world(false);
	expect((await w.authority.authorize(key, entries)).allowed).toBe(false);
	expect(w.decisions()).toBe(0);
});
it("stale current registry cannot be authorized by a structurally valid entry", async () => {
	const w = await world();
	w.stale();
	expect(await w.authority.authorize(key, entries)).toEqual({ allowed: false, code: "E_RPI_STALE_LEASE" });
	expect(w.decisions()).toBe(0);
});
it("later plain identity cannot downgrade helper provenance", async () => {
	const w = await world();
	expect(
		(
			await w.authority.authorize(key, [
				...entries,
				{ type: "custom", customType: "identity", data: { v: 1, id: "ops", via: "queue" } },
			])
		).allowed,
	).toBe(false);
	expect(w.decisions()).toBe(0);
});
it("installed fetch is explicitly unsupported even with a validated invocation", async () => {
	const w = await world();
	w.store.capture(key.sessionId, {
		type: "tool_execution_start",
		toolCallId: key.toolCallId,
		toolName: "fetch_content",
		args: { path: "file" },
	});
	expect(await w.authority.authorize({ ...key, toolName: "fetch_content" }, entries)).toEqual({
		allowed: false,
		code: "E_RPI_TOOL_DENIED",
		unsupported: "guarded_registered_transport_missing",
	});
	expect(w.decisions()).toBe(0);
});
