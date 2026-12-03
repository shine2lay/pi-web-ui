import { createHash } from "node:crypto";
import { helperPrompt, type HelperLaunchPorts } from "./inbox-helper-launch.js";
import { readQualifiedTranscript } from "./queue-entries-tail.js";
import { userTextOf } from "./role-message-transcript.js";
import type { InboxHelperHostPorts } from "./inbox-helper-host.js";
import type { InboxClaim, InboxRuntime } from "./inbox-runtime.js";

/** Positive evidence only. An absent/partial journal cannot distinguish a queued acknowledgement from no start. */
export async function recoverHelperInput(
	runtime: InboxRuntime,
	claim: InboxClaim,
	authority: InboxHelperHostPorts["authority"],
	item: HelperLaunchPorts["item"],
): Promise<boolean> {
	try {
		if (!authority) return false;
		const row = runtime.ports.messages.byId(claim.key.slice(3));
		if (!row) return false;
		const entries = (await readQualifiedTranscript(claim.session)) as Array<{
			type: string;
			customType?: string;
			data?: unknown;
		}>;
		if (!entries.every((entry) => entry && typeof entry === "object")) return false;
		const identity = authority.readEntry(entries);
		const seals = entries.filter((entry) => entry.type === "custom" && entry.customType === "inbox-helper-seal");
		if (seals.length !== 1 || !authority.validSeal(seals[0].data)) return false;
		if (identity.result !== "valid" || identity.entry.id !== row.to.role) return false;
		const binding = identity.entry.inbox;
		if (binding.msgId !== row.id || binding.epoch !== claim.epoch || binding.leaseId !== claim.leaseId) return false;
		const payload = item(row.to.role, row.id);
		if (
			payload.msgId !== row.id ||
			payload.sender !== row.from.role ||
			payload.kind !== row.kind ||
			payload.text !== row.text
		)
			return false;
		const prompt = helperPrompt(payload);
		if (entries.map(userTextOf).find((text) => text !== undefined) !== prompt) return false;
		return await runtime.coordinate(claim.key, async (context) => {
			context.current(claim);
			return runtime.ports.messages.recoverHelperDelivery({
				kind: "helper-accepted",
				msgId: row.id,
				file: claim.session,
				epoch: claim.epoch,
				leaseId: claim.leaseId,
				promptHash: createHash("sha1").update(prompt).digest("hex"),
			});
		});
	} catch {
		return false;
	}
}
