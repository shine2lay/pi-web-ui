import { readQueueEntriesQualified } from "./queue-entries-tail.js";
import { taskQueueAll, taskQueueFromEntries } from "./task-queue.js";
import { requesterOf } from "./queue-requester.js";
import { samePath } from "./identities.js";
import { inboxDigest } from "./inbox-home-reader.js";
import type { HelperTicketAcceptancePorts } from "./inbox-helper-tickets.js";
import type { UiTaskProfile } from "./protocol.js";

export interface HelperHomeQueueTransport extends HelperTicketAcceptancePorts {
	readLaunchProfile(): Promise<UiTaskProfile | undefined>;
}

export interface HelperHomeQueueHost {
	/** Current authoritative role HOME; not a saved binding or task argument. */
	home(role: string): string | undefined;
	/** Existing native command lane, with a registered queue command (never model fallback). */
	dispatch(homeSession: string, bearer: string): Promise<boolean>;
}
const unknown = () => Object.assign(new Error("E_RPI_UNKNOWN"), { code: "E_RPI_UNKNOWN" });

/** Existing transcript reader/replay/requester validators, no parallel task journal or parser. */
export function helperHomeQueueTransport(
	role: string,
	homeSession: string,
	host: HelperHomeQueueHost,
): HelperHomeQueueTransport {
	const snapshot = async () => {
		const current = host.home(role);
		if (!current || !samePath(current, homeSession)) throw unknown();
		const entries = await readQueueEntriesQualified(homeSession);
		const all = taskQueueAll(entries); // Includes removed/dropped tasks; display projections do not.
		if (all.from) throw unknown();
		for (const entry of entries) {
			if (entry.type !== "custom") continue;
			const op = entry.data as { v?: unknown; op?: unknown; id?: unknown; origin?: unknown } | null;
			if (!op || op.v !== 1 || typeof op.op !== "string") throw unknown();
			if (
				op.op === "add" &&
				(!Number.isSafeInteger(op.id) ||
					!all.tasks.some((task) => task.id === op.id) ||
					(op.origin !== undefined && !requesterOf(op.origin)))
			)
				throw unknown();
		}
		if (host.home(role) !== current) throw unknown();
		return { entries, all };
	};
	return {
		async readLaunchProfile() {
			const { entries } = await snapshot();
			const queueId = entries[0]?.id;
			if (typeof queueId !== "string") throw unknown();
			return taskQueueFromEntries(entries, true, undefined, undefined, queueId).profile;
		},
		async find(opKey) {
			const { all } = await snapshot();
			const matches = all.tasks.flatMap((task) =>
				(task.origin?.inputs ?? []).flatMap((input) =>
					input.kind === "role" && input.via === "inbox-helper" && input.opKey === opKey && input.payloadSha256
						? [{ queuedTask: task.id, payloadSha256: input.payloadSha256 }]
						: [],
				),
			);
			if (matches.length > 1) throw unknown();
			return matches[0];
		},
		async requireHomeReady(_claim, intent) {
			if (!samePath(intent.homeSession, homeSession) || inboxDigest(intent.params) !== intent.payloadSha256)
				throw unknown();
			const { entries } = await snapshot();
			const queueId = entries[0]?.id;
			if (typeof queueId !== "string") throw unknown();
			const state = taskQueueFromEntries(entries, true, undefined, undefined, queueId);
			if (!state.autoApprove || state.pausedReason || state.hold || state.from)
				throw Object.assign(new Error("E_RPI_NEEDS_HOME"), { code: "E_RPI_NEEDS_HOME" });
		},
		dispatch: (target, bearer) => {
			if (!samePath(target, homeSession) || !host.home(role) || !samePath(host.home(role)!, homeSession))
				throw unknown();
			return host.dispatch(homeSession, bearer);
		},
	};
}
