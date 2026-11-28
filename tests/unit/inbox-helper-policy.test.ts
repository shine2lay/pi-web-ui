import { expect, it } from "vitest";
import { defaultRoleConfig, defaultSettings, parseRoleConfig } from "../../server/identity-config.js";
import { configuredHelperAdmission } from "../../server/inbox-helper-policy.js";

function role(raw: Record<string, unknown>) {
	return { id: "beta", homeChat: "/fixture/home", role: parseRoleConfig(raw, defaultSettings()) };
}
it("absent canonical count consumes three without changing default role serialization", () => {
	expect(configuredHelperAdmission(role({}), true)).toMatchObject({ k: 3, homeWorking: true });
	expect(Object.hasOwn(defaultRoleConfig(), "inbox")).toBe(false);
});
it.each([3, 4])("canonical configured count %s reaches admission unchanged", (helpers) => {
	expect(configuredHelperAdmission(role({ inbox: { helpers } }), false)).toEqual({
		role: "beta",
		homeChat: "/fixture/home",
		homeWorking: false,
		k: helpers,
	});
});
it.each([{ helpers: 2 }, { helpers: "4" }, {}, { helpers: 4, extra: true }, null])(
	"invalid canonical inbox configuration never falls back to three (%j)",
	(inbox) => {
		expect(() => configuredHelperAdmission(role({ inbox }), true)).toThrow("E_RPI_UNKNOWN");
	},
);
it("missing HOME cannot launch a helper", () => {
	expect(() => configuredHelperAdmission({ ...role({}), homeChat: null }, true)).toThrow("E_RPI_HOME_ONLY");
});
