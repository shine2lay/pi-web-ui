import { inboxHelpers } from "./identity-config.js";
import { identityRegistry, type IdentityDef } from "./identities.js";
import type { InboxHelperAdmission, InboxHelperHost } from "./inbox-helper-host.js";

/** Only consume the canonical parsed role config; never inspect identity.json independently. */
export function configuredHelperAdmission(
	role: Pick<IdentityDef, "id" | "homeChat" | "role">,
	homeWorking: boolean,
): InboxHelperAdmission {
	if (role.role.problems.length) throw new Error("E_RPI_UNKNOWN: invalid role configuration");
	if (!role.homeChat) throw new Error("E_RPI_HOME_ONLY");
	return { role: role.id, homeChat: role.homeChat, homeWorking, k: inboxHelpers(role.role.config) };
}

/** Trusted inbox-reader entry point only; exporting this does not schedule or activate helpers. */
export async function admitConfiguredHelpers(host: InboxHelperHost, roleId: string, homeWorking: boolean) {
	const registry = identityRegistry(true);
	if (registry.problems.length || registry.settings.problems.length) throw new Error("E_RPI_UNKNOWN");
	const role = registry.identities.find((candidate) => candidate.id === roleId);
	if (!role) throw new Error("E_RPI_ROLE");
	return host.admit(configuredHelperAdmission(role, homeWorking));
}
