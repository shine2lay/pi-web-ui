// Frozen Ops1154 A4-partial-content and A4-receipt (QA256 F4). External harness only.
// Hypothesis: when the real executor worker dies in the middle of the archive (after some content
// files are stored and before the receipt; or with the receipt durable and not yet read back),
// resuming the SAME plan with a new worker finishes that one archive and the host cuts exactly once.
// Falsified by: a second archive identity, a second plan or another plan hash, a journal that is
// not an extension of what was there before, a cursor going backwards, or a cut count other than 1.
// The crash is a real one: the store answers the chosen request with an error while the driver
// terminates the worker thread; the first resume must REJECT as an exited worker, not return a status.
import assert from "node:assert/strict";
import { acceptanceFixture } from "./lead-compaction-acceptance-fixture.mts";

const RECEIPT = "/receipt.json";
const BATCH_WRITE = "/api/v1/content/batch-write";
type StoreRequest = { method: string; path: string; uri: string; body: Record<string, unknown> };
const writeTarget = (body: Record<string, unknown>): string =>
	String((body.operations as { uri?: string }[] | undefined)?.[0]?.uri ?? "");

export async function runCrashCase(id: string, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
	const point = input.crash;
	assert.ok(point === "partial-content" || point === "receipt", `unknown crash point for ${id}`);
	let armed = false;
	let faultHits = 0;
	let restarting: Promise<void> | undefined;
	const atCrash = { contentFiles: -1, receiptStored: false };
	const f = await acceptanceFixture(false, undefined, (request: StoreRequest) => {
		if (!armed) return;
		const stored = [...f.server.store.keys()] as string[];
		let root: string | undefined;
		if (point === "partial-content" && request.method === "POST" && request.path === BATCH_WRITE) {
			// One file per call: fail the first content write that follows an already stored content file.
			const target = writeTarget(request.body);
			const folder = String(request.body.root_uri ?? "");
			if (folder && !target.endsWith(RECEIPT) && !stored.includes(target) && stored.some((key) => key.startsWith(folder)))
				root = folder;
		}
		if (point === "receipt" && request.path === "/api/v1/content/read" && request.uri.endsWith(RECEIPT) && stored.includes(request.uri))
			root = request.uri.slice(0, -RECEIPT.length + 1);
		if (!root) return;
		armed = false;
		faultHits++;
		atCrash.contentFiles = stored.filter((key) => key.startsWith(root) && !key.endsWith(RECEIPT)).length;
		atCrash.receiptStored = stored.some((key) => key.startsWith(root) && key.endsWith(RECEIPT));
		// Terminates the worker thread now; this answer is never acted on by a live executor.
		restarting = f.restartExecutor();
		return { status: 503, body: { status: "error", error: { code: "UNAVAILABLE", message: "external executor crash point" } } };
	});
	try {
		const sessionId = f.f.fence().sessionId;
		const cuts = () => f.entries().filter((entry: { type: string }) => entry.type === "compaction").length;
		const prepared = await f.executor().prepare(f.host.captureFence(sessionId));
		assert.ok(prepared.originalFence, "real executor must produce a plan");
		const journals = [f.journal()];
		armed = true;
		const first = await f.executor().resume(prepared.planId, prepared.planHash).then(
			() => "returned",
			(error: Error) => String(error?.message ?? error),
		);
		assert.equal(faultHits, 1, `${id}: the crash point must be reached exactly once`);
		await restarting;
		assert.match(first, /^Lead executor exited/, `${id}: the worker must die at the crash point instead of answering`);
		assert.equal(cuts(), 0, `${id}: no cut may exist before the archive is complete`);
		if (point === "partial-content") {
			assert.ok(atCrash.contentFiles >= 1, "some content must be stored before the crash");
			assert.equal(atCrash.receiptStored, false, "the receipt must not exist yet");
		} else assert.equal(atCrash.receiptStored, true, "the receipt must be durable at the crash");
		journals.push(f.journal());
		const ticket = await f.executor().resume(prepared.planId, prepared.planHash);
		assert.ok(!("state" in ticket), `${id}: the resumed plan must yield a host ticket`);
		journals.push(f.journal());
		const status = await f.apply(ticket);
		assert.equal(status.state, "applied");
		journals.push(f.journal());
		await f.restartExecutor();
		const replay = await f.executor().resume(prepared.planId, prepared.planHash);
		journals.push(f.journal());
		const rows = f.records();
		const plans = rows.filter((row: { kind: string }) => row.kind === "plan");
		const cursors = rows.filter((row: { cursor?: unknown }) => typeof row.cursor === "number").map((row: { cursor: number }) => row.cursor);
		const receipts = ([...f.server.store.keys()] as string[]).filter((key) => key.endsWith(RECEIPT));
		const writes = (f.server.requests as StoreRequest[]).filter((request) => request.method === "POST" && request.path === BATCH_WRITE);
		return {
			cuts: cuts(),
			archiveIdentities: new Set(receipts.map((key) => key.slice(0, -RECEIPT.length))).size,
			planHashUnchanged: plans.length === 1 && plans[0].executor.planHash === prepared.planHash,
			attemptsAppendOnly: journals.every((journal, index) => index === 0 || journal.startsWith(journals[index - 1])),
			cursorRegressions: cursors.filter((cursor: number, index: number) => index > 0 && cursor < cursors[index - 1]).length,
			faultHits,
			executorExited: true,
			contentFilesAtCrash: atCrash.contentFiles,
			receiptStoredAtCrash: atCrash.receiptStored,
			receiptWrites: writes.filter((request) => writeTarget(request.body).endsWith(RECEIPT)).length,
			attemptRows: rows.filter((row: { kind: string }) => row.kind === "attempt").length,
			replayState: replay.state,
		};
	} finally {
		await restarting?.catch(() => {});
		await f.close();
	}
}
