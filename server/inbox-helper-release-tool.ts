import { defineTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { installedInboxHelpers, verifiedInboxHelperIdentity } from "./inbox-helper-queue-facade.js";

/** Bound-helper-only native effect. Ordinary chats never acquire this authority. */
export function makeInboxReleaseTool(): ToolDefinition {
	return defineTool({
		name: "inbox_release",
		label: "Return inbox item to HOME",
		description:
			"Return this helper's unanswered item to its accountable HOME without creating a new request or answer.",
		parameters: Type.Object(
			{
				need: Type.Union([
					Type.Literal("capability"),
					Type.Literal("check"),
					Type.Literal("owner_consent"),
					Type.Literal("plan"),
					Type.Literal("lead"),
					Type.Literal("grant"),
				]),
				note: Type.Optional(Type.String({ maxLength: 500 })),
			},
			{ additionalProperties: false },
		),
		execute: async (_id, params, _signal, _update, ctx) => {
			const host = installedInboxHelpers();
			const id = ctx.sessionManager.getSessionId();
			if (!verifiedInboxHelperIdentity(id, ctx.sessionManager.getBranch()) || !host?.inboxRelease)
				throw new Error("E_RPI_HELPER_ENTRY");
			await host.inboxRelease(id, params.need, params.note);
			return {
				content: [{ type: "text", text: "Returned to HOME; the original request still needs a reply." }],
				details: { released: true, replyOwed: true },
			};
		},
	});
}
