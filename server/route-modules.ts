/**
 * The self-contained HTTP route modules `server/index.ts` mounts at start-up, in order. New route modules are
 * added here, not in `server/index.ts`, which may not grow (`wt check` WT-SIZE-500 legacy ratchet).
 */
import type { Express } from "express";
import { registerFileTransferRoutes } from "./file-transfer-routes.js";
import { identitiesDir } from "./identities.js";
import { registerOpenVikingRoutes, systemExplorerClock } from "./openviking/index.js";

export interface RouteModules {
	/** Server stop: the modules' shutdown hooks (the Memory Explorer ends its held deletes, spec-explorer-writes.md). */
	stop(): Promise<void>;
}

/** `runningServer`: true at server start only, so a process exit also ends the explorer's held deletes. */
export function registerRouteModules(
	app: Express,
	getCwd: (clientId: string) => string | undefined,
	runningServer = false,
): RouteModules {
	registerFileTransferRoutes(app, getCwd);
	const shutdownHooks: Array<() => Promise<void>> = [];
	// OpenViking memory (GET overview/audit) and the Memory Explorer: no owner lock (Ops #1236), address check only.
	registerOpenVikingRoutes(app, {
		explorer: {
			clock: systemExplorerClock,
			onShutdown: (hook) => shutdownHooks.push(hook),
			// Specialist configs, read for the Explorer's display-only slug label (v2 §5l.15).
			identitiesDir: identitiesDir(),
		},
	});
	const stop = () => Promise.all(shutdownHooks.map((hook) => hook())).then(() => undefined);
	if (runningServer) {
		// Exits that skip shutdown() (the systemd quit, restart_service) still end the held deletes: that part of
		// the hook is synchronous; a second call after shutdown() finds nothing left to end.
		process.once("exit", () => void stop());
	}
	return { stop };
}
