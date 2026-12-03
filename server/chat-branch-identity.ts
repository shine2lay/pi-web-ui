import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { UiChatIdentity } from "./protocol.js";
import { identityRegistry, identityIdOfEntry, liveChatIdentityId, uiChatIdentity } from "./identities.js";
import type { IdentityEntryLike } from "./identities.js";
import { verifiedInboxHelperIdentity } from "./inbox-helper-queue-facade.js";

type BranchChat = {
	session: Pick<AgentSession, "sessionManager">;
	identityCache?: { sessionId: string; leafId: string | null; onBranch?: string | null };
};
export function chatBranchIdentity(conv: BranchChat): UiChatIdentity | undefined {
	const { identities } = identityRegistry();
	if (identities.length === 0) return undefined;
	try {
		const manager = conv.session.sessionManager;
		const helper = verifiedInboxHelperIdentity(manager.getSessionId(), manager.getBranch());
		if (helper) return uiChatIdentity(helper.role, identities);
	} catch {
		return undefined;
	} // Stale helper authority never falls back to cached/plain role.
	let onBranch = conv.identityCache?.onBranch;
	let file: string | undefined;
	try {
		const sm = conv.session.sessionManager;
		file = sm.getSessionFile() ?? undefined;
		const sessionId = sm.getSessionId();
		const leafId = sm.getLeafId();
		const c = conv.identityCache;
		if (!c || c.sessionId !== sessionId || c.leafId !== leafId) {
			onBranch = undefined;
			let id = leafId;
			while (id) {
				if (c && c.sessionId === sessionId && id === c.leafId) {
					onBranch = c.onBranch;
					break;
				}
				const entry = sm.getEntry(id);
				if (!entry) break;
				const found = identityIdOfEntry(entry as IdentityEntryLike);
				if (found !== undefined) {
					onBranch = found;
					break;
				}
				id = entry.parentId;
			}
			conv.identityCache = { sessionId, leafId, onBranch };
		}
	} catch {
		// the session is being replaced: keep what was known
	}
	return uiChatIdentity(liveChatIdentityId(onBranch, file, identities), identities);
}
