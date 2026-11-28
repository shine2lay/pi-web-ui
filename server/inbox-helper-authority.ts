import { join, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { configureInboxHelperReader } from "./inbox-helper-branch.js";
import type { InboxHelperBinding, InboxHelperSeal, InboxToolDecision } from "./inbox-helper-host.js";

/** Transport shapes only. Parsing, schema validation and policy stay in their canonical owners. */
interface EntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}
interface InvocationKey {
	sessionId: string;
	toolCallId: string;
	toolName: string;
}
type RawResult = { status: "valid"; args: unknown } | { status: "invalid" | "unavailable" };
export type HelperRawInvocationCallback = (sessionId: string, toolCallId: string, toolName: string) => RawResult;
type Validation = { result: "allow"; args: unknown } | { result: "refuse"; code: string };
export interface CanonicalEntryModule {
	readInboxHelperEntry(
		entries: Iterable<EntryLike>,
	):
		| { result: "absent" }
		| { result: "invalid"; code: "E_RPI_HELPER_ENTRY" }
		| { result: "valid"; entry: { id: string; inbox: Omit<InboxHelperBinding, "role"> } };
}
interface CanonicalValidationModule {
	readValidatedInvocation(callback: HelperRawInvocationCallback | undefined, key: InvocationKey): Validation;
}
export interface HelperAuthorityPorts {
	/** Read the existing live helper registry; it must fence stale/unknown leases, not infer from entries. */
	binding(sessionId: string): InboxHelperBinding | undefined;
	/** #1117 queue-host callback; original capture + CURRENT registered schema. */
	validateRawToolInvocation?: HelperRawInvocationCallback;
	/** Canonical pi-identity current ceiling, including retained narrowing; never a cached seal alone. */
	decideTool(sessionId: string, name: string, original: unknown): Promise<InboxToolDecision>;
}
export const HELPER_FETCH_UNSUPPORTED = "guarded_registered_transport_missing";

/** Trusted bootstrap supplies the actual installed identity package root, never tool arguments.
 * Imports the landed SDK-free reader/validator; no parser, capture, schema compiler or fallback copy.
 * Node >=22.19 can load these canonical erasable TypeScript exports directly.
 */
export async function loadHelperAuthority(identityRoot: string, ports: HelperAuthorityPorts) {
	if (!isAbsolute(identityRoot)) throw new Error("E_RPI_HELPER_ENTRY");
	const entry = (await import(pathToFileURL(join(identityRoot, "inbox-helper/entry.ts")).href)) as CanonicalEntryModule;
	const validation = (await import(
		pathToFileURL(join(identityRoot, "inbox-helper/validation.ts")).href
	)) as CanonicalValidationModule;
	if (typeof entry.readInboxHelperEntry !== "function" || typeof validation.readValidatedInvocation !== "function") {
		throw new Error("E_RPI_HELPER_ENTRY");
	}
	const decision = (await import(pathToFileURL(join(identityRoot, "inbox-helper/decision.ts")).href)) as {
		validHelperSeal(value: unknown): value is InboxHelperSeal;
	};
	if (typeof decision.validHelperSeal !== "function") throw new Error("E_RPI_HELPER_ENTRY");
	configureInboxHelperReader(entry.readInboxHelperEntry);
	return {
		readEntry: entry.readInboxHelperEntry,
		validSeal: decision.validHelperSeal,
		async authorize(
			key: InvocationKey,
			entries: Iterable<EntryLike>,
		): Promise<{ allowed: true; args: unknown } | { allowed: false; code: string; unsupported?: string }> {
			try {
				const parsed = entry.readInboxHelperEntry(entries);
				if (parsed.result !== "valid") return { allowed: false, code: "E_RPI_HELPER_ENTRY" };
				const expected = { role: parsed.entry.id, ...parsed.entry.inbox };
				const matches = () => {
					const actual = ports.binding(key.sessionId);
					return (
						actual &&
						actual.role === expected.role &&
						actual.msgId === expected.msgId &&
						actual.leaseId === expected.leaseId &&
						actual.epoch === expected.epoch &&
						actual.homeChat === expected.homeChat
					);
				};
				if (!matches()) return { allowed: false, code: "E_RPI_STALE_LEASE" };
				const original = validation.readValidatedInvocation(ports.validateRawToolInvocation, key);
				if (original.result !== "allow") return { allowed: false, code: original.code };
				// Installed pi-web-access has no guarded registered-transport injection.
				// Never treat this host's standalone executor as permission for the normal add-on.
				if (key.toolName === "fetch_content")
					return {
						allowed: false,
						code: "E_RPI_TOOL_DENIED",
						unsupported: HELPER_FETCH_UNSUPPORTED,
					};
				const decision = await ports.decideTool(key.sessionId, key.toolName, original.args);
				if (!decision.allowed) return decision;
				if (!matches()) return { allowed: false, code: "E_RPI_STALE_LEASE" };
				return { allowed: true, args: original.args };
			} catch (error) {
				const code = (error as { code?: unknown })?.code;
				return { allowed: false, code: code === "E_RPI_STALE_LEASE" ? code : "E_RPI_UNKNOWN" };
			}
		},
	};
}
