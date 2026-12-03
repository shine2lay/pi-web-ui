/** Ops #1181: lead-shrink fenced managers keep their synchronous native question writer. */
import { afterEach, describe, expect, it } from "vitest";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { questionHostFixture, queueRecords } from "../fixtures/question-commit-host.js";
import { ownerQuestionChange } from "../../server/queue-question-owner.js";
import { NativeQuestionWrite, supportsNativeQuestionWrite } from "../../server/queue-question-durability.js";
import { LeadAdmission } from "../../server/lead-compaction-admission.js";
import { fenceManager } from "../../server/lead-compaction-session.js";

const fixtures: ReturnType<typeof questionHostFixture>[] = [];
const fixture = () => {
	const f = questionHostFixture();
	fixtures.push(f);
	return f;
};
afterEach(() => {
	for (const f of fixtures.splice(0).reverse()) f.close();
});
const canonical = (manager: SessionManager) => {
	const file = manager.getSessionFile()!;
	expect(realpathSync(file)).toBe(file);
	return file;
};
const fenced = (f: ReturnType<typeof questionHostFixture>) => {
	const admission = new LeadAdmission();
	for (const manager of [f.parent, f.worker]) {
		canonical(manager);
		fenceManager(manager, admission);
		expect(Object.prototype.hasOwnProperty.call(manager, "appendCustomEntry")).toBe(true);
	}
	return admission;
};
const ownerAnswer = (f: ReturnType<typeof questionHostFixture>) =>
	f.host.commitQuestion!(f.binding.workerId, f.binding, ownerQuestionChange(f.binding, "Yes", "telegram"));

describe("question commits through a lead-shrink fenced manager", () => {
	it("a fenced manager is a native question writer and an owner relay commits and is acknowledged", async () => {
		const f = fixture();
		fenced(f);
		expect(supportsNativeQuestionWrite(f.worker)).toBe(true);
		expect(supportsNativeQuestionWrite(f.parent)).toBe(true);
		const result = await ownerAnswer(f);
		expect(result).toMatchObject({ status: "committed" });
		expect(queueRecords(SessionManager.open(f.binding.worker)).map((r) => r.op)).toEqual(["owner_admission"]);
	});

	it("a fenced manager acknowledges a native metadata append", () => {
		const f = fixture();
		fenced(f);
		const proof = new NativeQuestionWrite(f.parent);
		try {
			f.parent.appendCustomEntry("synthetic-meta", { v: 1 });
			expect(() => proof.acknowledgeMetadata("synthetic-meta", { v: 1 })).not.toThrow();
		} finally {
			proof.close();
		}
	});

	it("an unfenced manager with a replaced append method is still unsupported", () => {
		const f = fixture();
		const original = f.worker.appendCustomEntry.bind(f.worker);
		f.worker.appendCustomEntry = (...args: Parameters<SessionManager["appendCustomEntry"]>) => original(...args);
		expect(supportsNativeQuestionWrite(f.worker)).toBe(false);
		expect(() => new NativeQuestionWrite(f.worker)).toThrow(/runtime is unsupported/);
	});

	it("a fence wrapping an already replaced append method is still unsupported", () => {
		const f = fixture();
		const original = f.worker.appendCustomEntry.bind(f.worker);
		f.worker.appendCustomEntry = (...args: Parameters<SessionManager["appendCustomEntry"]>) => original(...args);
		fenceManager(f.worker, new LeadAdmission());
		expect(supportsNativeQuestionWrite(f.worker)).toBe(false);
	});

	it("a fenced manager whose file a running shrink owns refuses with the fence's error", async () => {
		const f = fixture();
		const admission = fenced(f);
		expect(admission.acquire(admission.file(canonical(f.worker)))).toBe(true);
		const result = await ownerAnswer(f);
		expect(result.status).not.toBe("committed");
		const reason = "reason" in result ? result.reason : "";
		expect(reason).toMatch(/file-owned-for-compaction/);
		expect(reason).not.toMatch(/unsupported/);
		expect(queueRecords(SessionManager.open(f.binding.worker))).toEqual([]);
	});
});
