import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { nativeSourceVerifier, type ColdNativeConfig } from "../../../server/lead-compaction-cold.js";
import { readRecoveryDiagnostic } from "../../../server/lead-recovery-diagnostic.js";
const state = vi.hoisted(() => ({ event: "message", value: {} as unknown, starts: 0, stops: 0 }));
vi.mock("node:worker_threads", () => ({
	Worker: class extends EventEmitter {
		constructor() {
			super();
			state.starts++;
			queueMicrotask(() => this.emit(state.event, state.value));
		}
		async terminate() {
			state.stops++;
		}
	},
}));
const config: ColdNativeConfig = {
	sdkModule: "/synthetic/sdk",
	openVikingRoot: "/synthetic/ov",
	planPath: "/synthetic/plan",
	sessionsRoot: "/synthetic/sessions",
	identitiesDir: "/synthetic/roles",
	rolloutStatePath: "/synthetic/state",
};
async function failure(event: string, value: unknown) {
	state.event = event;
	state.value = value;
	state.starts = 0;
	state.stops = 0;
	const result = await nativeSourceVerifier(config)("/synthetic/source", "synthetic").catch((error) => error);
	expect(state.starts).toBe(1);
	expect(state.stops).toBe(1);
	return result;
}
it("worker diagnostic survives transport, but extra fields do not", async () => {
	const safe = { stage: "cold-inspect", cause: "UNSUPPORTED_NATIVE_VERSION", observedAt: new Date().toISOString() };
	const error = await failure("message", {
		error: "cold-native-recovery-required",
		latestRecoveryFailure: { ...safe, payload: "PRIVATE" },
		stack: "PRIVATE",
	});
	expect(error.message).toBe("cold-native-recovery-required");
	expect(error.code).not.toBe("E_SPARSE_ABANDONED");
	expect(error.latestRecoveryFailure).toEqual(safe);
	expect(JSON.stringify(error)).not.toContain("PRIVATE");
});
it.each(["error", "exit", "message"])("%s without valid metadata becomes cold-transport UNKNOWN", async (event) => {
	const error = await failure(event, {
		message: "PRIVATE",
		error: "PRIVATE",
		latestRecoveryFailure: { stage: "PRIVATE", cause: "PRIVATE" },
	});
	expect(error.message).toBe("cold-native-recovery-required");
	expect(JSON.stringify(error)).not.toContain("PRIVATE");
	expect(readRecoveryDiagnostic(error.latestRecoveryFailure)).toMatchObject({
		stage: "cold-transport",
		cause: "UNKNOWN",
	});
});
it("abandoned retains the existing guard identity", async () => {
	const error = await failure("message", { error: "E_SPARSE_ABANDONED" });
	expect(error.code).toBe("E_SPARSE_ABANDONED");
	expect(error.latestRecoveryFailure).toBeUndefined();
});
it("worker success is still accepted without retry", async () => {
	state.event = "message";
	state.value = { result: { validated: true } };
	state.starts = 0;
	state.stops = 0;
	await expect(nativeSourceVerifier(config)("/synthetic/source", "synthetic")).resolves.toBeUndefined();
	expect(state.starts).toBe(1);
	expect(state.stops).toBe(1);
});
