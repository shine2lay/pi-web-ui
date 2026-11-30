import { EventEmitter } from "node:events";
import { afterEach, expect, it, vi } from "vitest";
import { nativeSourceVerifier } from "../../server/lead-compaction-cold.js";
import * as codec from "../../server/lead-recovery-diagnostic.js";
const state = vi.hoisted(() => ({ event: "message", value: {} as unknown }));
vi.mock("node:worker_threads", () => ({
	Worker: class extends EventEmitter {
		constructor() {
			super();
			queueMicrotask(() => {
				this.emit(state.event, state.value);
				this.emit("exit", 0);
			});
		}
		async terminate() {}
	},
}));
afterEach(() => vi.restoreAllMocks());
const config = {
	sdkModule: "/fixture/sdk",
	openVikingRoot: "/fixture/ov",
	planPath: "/fixture/plan",
	sessionsRoot: "/fixture/sessions",
	identitiesDir: "/fixture/roles",
	rolloutStatePath: "/fixture/state",
};
it.each(["success", "abandoned", "error"])("%s followed by exit produces only the decisive outcome", async (kind) => {
	const format = vi.spyOn(codec, "formatRecoveryDiagnostic");
	state.event = kind === "error" ? "error" : "message";
	state.value =
		kind === "success"
			? { result: { validated: true } }
			: kind === "abandoned"
				? { error: "E_SPARSE_ABANDONED" }
				: new Error("PRIVATE");
	const result = nativeSourceVerifier(config)("/fixture/source", "fixture");
	if (kind === "success") await expect(result).resolves.toBeUndefined();
	else if (kind === "abandoned") await expect(result).rejects.toMatchObject({ code: "E_SPARSE_ABANDONED" });
	else
		await expect(result).rejects.toMatchObject({
			latestRecoveryFailure: { stage: "cold-transport", cause: "UNKNOWN" },
		});
	expect(format).toHaveBeenCalledTimes(kind === "error" ? 1 : 0);
});
