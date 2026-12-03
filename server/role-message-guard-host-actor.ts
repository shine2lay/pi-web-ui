import type { GuardActor } from "./role-message-guard-contract.js";

/** E's own maintenance identity (never a role; never accepted as a sender). */
export const HOST_ACTOR: GuardActor = {
	role: "pi-web-ui",
	sessionFile: "/pi-web-ui/role-message-guard/host",
	sessionId: "host",
	runtimeIncarnation: "host",
	task: { kind: "other", bindingId: "host" },
	currentHome: false,
	identityRevision: "host",
};
