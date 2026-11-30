import { afterEach, expect, it, vi } from "vitest";
import { nativeFixture } from "../helpers/lead-compaction-fixture.js";
import { createLeadChecks } from "../../server/lead-compaction-checks.js";
import type { LeadExecutor } from "../../server/lead-compaction-contract.js";

const fixtures: Awaited<ReturnType<typeof nativeFixture>>[] = [];
afterEach(() => {
	vi.restoreAllMocks();
	for (const f of fixtures.splice(0)) {
		expect(f.modelCalls()).toBe(0);
		f.close();
	}
});
it.each(["known", "private"])("cached finish/readback fault twin %s retains hold and error identity", async (kind) => {
	const f = await nativeFixture();
	fixtures.push(f);
	const error = new Error(kind === "known" ? "native-prefix-changed" : "PRIVATE_PAYLOAD");
	vi.spyOn(f.session, "refreshContext").mockImplementationOnce(() => {
		throw error;
	});
	const status = await f.host.tryApply(f.ticket());
	expect(status).toMatchObject({
		errorCode: "native-recovery-required",
		latestRecoveryFailure: {
			stage: "host-finish",
			cause: kind === "known" ? "NATIVE_PREFIX_CHANGED" : "UNKNOWN",
		},
	});
	expect(JSON.stringify(status)).not.toContain("PRIVATE");
	expect(f.acknowledgements()).toBe(0);
	expect(f.host.admission.file(f.source).recovery).toBe(true);
	// Rebuild the same isolated session; a readback failure must not acknowledge or release it.
	vi.spyOn(f.manager, "getEntries").mockImplementationOnce(() => {
		throw error;
	});
	f.configurePorts({ reconstruct: async () => f.session });
	await expect(f.host.recover(f.session.sessionId)).rejects.toBe(error);
	expect(f.host.latestRecoveryFailure(f.session.sessionId)).toMatchObject({
		stage: "recover-readback",
		cause: kind === "known" ? "NATIVE_PREFIX_CHANGED" : "UNKNOWN",
	});
	expect(f.acknowledgements()).toBe(0);
	expect(f.host.admission.file(f.source).recovery).toBe(true);
	await f.host.recover(f.session.sessionId);
	expect(f.host.latestRecoveryFailure(f.session.sessionId)).toBeUndefined();
	expect(f.acknowledgements()).toBe(1);
	expect(f.host.admission.file(f.source).recovery).toBe(false);
});
it("checks fallback replaces initial private failure with a newly observed safe failure", async () => {
	const host = {
		captureFence: vi.fn(),
		issueTicket: vi.fn(),
		tryApply: vi.fn(async () => ({ sessionId: "s", state: "blocked" as const, errorCode: "native-recovery-required" })),
		recover: vi.fn(async () => {
			throw new Error("PRIVATE_BODY");
		}),
	};
	const executor = { resume: async () => ({}) } as unknown as LeadExecutor;
	const status = await createLeadChecks(host, executor).recoverPending("s", "p", "h");
	expect(status.latestRecoveryFailure).toMatchObject({ stage: "checks-recover", cause: "UNKNOWN" });
	expect(JSON.stringify(status)).not.toContain("PRIVATE");
});
