import { InboxHelperController } from "./inbox-helper-controller.js";
import { InboxHelperHost, type InboxHelperHostPorts } from "./inbox-helper-host.js";
import { InboxHelperLauncher, type HelperLaunchPorts } from "./inbox-helper-launch.js";
import { loadHelperLaunchDefaults, type HelperDefaultPorts } from "./inbox-helper-launch-defaults.js";
import type { InboxHomeHost } from "./inbox-home-host.js";
import type { InboxHelperQueueMethods } from "./inbox-helper-queue-facade.js";
import { validateRawToolInvocation } from "./specialist-raw-runtime.js";
import { currentHelperHomeHandoff, selectHelperHomeHandoff } from "./inbox-helper-handoff.js";
import type { RoleMessageHost } from "./role-messages.js";
import { samePath } from "./identities.js";
import { recoverHelperInput } from "./inbox-helper-startup.js";
import { makeInboxReleaseTool } from "./inbox-helper-release-tool.js";
import { helperHomeQueueTransport, type HelperHomeQueueHost } from "./inbox-helper-home-queue.js";

export interface PriorityHelperPorts {
	priority: InboxHomeHost;
	queueRoot: string;
	defaults: HelperDefaultPorts;
	queueHost: HelperHomeQueueHost;
	deliverHome: NonNullable<RoleMessageHost["helperHandoff"]>["dispatch"];
	launcher: Omit<HelperLaunchPorts, "worker" | "accepted">;
	lifecycle: Omit<
		InboxHelperHostPorts,
		"runtime" | "home" | "taskTransport" | "prepare" | "allocate" | "abandon" | "append" | "launch"
	>;
	admission: ConstructorParameters<typeof InboxHelperController>[1];
}

/** Explicit priority-only assembly. No installed host, runtime mode or global setting is changed. */
export async function composePriorityHelpers(ports: PriorityHelperPorts) {
	if (ports.priority.mode !== "priority") throw new Error("E_RPI_HOME_ONLY");
	const runtime = ports.priority.runtime;
	if (runtime.ports.queue) throw new Error("E_RPI_CONFLICT");
	const defaults = await loadHelperLaunchDefaults(ports.queueRoot, ports.defaults);
	const transport = (role: string) => {
		const homeSession = ports.queueHost.home(role);
		return homeSession
			? { homeSession, port: helperHomeQueueTransport(role, homeSession, ports.queueHost) }
			: undefined;
	};
	const launcher = new InboxHelperLauncher({
		...ports.launcher,
		worker: defaults.take,
		accepted: (receipt) => controller.accepted(receipt),
	});
	const host = new InboxHelperHost({
		...ports.lifecycle,
		runtime,
		home: (role) => ports.queueHost.home(role),
		taskTransport: (role) => transport(role)?.port,
		prepare: defaults.prepare,
		allocate: (role) => launcher.allocate(role),
		abandon: (id, file) => launcher.abandon(id, file),
		append: (file, type, data) => launcher.append(file, type, data),
		launch: (binding, hooks) => launcher.launch(binding, hooks),
	});
	const controller = new InboxHelperController(host, ports.admission);
	if (runtime.ports.queue) throw new Error("E_RPI_CONFLICT");
	runtime.ports.qualifiedOrphanHelper = (claim) =>
		recoverHelperInput(runtime, claim, ports.lifecycle.authority, ports.launcher.item);
	runtime.ports.queue = (role) => {
		const target = transport(role);
		return (
			target && {
				homeSession: target.homeSession,
				find: target.port.find,
				accept: (intent, ref) => host.acceptTask(intent, ref),
			}
		);
	};
	const queueMethods: InboxHelperQueueMethods = {
		inboxHelperBinding: host.inboxHelperBinding.bind(host),
		inboxHelperIdentity: host.inboxHelperIdentity.bind(host),
		inboxHelperReply: host.inboxHelperReply.bind(host),
		inboxQueueAdd: host.inboxQueueAdd.bind(host),
		consumeHelperAdd: host.consumeHelperAdd.bind(host),
		inboxRelease: host.inboxRelease.bind(host),
	};
	return {
		host,
		makeReleaseTool: makeInboxReleaseTool,
		queueFacade: { ...queueMethods, validateRawToolInvocation },
		helperDelivery: controller.forDelivery,
		helperHandoff: {
			select: (row) => selectHelperHomeHandoff(runtime, row, (role) => ports.queueHost.home(role)),
			current: (row, handoff) => {
				const fresh = currentHelperHomeHandoff(runtime, row, (role) => ports.queueHost.home(role));
				return (
					!!fresh &&
					fresh.leaseId === handoff.leaseId &&
					fresh.epoch === handoff.epoch &&
					samePath(fresh.file, handoff.file)
				);
			},
			dispatch: ports.deliverHome,
		} satisfies NonNullable<RoleMessageHost["helperHandoff"]>,
		lastLaunchDecision: defaults.lastDecision,
	};
}
