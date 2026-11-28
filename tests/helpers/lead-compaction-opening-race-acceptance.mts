// Frozen Ops1154 A3-opening-race (QA256 F4). External harness only.
// Hypothesis: while the cold native worker owns a sleeping home's file, an open of that same home
// through the server's real open path waits for the commit, so the file never has two native
// writers, and the one input sent with that open is delivered exactly once, after the cut.
// Falsified by: two writers alive at once (the cold worker plus a native manager opened by the
// open path), an append on the opened manager while the worker runs, the input's user entry
// missing from or repeated in the session file, or that entry standing before the compaction.
// Instrumented from OUTSIDE only: the host's coldApply port and the opened manager's append methods.
import assert from "node:assert/strict";
import { SessionManager as NativeSessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { acceptanceFixture } from "./lead-compaction-acceptance-fixture.mts";
import { nativeFixture } from "./lead-compaction-fixture.ts";
import { createFencedSession, nativeLeadAdmission, SessionManager, withNativeOpen } from "../../server/lead-compaction-runtime.ts";

const LIMIT_MS = 30000;
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part: { type?: string; text?: string }) => (part?.type === "text" ? (part.text ?? "") : "")).join("")
			: "";

export async function runOpeningRaceCase(id: string, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
	assert.equal(input.mutation, "open-during-cold-commit", `unknown mutation for ${id}`);
	// Cold home: no cached session. The host joins the same admission the real open path uses.
	const f = await acceptanceFixture(true, undefined, undefined, undefined, nativeLeadAdmission);
	// Real SDK session factory with one synthetic model reply for the one input.
	const live = await nativeFixture({ responses: [fauxAssistantMessage("after the commit")] });
	const source: string = f.f.fence().source;
	const text = `${id} input sent while the cold commit ran`;
	let coldWriters = 0;
	let liveWriters = 0;
	let maxWriters = 0;
	let appendsDuringCold = 0;
	let clock = 0;
	const at: Record<string, number> = {};
	const mark = (name?: string) => {
		maxWriters = Math.max(maxWriters, coldWriters + liveWriters);
		if (name) at[name] ??= ++clock;
	};
	let lockedAtOpenRequest = false;
	let openedCuts = -1;
	let opened: Promise<string> | undefined;
	// The server's open sequence: file ownership, proxied native open, fenced session, then the input.
	const openAndSend = async () => {
		mark("openRequested");
		const session = await withNativeOpen(source, async () => {
			const manager = SessionManager.open(source);
			liveWriters++;
			mark("managerOpened");
			const names = new Set<string>();
			for (let proto: object | null = manager; proto && proto !== Object.prototype; proto = Object.getPrototypeOf(proto))
				for (const name of Object.getOwnPropertyNames(proto))
					if (name.startsWith("append") && typeof (manager as any)[name] === "function") names.add(name);
			for (const name of names) {
				const original = (manager as any)[name] as (...args: unknown[]) => unknown;
				(manager as any)[name] = (...args: unknown[]) => {
					if (coldWriters > 0) appendsDuringCold++;
					mark();
					return original.apply(manager, args);
				};
			}
			openedCuts = manager.getEntries().filter((entry) => entry.type === "compaction").length;
			return (await createFencedSession(manager, async () => ({ session: await live.create(manager) }) as any)).session;
		});
		await session.prompt(text);
		mark("inputReturned");
		return "delivered";
	};
	const coldApply = f.ports.coldApply;
	f.ports.coldApply = async (verified: unknown) => {
		coldWriters++;
		mark("coldStart");
		try {
			const commit = coldApply(verified);
			// The cold worker is starting and the host holds the file: the user opens the home now.
			lockedAtOpenRequest = nativeLeadAdmission.file(source).locked;
			opened = openAndSend().catch((error: Error) => `open-failed:${String(error?.message ?? error).slice(0, 80)}`);
			return await commit;
		} finally {
			coldWriters--;
			mark("coldEnd");
		}
	};
	let timer: NodeJS.Timeout | undefined;
	try {
		const prepared = await f.executor().prepare(f.host.captureFence(f.f.fence().sessionId));
		assert.ok(prepared.originalFence, "real executor must produce a plan");
		const ticket = await f.executor().resume(prepared.planId, prepared.planHash);
		assert.ok(!("state" in ticket), "actual archive/readback must yield a host ticket");
		const status = await f.host.tryApply(ticket);
		assert.ok(opened, `${id}: the cold commit must run through the host's cold port`);
		const outcome = await Promise.race([
			opened as Promise<string>,
			new Promise<string>((resolve) => {
				timer = setTimeout(() => resolve("open-never-finished"), LIMIT_MS);
			}),
		]);
		assert.equal(status.state, "applied", `${id}: the cold commit itself must succeed`);
		assert.equal(lockedAtOpenRequest, true, `${id}: the open must be requested while the commit owns the file`);
		assert.ok(at.openRequested > at.coldStart && at.openRequested < at.coldEnd, `${id}: the open must start during the cold commit`);
		const entries = NativeSessionManager.open(source).getEntries() as any[];
		const cutAt = entries.findIndex((entry) => entry.type === "compaction");
		const inputAt = entries
			.map((entry, index) => (entry.type === "message" && entry.message.role === "user" && textOf(entry.message.content) === text ? index : -1))
			.filter((index) => index >= 0);
		if (inputAt.length === 1) assert.ok(inputAt[0] > cutAt, `${id}: the input must be recorded after the cut`);
		return {
			maxWriters,
			inputLost: Math.max(0, 1 - inputAt.length),
			inputDuplicated: Math.max(0, inputAt.length - 1),
			cuts: entries.filter((entry) => entry.type === "compaction").length,
			outcome,
			appendsDuringCold,
			openWaitedForCommit: at.managerOpened > at.coldEnd,
			openedSawCuts: openedCuts,
			providerCalls: live.providerCalls(),
			unexpectedModelCalls: f.modelCalls(),
		};
	} finally {
		clearTimeout(timer);
		await f.close();
		live.close();
	}
}
