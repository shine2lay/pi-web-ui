import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { readRecoveryDiagnostic } from "../../../server/lead-recovery-diagnostic.js";
it.each([
	["inspect", "known"],
	["inspect", "private"],
	["prefix", "known"],
	["prefix", "private"],
])("real worker %s/%s reports safe failures without opening a chat", async (mode, source) => {
	const worker = new Worker(new URL("../../../server/lead-compaction-cold-worker.ts", import.meta.url), {
		execArgv: ["--experimental-strip-types"],
		workerData: {
			mode,
			source,
			sessionId: "synthetic",
			config: { openVikingRoot: fileURLToPath(new URL("./fixtures", import.meta.url)) },
		},
	});
	try {
		const message = await new Promise<any>((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
			worker.once("exit", () => reject(new Error("worker exited without response")));
		});
		expect(message.error).toBe("cold-native-recovery-required");
		expect(JSON.stringify(message)).not.toContain("PRIVATE");
		expect(readRecoveryDiagnostic(message.latestRecoveryFailure)).toMatchObject({
			stage: `cold-${mode}`,
			cause: source === "known" ? "UNSUPPORTED_NATIVE_VERSION" : "UNKNOWN",
		});
	} finally {
		await worker.terminate();
	}
});
