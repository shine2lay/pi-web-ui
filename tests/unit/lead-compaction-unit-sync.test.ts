// Ops #1179, Architecture §4n "One chat fsync per pause-safe unit", combined U9 with the REAL unit writer: the
// unit's rows are appended and made durable by one fsync before any journal record; the journal record of the unit's
// first operation then fails (a crash between the unit's fsync and its records). Every row of the unit is on the file
// with no journal record. While they are unacknowledged no send is admitted (live: recovery hold; cold: preflight
// before open), a foreign sync append is refused, and recovery finishes the application once.
import { test, expect } from "vitest";
import { mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";
import { pathToFileURL } from "node:url";
import { nativeFixture } from "../helpers/lead-compaction-fixture.js";
import { SessionManager as NativeSessionManager } from "@earendil-works/pi-coding-agent";
import { createSparseHostPorts, type SparseLibrary } from "../../server/lead-compaction-sparse.js";
import { LeadCompactionHost, type LeadHostPorts } from "../../server/lead-compaction-host.js";
import { createLeadChecks } from "../../server/lead-compaction-checks.js";
import {
	coldNativeApply,
	nativeSourceVerifier,
	nativePrefixVerifier,
	nativeRecoveryInspection,
} from "../../server/lead-compaction-cold.js";
import {
	nativeLeadAdmission,
	setNativeRecoveryPreflight,
	withNativeOpen,
	SessionManager,
} from "../../server/lead-compaction-runtime.js";

/** Test observation only: the SDK's unfenced reader, never used to write. */
const observe = (source: string) => NativeSessionManager.open(source);
const root = process.env.PI_OPENVIKING_ROOT ?? join(userInfo().homedir, "projects/pi-openviking");
const load = (name: string) => import(/* @vite-ignore */ pathToFileURL(join(root, "src/v2", name)).href);
const usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const assistant = (content: unknown) => ({
	role: "assistant" as const,
	content: content as never,
	api: "anthropic-messages" as const,
	provider: "anthropic",
	model: "fixture",
	usage,
	stopReason: "stop" as const,
	timestamp: 1,
});
type Draft = { type: string; targetId?: string; content?: unknown };
type App = { id: string; operations: { draft: Draft }[]; selection: unknown };

async function setup() {
	const h = await nativeFixture({ inputHold: Promise.resolve(), leadingProtected: true });
	const dir = dirname(h.source),
		identitiesDir = join(dir, "identities");
	mkdirSync(join(identitiesDir, "ops"), { recursive: true });
	writeFileSync(join(identitiesDir, "ops", "identity.json"), JSON.stringify({ id: "ops", homeChat: h.source }), {
		mode: 0o600,
	});
	const rolloutStatePath = join(dir, "rollout.json");
	writeFileSync(rolloutStatePath, JSON.stringify({ phase: "v2" }), { mode: 0o600 });
	h.manager.appendCustomEntry("identity", { id: "ops" });
	for (let i = 0; i < 24; i++) {
		h.manager.appendMessage({ role: "user", content: `synthetic ${i}`, timestamp: 1 });
		if (i === 3) {
			// One assistant turn with two tool calls and both results: a 3-operation pause-safe unit.
			h.manager.appendMessage(
				assistant([
					{ type: "toolCall", id: "tool-a", name: "synthetic", arguments: {} },
					{ type: "toolCall", id: "tool-b", name: "synthetic", arguments: {} },
				]),
			);
			for (const id of ["tool-a", "tool-b"])
				h.manager.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: "synthetic",
					content: [{ type: "text", text: `result ${id} `.repeat(4000) }],
					isError: false,
					timestamp: 1,
				});
		}
		h.manager.appendMessage(assistant([{ type: "text", text: "x".repeat(40000) }]));
	}
	h.manager.appendMessage({ role: "user", content: "retain current input", timestamp: 2 });
	h.session.refreshContext();
	const [native, validation, material, api, fake, handoffPlan] = await Promise.all([
		load("lead-sparse-native.ts"),
		load("lead-sparse-plan.ts"),
		load("lead-sparse-executor.ts"),
		load("lead-executor.ts"),
		import(/* @vite-ignore */ pathToFileURL(join(root, "tests/helpers/fake-openviking.ts")).href),
		load("lead-handoff-plan.ts"),
	]);
	const server = await fake.startFakeOpenViking({ unknownRead: "404" });
	const sdkModule = join(
		userInfo().homedir,
		"projects/pi-web-ui/node_modules/@earendil-works/pi-coding-agent/dist/core/session-manager.js",
	);
	const config = {
		sdkModule,
		baseUrl: server.baseUrl,
		stateDir: dir,
		rolloutStatePath,
		identitiesDir,
		sessionsRoot: dir,
		planPath: join(dir, "plans.jsonl"),
		metricsPath: join(dir, "metrics.jsonl"),
		openVikingRoot: root,
	};
	const executor = api.createLeadExecutor(config, h.host);
	const crash = { armed: true, unitStart: -1, unitEnd: -1 };
	const base = {
		...native,
		...validation,
		...material,
		appendSparseNativeProgress: handoffPlan.appendSparseNativeProgress,
		sparseNativeStarted: handoffPlan.sparseNativeStarted,
		prepareLeadHandoffRecords: handoffPlan.prepareLeadHandoffRecords,
	} as SparseLibrary;
	// The real kernel; only the journal record of the unit's first operation fails, once.
	const library: SparseLibrary = {
		...base,
		applySparseNative: (app, port) => {
			const a = app as App,
				pauseAt = [...(validation.sparsePauseCursors(a) as ReadonlySet<number>)].sort((x, y) => x - y);
			// The first pause-safe cursor c whose unit (c, next pause] has at least 3 operations.
			const ends = [...pauseAt, a.operations.length];
			const k = [0, ...pauseAt].findIndex((c, i) => ends[i] - c >= 3);
			crash.unitStart = [0, ...pauseAt][k]!;
			crash.unitEnd = ends[k]!;
			const p = port as Record<string, (...args: never[]) => unknown>;
			return base.applySparseNative(app, {
				...port,
				progress: (async (cursor: number, id: string) => {
					if (crash.armed && cursor === crash.unitStart + 1) {
						crash.armed = false;
						throw Object.assign(new Error("synthetic journal failure after the unit's fsync"), {
							code: "E_TEST_CRASH",
						});
					}
					return (p.progress as (c: number, i: string) => Promise<void>)(cursor, id);
				}) as never,
			});
		},
	};
	h.configurePorts({
		acknowledge: (prepared, result) => executor.acknowledge(prepared, result),
		sparse: createSparseHostPorts({
			library,
			captureFence: (id) => h.host.captureFence(id),
			resolveHome: (id) =>
				id === h.session.sessionId ? { source: h.source, role: "ops", bindingEpoch: 0 } : undefined,
			verifyPrefix: nativePrefixVerifier(config),
			planPath: config.planPath,
		}),
	});
	const journal = () =>
		readFileSync(config.planPath, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
	return {
		...h,
		executor,
		server,
		native,
		api,
		library,
		config,
		crash,
		journal,
		async closeAll() {
			await executor.close();
			await server.close();
			h.close();
		},
	};
}
type H = Awaited<ReturnType<typeof setup>>;
const nativeCursors = (h: H) =>
	h
		.journal()
		.filter((r) => r.kind === "sparse-progress" && r.phase === "native")
		.map((r) => r.cursor as number);
function orphanTools(manager: { buildSessionProjection(): { entries: { messages: unknown[] }[] } }) {
	const calls = new Set<string>(),
		results = new Set<string>();
	for (const e of manager.buildSessionProjection().entries)
		for (const m of e.messages as { role: string; content?: unknown; toolCallId?: string }[]) {
			if (m.role === "assistant" && Array.isArray(m.content))
				for (const b of m.content as { type?: string; id?: string }[]) if (b?.type === "toolCall") calls.add(b.id!);
			if (m.role === "toolResult") results.add(m.toolCallId!);
		}
	return [...[...calls].filter((id) => !results.has(id)), ...[...results].filter((id) => !calls.has(id))];
}
/** The crash point: every row of the unit (unitStart, unitEnd] durable on the file, the journal's last native cursor
 * unitStart. A per-operation writer would have only the unit's first row there (fsync + record per row). */
async function crashInsideUnit(h: H) {
	const prepared = await h.executor.prepare(h.host.captureFence(h.session.sessionId));
	expect(prepared.strategy).toBe("sparse");
	const ticket = await h.executor.resume(prepared.planId, prepared.planHash);
	h.session.getContextUsage = () => undefined;
	expect((await h.host.tryApply(ticket)).errorCode).toBe("native-recovery-required");
	expect(h.crash.armed).toBe(false);
	expect(Math.max(...nativeCursors(h))).toBe(h.crash.unitStart);
	const app = h.journal().find((r) => r.kind === "sparse-plan").application as App;
	const size = h.crash.unitEnd - h.crash.unitStart;
	expect(size).toBeGreaterThanOrEqual(3);
	// Read the durable file, not the live object: cursor c+1 is operation index c.
	const branch = observe(h.source).getBranch() as { type: string; targetId?: string }[];
	const unit = app.operations.slice(h.crash.unitStart, h.crash.unitEnd).map((op) => op.draft.targetId);
	expect(branch.slice(-size).map((e) => e.targetId)).toEqual(unit);
	return { app, prepared };
}
function finishedOnce(
	h: H,
	app: App,
	branch: { type: string; targetId?: string; customType?: string; content?: unknown }[],
) {
	for (const op of app.operations) {
		if (op.draft.type === "context_edit")
			expect(branch.filter((e) => e.type === "context_edit" && e.targetId === op.draft.targetId)).toHaveLength(1);
		else expect(branch.filter((e) => e.type === "custom_message" && e.content === op.draft.content)).toHaveLength(1);
	}
	const cursors = nativeCursors(h);
	expect(cursors).toEqual([...cursors].sort((a, b) => a - b));
	expect(new Set(cursors).size).toBe(cursors.length);
	// Recovery's one record at the branch cursor: the unit's unacknowledged rows get no per-row record.
	expect(cursors).toContain(h.crash.unitEnd);
	for (let c = h.crash.unitStart + 1; c < h.crash.unitEnd; c++) expect(cursors).not.toContain(c);
}

test("U9 live: a unit's durable rows without journal records — no send admitted, foreign append refused, recovery finishes once", async () => {
	const h = await setup();
	try {
		const { app } = await crashInsideUnit(h);
		const file = h.host.admission.file(h.source);
		expect(file.recovery).toBe(true);
		const bytes = readFileSync(h.source, "utf8");
		const input = h.session.prompt("owner send during recovery");
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(h.handledInputs()).toBe(0);
		expect(() => h.manager.appendCustomEntry("foreign-during-recovery", {})).toThrow("file-owned-for-compaction");
		expect(readFileSync(h.source, "utf8")).toBe(bytes);
		await h.host.recover(h.session.sessionId);
		expect(file.recovery).toBe(false);
		await input;
		expect(h.handledInputs()).toBe(1);
		expect(h.modelCalls()).toBe(0);
		// Recovery may rebuild the live session object: read the file itself.
		finishedOnce(h, app, observe(h.source).getBranch() as never[]);
		expect(orphanTools(observe(h.source))).toEqual([]);
		expect(readFileSync(h.source, "utf8")).not.toContain("foreign-during-recovery");
	} finally {
		await h.closeAll();
	}
}, 60000);

test("U9 cold: a unit's durable rows without journal records — reopen recovers before open/admission; first input after", async () => {
	const h = await setup();
	let next: Awaited<ReturnType<typeof h.create>> | undefined, coldExecutor: any;
	try {
		const { app } = await crashInsideUnit(h);
		const originalFile = h.host.admission.file(h.source);
		h.host.admission.owned(originalFile, () => h.session.dispose());
		const inspection = nativeRecoveryInspection(h.config),
			pending = await inspection(h.source, h.session.sessionId);
		expect(pending).toHaveLength(1);
		const ports: LeadHostPorts = {
			resolveHome: (id) =>
				id === h.session.sessionId ? { source: h.source, role: "ops", bindingEpoch: 0 } : undefined,
			busy: () => false,
			invalidate: () => {},
			acknowledge: (p, r) => coldExecutor.acknowledge(p, r),
			coldApply: coldNativeApply(h.config),
			verifySource: nativeSourceVerifier(h.config),
			reconstruct: async () => {
				throw Error("unexpected cached reconstruction");
			},
		};
		const coldHost = new LeadCompactionHost(ports, nativeLeadAdmission);
		coldExecutor = h.api.createLeadExecutor(h.config, coldHost);
		ports.sparse = createSparseHostPorts({
			library: h.library,
			captureFence: (id) => coldHost.captureFence(id),
			resolveHome: ports.resolveHome,
			verifyPrefix: nativePrefixVerifier(h.config),
			planPath: h.config.planPath,
		});
		const checks = createLeadChecks(coldHost, coldExecutor);
		let admitted = false;
		setNativeRecoveryPreflight(async (source) => {
			if (source !== h.source) return;
			const outstanding = await inspection(source, h.session.sessionId);
			if (outstanding.length) {
				coldHost.markSparsePending(h.session.sessionId, outstanding[0]);
				expect(admitted).toBe(false);
				// The app's own (fenced) open is refused while recovery is owed, even for reading.
				expect(() => SessionManager.open(h.source)).toThrow("file-owned-for-compaction");
				expect(
					(
						await checks.recoverPending(
							h.session.sessionId,
							outstanding[0].applicationId,
							outstanding[0].applicationHash,
						)
					).state,
				).toBe("applied");
			}
		});
		const manager = await withNativeOpen(h.source, async () => {
			expect(await inspection(h.source, h.session.sessionId)).toEqual([]);
			admitted = true;
			return SessionManager.open(h.source);
		});
		const file = nativeLeadAdmission.file(h.source);
		next = await nativeLeadAdmission.owned(file, () => h.create(manager));
		coldHost.attach(next);
		await next.prompt("first input only after durable recovery");
		expect(h.handledInputs()).toBe(1);
		expect(h.modelCalls()).toBe(0);
		expect(file.recovery).toBe(false);
		finishedOnce(h, app, observe(h.source).getBranch() as never[]);
		expect(orphanTools(observe(h.source))).toEqual([]);
	} finally {
		setNativeRecoveryPreflight(undefined);
		if (next) {
			const f = nativeLeadAdmission.file(h.source);
			nativeLeadAdmission.owned(f, () => next!.dispose());
			f.session = undefined;
		}
		await coldExecutor?.close();
		await h.closeAll();
	}
}, 60000);
