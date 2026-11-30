import { expect, it } from "vitest";
import {
	formatRecoveryDiagnostic as format,
	readRecoveryDiagnostic as read,
	RECOVERY_STAGES,
} from "../../server/lead-recovery-diagnostic.js";
const at = "2026-11-30T05:00:00.000Z";
it.each([
	["recovery-not-ready", "RECOVERY_NOT_READY"],
	["native-recovery-mismatch", "NATIVE_RECOVERY_MISMATCH"],
	["sparse-owner-changed", "SPARSE_OWNER_CHANGED"],
	["slice-not-owned", "SLICE_NOT_OWNED"],
])("maps the exact plain Error literal %s, never a prefix", (message, cause) => {
	expect(format("recover-apply", new Error(message), at).cause).toBe(cause);
	expect(format("recover-apply", new Error(message + ": PRIVATE"), at).cause).toBe("UNKNOWN");
});
it("closed stage/code/time values distinguish the same error at different boundaries", () => {
	for (const stage of RECOVERY_STAGES) {
		expect(format(stage, new Error("native-prefix-changed"), at)).toEqual({
			stage,
			cause: "NATIVE_PREFIX_CHANGED",
			observedAt: at,
		});
	}
});
it("unknown/private values and accessor data never serialize or execute", () => {
	const privateValue = "PRIVATE_MESSAGE_STACK_PAYLOAD";
	for (const error of [
		new Error(privateValue),
		{ message: "native-prefix-changed " + privateValue },
		privateValue,
		null,
		{
			get message() {
				throw new Error("getter executed");
			},
		},
		{
			toString() {
				throw new Error("coercion executed");
			},
		},
		new Proxy(
			{},
			{
				getOwnPropertyDescriptor() {
					throw new Error(privateValue);
				},
			},
		),
	]) {
		const result = format("recover-source", error, at);
		expect(result.cause).toBe("UNKNOWN");
		expect(JSON.stringify(result)).not.toContain(privateValue);
	}
	const safe = format("cold-prefix", Object.assign(new Error("native-prefix-changed"), { payload: privateValue }), at);
	expect(read({ ...safe, stack: privateValue, payload: privateValue })).toEqual(safe);
	expect(Object.keys(read(safe)!)).toEqual(["stage", "cause", "observedAt"]);
});
it("malformed transport is rejected, not coerced or echoed", () => {
	const good = format("cold-apply", new Error("cold-authority-drift"), at);
	for (const patch of [
		{ stage: "private" },
		{ cause: "private" },
		{ observedAt: "yesterday" },
		{ observedAt: "2026-02-30T05:00:00.000Z" },
	]) {
		expect(read({ ...good, ...patch })).toBeUndefined();
	}
	expect(read(Object.create(good))).toBeUndefined();
	expect(() => format("cold-apply", null, "private time")).toThrow("invalid-recovery-diagnostic");
});
