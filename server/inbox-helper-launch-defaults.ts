import { isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { UiTaskLaunch, UiTaskProfile } from "./protocol.js";
import { normDispatchLaunch } from "./queue-profile.js";

type Decision =
	{ launch: unknown } | { pending: true } | { refused: string } | { wait: { until: number }; line: string };
interface Resolver {
	resolveHelperLaunch(
		input: { profile?: UiTaskProfile; same: { model?: string; thinking?: string }; role: string },
		now: number,
		fire: () => void,
	): Decision;
}
export interface HelperDefaultPorts {
	/** Current host-owned HOME defaults each attempt, never message/task payload. */
	read(role: string): Promise<{ cwd: string; profile?: UiTaskProfile; same: { model?: string; thinking?: string } }>;
	now(): number;
	/** Signals the inbox reader; never launches a model directly. Reader also owns wait scheduling. */
	wake(role: string): void;
}

/** Canonical pi-queue resolver only; no router, fake task or fallback model in this host adapter. */
export async function loadHelperLaunchDefaults(queueRoot: string, ports: HelperDefaultPorts) {
	if (!isAbsolute(queueRoot)) throw new Error("E_RPI_UNKNOWN");
	const canonical = (await import(pathToFileURL(join(queueRoot, "helper-launch.ts")).href)) as Resolver;
	if (typeof canonical.resolveHelperLaunch !== "function") throw new Error("E_RPI_UNKNOWN");
	const ready = new Map<string, { cwd: string; launch: UiTaskLaunch }>();
	const decisions = new Map<string, Decision>();
	return {
		async prepare(role: string): Promise<boolean> {
			ready.delete(role);
			const current = await ports.read(role);
			if (!current.cwd) throw new Error("E_RPI_UNKNOWN");
			const decision = canonical.resolveHelperLaunch(
				{
					...(current.profile === undefined ? {} : { profile: structuredClone(current.profile) }),
					same: structuredClone(current.same),
					role,
				},
				ports.now(),
				() => ports.wake(role),
			);
			decisions.set(role, decision);
			if ("launch" in decision) {
				const launch = normDispatchLaunch(decision.launch); // Same native normalization as ordinary worker dispatch.
				if (!launch) throw new Error("E_RPI_UNKNOWN");
				ready.set(role, { cwd: current.cwd, launch });
				return true;
			}
			if ("pending" in decision || "refused" in decision || "wait" in decision) return false;
			throw new Error("E_RPI_UNKNOWN");
		},
		/** One prepared snapshot per allocation; a retry must read current HOME defaults again. */
		take(role: string) {
			const options = ready.get(role);
			if (!options) throw new Error("E_RPI_UNKNOWN: helper launch is not prepared");
			ready.delete(role);
			return options;
		},
		lastDecision(role: string): Decision | undefined {
			return decisions.get(role);
		},
	};
}
