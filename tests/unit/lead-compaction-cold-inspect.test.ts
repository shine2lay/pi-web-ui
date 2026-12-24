import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterAll, beforeAll, expect, it } from "vitest";

// Ops #1922: the cold inspect worker reads the (huge) handoff journal only when the chat's own branch carries a
// sparse marker. The worker is the real file; the OpenViking modules it loads are small stand-ins in a temp root.
let root = "";
const readMark = () => join(root, "journal-read");
beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "cold-inspect-"));
	const v2 = join(root, "src/v2");
	mkdirSync(v2, { recursive: true });
	writeFileSync(
		join(v2, "fold-binding.ts"),
		`export const readDurableFoldBinding = () => ({ entries: [{ version: 3 }] });`,
	);
	writeFileSync(
		join(v2, "lead-sparse-chain.ts"),
		`export const isSparseMarker = (e: any) => e?.type === "custom" && e.customType === "openviking.lead-sparse";`,
	);
	// The stand-in recovery fails on a contradiction like the real one: a marker whose plan row is missing.
	writeFileSync(
		join(v2, "lead-sparse-recovery.ts"),
		`export function sparseRecoveryObligations(branch: any[], records: any[]) {
			const out: any[] = [];
			for (const e of branch) if (e.customType === "openviking.lead-sparse") {
				if (!records.some((r) => r.plan_id === e.data.applicationId)) throw new Error("E_SPARSE_APPLY_CONTRADICTION");
				out.push({ applicationId: e.data.applicationId });
			}
			return out;
		}`,
	);
	writeFileSync(
		join(v2, "lead-handoff-plan.ts"),
		`import { readFileSync, writeFileSync } from "node:fs";
		export function readLeadHandoffRecords(path: string) {
			writeFileSync(${JSON.stringify(readMark())}, "read");
			return JSON.parse(readFileSync(path, "utf8")); // a missing or invalid journal throws
		}`,
	);
	writeFileSync(
		join(root, "sdk.mjs"),
		`import { readFileSync } from "node:fs";
		export const SessionManager = { open: (f) => ({ getBranch: () => JSON.parse(readFileSync(f, "utf8")) }) };`,
	);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

async function inspect(branch: unknown[], journal?: unknown | "invalid") {
	rmSync(readMark(), { force: true });
	const source = join(root, "chat.json");
	writeFileSync(source, JSON.stringify(branch));
	const planPath = join(root, "journal.json");
	if (journal === undefined) rmSync(planPath, { force: true });
	else writeFileSync(planPath, journal === "invalid" ? "{not json" : JSON.stringify(journal));
	const worker = new Worker(new URL("../../server/lead-compaction-cold-worker.ts", import.meta.url), {
		execArgv: ["--experimental-strip-types"],
		workerData: {
			mode: "inspect",
			source,
			sessionId: "s",
			config: { openVikingRoot: root, sdkModule: join(root, "sdk.mjs"), planPath, sessionsRoot: root },
		},
	});
	try {
		const message = await new Promise<any>((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
		});
		let read = false;
		try {
			read = readFileSync(readMark(), "utf8") === "read";
		} catch {}
		return { message, read };
	} finally {
		await worker.terminate();
	}
}
const marker = { type: "custom", customType: "openviking.lead-sparse", data: { applicationId: "p1", phase: "start" } };
const plain = [{ type: "message", id: "a" }];

it("a branch with no sparse marker never reads the journal (a missing one would throw) and has nothing pending", async () => {
	const r = await inspect(plain);
	expect(r.read).toBe(false);
	expect(r.message).toEqual({ result: { validated: true, pending: [] } });
});
it("an invalid journal does not stop a chat without markers", async () => {
	const r = await inspect(plain, "invalid");
	expect(r.read).toBe(false);
	expect(r.message.result.pending).toEqual([]);
});
it("a branch with a marker reads the journal and returns its obligations", async () => {
	const r = await inspect([...plain, marker], [{ plan_id: "p1" }]);
	expect(r.read).toBe(true);
	expect(r.message.result).toEqual({ validated: true, pending: [{ applicationId: "p1" }] });
});
it("a marker whose plan row is missing still fails as before", async () => {
	const r = await inspect([...plain, marker], []);
	expect(r.read).toBe(true);
	expect(r.message.error).toBe("cold-native-recovery-required");
});
it("an invalid or missing journal still stops a chat that has markers", async () => {
	expect((await inspect([marker], "invalid")).message.error).toBe("cold-native-recovery-required");
	expect((await inspect([marker])).message.error).toBe("cold-native-recovery-required");
});
