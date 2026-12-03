import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect } from "vitest";
import { InboxHomeHost, configureInboxHome } from "../../server/inbox-home-host.js";
import { RoleMessageGuardHost, type RoleMessageGuardHostOptions } from "../../server/role-message-guard-host.js";
import { RoleMessages, type RoleMessageHost } from "../../server/role-messages.js";
import type { GuardFileBoundary } from "../../server/role-message-guard-store.js";
import { makeMessageRoleTool } from "../../server/role-message-tool.js";
import { nativeBaselinePins } from "../../server/inbox-native-baseline.js";
import { A, B, clock, data, send, setNow, who } from "../unit/role-message-guard-host-harness.js";
import { setup } from "../inbox-runtime/inbox-world.js";

const made: Array<{ stop(): void }> = [];
afterEach(() => {
	configureInboxHome(undefined);
	for (const item of made.splice(0)) item.stop();
});

/** Start-up still running when the fixture returns: the guard's start waits for `gate` (Ops #1180). */
export type DeferredStart = { gate: Promise<void>; waitMs?: number };

/** Real producer and native stores; only the external filesystem boundary simulates the crash. */
export async function baselineFixture(crashOnReply = false, deferred?: DeferredStart) {
	const h = await setup();
	const store = (
		h.w.host as unknown as { store: { options: { boundary: ((phase: GuardFileBoundary) => void) | null } } }
	).store;
	const guardDir = join(data, "role-message-guard");
	const journal = join(guardDir, "gen-1/journal.json");
	store.options.boundary = (phase) => {
		if (phase !== "commit:write") return;
		const prepared = JSON.parse(readFileSync(journal, "utf8"));
		if (prepared.identity?.operationId.startsWith("maintenance:outbox:") && prepared.result?.delivery === "dispatched")
			throw new Error("External interruption after native admission");
	};
	if (crashOnReply) {
		const claim = await h.runtime.claim(h.key, { kind: "home", role: "beta", session: B });
		if (!("leaseId" in claim)) throw new Error("Synthetic claim unavailable");
		await h.runtime.reply(
			claim,
			who(h.w, "beta", B),
			{ kind: "reply", to: "alpha", replyTo: h.id, text: "Synthetic old effect" },
			"old-effect",
		);
	} else {
		await send(h.w, "alpha", A, "beta", { kind: "fyi", text: "Synthetic interrupted publication" });
	}
	expect(JSON.parse(readFileSync(journal, "utf8")).stage).toBe("prepared");
	await h.w.rm.tick(); // finish old native delivery before crossing the process-lifecycle boundary
	const nativeHost = (h.w.rm as unknown as { host: RoleMessageHost }).host;
	nativeHost.retentionPins = () => nativeBaselinePins(h.ledgerFile);
	const options = (h.w.host as unknown as { o: RoleMessageGuardHostOptions }).o;
	h.w.host.stop();
	h.w.rm.stop();
	h.w.rm = new RoleMessages(h.roleMessagesFile, nativeHost, clock);
	h.w.host = new RoleMessageGuardHost({ ...options, roleMessages: () => h.w.rm });
	made.push(h.w.rm, h.w.host);
	const host = new InboxHomeHost(
		{ ...h.runtime.ports, messages: h.w.rm, guard: h.w.host },
		() => h.w.roles,
		"temporary_native_baseline",
		deferred?.waitMs,
	);
	const journalBytes = readFileSync(journal);
	const ledgerBytes = readFileSync(h.ledgerFile);
	let started: Promise<void> = Promise.resolve();
	if (deferred) {
		const guardStart = h.w.host.start.bind(h.w.host);
		h.w.host.start = async () => {
			await deferred.gate;
			await guardStart();
		};
		started = host.startWithGuard(() => {});
	} else {
		await host.startWithGuard(() => {});
		expect(h.w.host.state.status).toBe("degraded");
	}
	configureInboxHome(host);
	let call = 0;
	const invoke = async (role: string, file: string, input: Record<string, unknown>, context = "") => {
		const tool = makeMessageRoleTool({
			sender: () => ({ ...who(h.w, role, file, context), handling: h.w.rm.handlingDepth(file, context) }),
			service: () => h.w.rm,
			guard: () => h.w.host,
		});
		await tool.execute(`baseline-${++call}`, input, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
		await h.w.rm.tick();
	};
	return {
		...h,
		host,
		started,
		journal,
		journalBytes,
		ledgerBytes,
		invoke,
		// An hour passes. Once required before a capped role could send (the hold Shine dropped on
		// 2026-11-28); the remaining callers only use it to age the fixture's rows out of the hourly count.
		completeAccounting: () => setNow(clock() + 3_600_000),
		answer: (id: string) =>
			invoke("beta", B, { kind: "reply", to: "alpha", replyTo: id, text: "Synthetic baseline answer" }),
	};
}
