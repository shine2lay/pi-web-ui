import { join } from "node:path";
import {
	INSTALLED_HOME_INBOX_MODE,
	NativeInboxBaseline,
	nativeBaselinePins,
	type HomeInboxMode,
} from "./inbox-native-baseline.js";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { inheritInboxRoot, nativeInboxRoot, type NativeRoot } from "./inbox-native-dispatch.js";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { InboxRuntime, compareInboxPriority, type InboxClaim, type InboxRuntimePorts } from "./inbox-runtime.js";
import { installRoleMailBoundary } from "./role-mail-boundary.js";
import { ownTaskOf } from "./own-task.js";
import { taskQueueAll } from "./task-queue.js";
import {
	queueEntriesOf,
	roleMessageText,
	type RoleMessageRecord,
	type RoleMessageSender,
	type RoleMessageSendInput,
} from "./role-messages.js";
import { homePriority, readHomeMessages } from "./inbox-home-reader.js";
import { samePath } from "./identities.js";
import type { RoleMessageGuardSendResult } from "./role-message-guard-host.js";

type Home = { id: string; homeChat?: string | null };
/** Ops #1180/#1231: backstop for how long a send waits for the HOME inbox start after a restart before it is
 *  refused. The start only begins after the restart's carry-on and queue chats (index.ts), which took up to
 *  532 s in the week to 12-02; a send needed up to 399 s. 30 min is 3x that p100 and only guards a hung start. */
export const HOME_INBOX_START_WAIT_MS = 30 * 60_000;
const sinceServerStart = () => Math.round(process.uptime() * 1000);
let service: InboxHomeHost | undefined;
export function configureInboxHome(host: InboxHomeHost | undefined): void {
	service = host;
}

/** Ordinary HOME integration only. No helper launch, native queue or owner-source admission. */
export class InboxHomeHost {
	/** Retention remains available even when this service is absent or execution is withdrawn. */
	static retentionPinsFor(ledgerFile: string): ReadonlySet<string> {
		return nativeBaselinePins(ledgerFile);
	}
	private runtimeInstance: InboxRuntime | undefined;
	get runtime(): InboxRuntime {
		if (this.mode === "temporary_native_baseline") throw new Error("Native ordering cannot enter inbox runtime");
		return (this.runtimeInstance ??= new InboxRuntime({ ...this.ports, senderTask: (file) => this.senderTask(file) }));
	}
	private senderTask(file: string) {
		const value = this.metadata.get(file);
		if (!this.metadata.has(file) || value instanceof Error) throw new Error("E_RPI_UNKNOWN: sender metadata");
		return value;
	}
	private metadata = new Map<string, ReturnType<NonNullable<InboxRuntimePorts["senderTask"]>> | Error>();
	private active = new Map<string, InboxClaim>();
	private roots = new Map<string, NativeRoot>();
	private ready = false;
	private readonly baseline: NativeInboxBaseline;
	private landings = new Map<string, Promise<void>>();
	private replies = new Map<string, Promise<unknown>>();
	private startSettled!: () => void;
	/** Settles (never rejects) once the first start attempt ends, whether it worked or failed. */
	private readonly startAttempt = new Promise<void>((resolve) => (this.startSettled = resolve));
	/** The guard must recover before inbox intents can be qualified. */
	async startWithGuard(changed: () => void): Promise<void> {
		const began = sinceServerStart();
		let guardMs = 0;
		const timing = () => `in ${sinceServerStart()} ms after server start (began at ${began} ms; guard ${guardMs} ms)`;
		try {
			await this.ports.guard.start().finally(() => (guardMs = sinceServerStart() - began));
			await this.start();
			console.log(`[home-inbox] cutover ready ${timing()}`); // Ops #1231: logged on every start
		} catch (error) {
			console.log(`[home-inbox] cutover failed ${timing()}: ${(error as Error)?.message ?? String(error)}`);
			console.error("HOME inbox recovery unavailable", error);
		} finally {
			this.startSettled();
			changed();
		}
	}
	/** Ops #1180: a send made before the native cutover exists waits for the start attempt (bounded), then
	 *  meets the unchanged admission; a failed or overlong start is still refused by it. */
	async whenStarted(): Promise<void> {
		if (this.mode !== "temporary_native_baseline") return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			await Promise.race([this.startAttempt, new Promise<void>((r) => (timer = setTimeout(r, this.startWaitMs)))]);
		} finally {
			clearTimeout(timer);
		}
	}
	async start(): Promise<void> {
		this.ready = false;
		if (this.mode === "temporary_native_baseline") {
			try {
				this.baseline.start();
			} finally {
				this.startSettled();
			}
			return;
		}
		if (this.ports.guard.state.status !== "ready")
			throw new Error("E_RPI_UNKNOWN: approval guard unavailable; requests retained; guard recovery required");
		await this.refresh();
		await this.runtime.recover();
		this.ready = this.ports.guard.state.status === "ready";
	}
	constructor(
		readonly ports: InboxRuntimePorts,
		readonly homes: () => readonly Home[],
		readonly mode: HomeInboxMode = "priority",
		private readonly startWaitMs = HOME_INBOX_START_WAIT_MS,
	) {
		this.baseline = new NativeInboxBaseline(ports, homes);
		if (mode === "temporary_native_baseline")
			ports.messages.registerNativeAdmission((sender, input) => this.baseline.refusal(sender, input));
		if (mode === "priority") void this.runtime;
	}
	role(file: string | undefined): string | undefined {
		return file ? this.homes().find((h) => h.homeChat && samePath(h.homeChat, file))?.id : undefined;
	}
	async refresh(): Promise<void> {
		const files = [...new Set(readHomeMessages(this.ports.roleMessagesFile).map((r) => r.from.file))];
		// Many senders share a few queue chats: each queue is read and folded once per refresh (Ops #1842).
		const queues = new Map<string, Promise<ReturnType<typeof taskQueueAll>>>();
		const queueOf = (file: string) => {
			let queue = queues.get(file);
			if (!queue) queues.set(file, (queue = queueEntriesOf(file, true).then((entries) => taskQueueAll(entries))));
			return queue;
		};
		await Promise.all(
			files.map(async (file) => {
				try {
					if (!file) {
						this.metadata.set(file, undefined);
						return;
					}
					const own = ownTaskOf(await queueEntriesOf(file));
					if (!own) {
						this.metadata.set(file, undefined);
						return;
					}
					if (!own.queueChat) throw new Error("Unqualified sender queue");
					this.metadata.set(file, { own, queue: await queueOf(own.queueChat) });
				} catch {
					this.metadata.set(file, new Error("E_RPI_UNKNOWN"));
				}
			}),
		);
	}
	private nativeRanks(role: string, records: RoleMessageRecord[]): Map<string, number> {
		const ports = { now: this.ports.now, senderTask: (file: string) => this.senderTask(file) };
		const ranked = records
			.filter((r) => r.to.role === role && !r.peer)
			.map((r) => ({
				id: r.id,
				key: `rm:${r.id}`,
				at: r.at,
				...homePriority(r, records, ports),
			}))
			.sort(compareInboxPriority);
		return new Map(ranked.map((r, index) => [r.id, index]));
	}
	async orderWaiting(records: readonly RoleMessageRecord[]): Promise<readonly RoleMessageRecord[]> {
		if (this.mode === "temporary_native_baseline") {
			// Nothing to put in order, so nothing to read (Ops #1842): this runs on every tick of the role messages.
			if (records.length < 2) return records;
			try {
				await this.refresh();
				const source = readHomeMessages(this.ports.roleMessagesFile);
				const result = [...records];
				for (const home of this.homes()) {
					if (!home.homeChat) continue;
					const ranks = this.nativeRanks(home.id, source);
					const slots = records.flatMap((r, i) =>
						!r.peer && r.kind !== "reply" && r.to.role === home.id && (!r.target || samePath(r.target, home.homeChat!))
							? [i]
							: [],
					);
					const ordered = slots
						.map((i) => records[i])
						.sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
					slots.forEach((slot, i) => {
						result[slot] = ordered[i];
					});
				}
				return result;
			} catch (error) {
				console.error("HOME advisory ordering unavailable; native order retained", error);
				return records;
			}
		}
		if (!this.ready || this.ports.guard.state.status !== "ready") return records;
		await this.refresh();
		await this.runtime.recover(false);
		const result = [...records];
		for (const home of this.homes()) {
			if (!home.homeChat) continue;
			const slots = records
				.map((r, i) =>
					!r.peer && r.to.role === home.id && (!r.target || samePath(r.target, home.homeChat!)) && r.kind !== "reply"
						? i
						: -1,
				)
				.filter((i) => i >= 0);
			const read = this.runtime.read(home.id);
			if (read.status !== "ok") continue;
			const ranks = new Map(read.items.map((item, i) => [item.source.ref, i]));
			const ordered = slots
				.map((i) => records[i])
				.sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
			slots.forEach((slot, i) => {
				result[slot] = ordered[i];
			});
		}
		return result;
	}
	retentionPins(): ReadonlySet<string> {
		if (this.mode === "temporary_native_baseline") return nativeBaselinePins(this.ports.ledgerFile);
		const pins = new Set<string>();
		for (const home of this.homes()) {
			const read = this.runtime.read(home.id);
			if (read.status !== "ok") throw new Error("E_RPI_UNKNOWN");
			for (const item of read.items)
				if (item.lifecycle.lease || item.lifecycle.effect || item.lifecycle.state === "open") pins.add(item.source.ref);
		}
		return pins;
	}
	async select(file: string, rows: readonly { id: string; passive: boolean }[]): Promise<string[]> {
		if (this.mode === "temporary_native_baseline") {
			try {
				const role = this.role(file);
				if (!role) return rows.map((r) => r.id);
				await this.refresh();
				const ranks = this.nativeRanks(role, readHomeMessages(this.ports.roleMessagesFile));
				return [...rows].sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity)).map((r) => r.id);
			} catch (error) {
				console.error("HOME advisory selection unavailable; native order retained", error);
				return rows.map((r) => r.id);
			}
		}
		const role = this.role(file);
		if (!role) return rows.map((r) => r.id);
		await this.refresh();
		const read = this.runtime.read(role);
		if (read.status !== "ok") return rows.map((r) => r.id); // legacy transport survives UNKNOWN; no claim/effect is admitted
		const ids = new Set(rows.map((r) => r.id));
		return read.items.filter((i) => ids.has(i.source.ref)).map((i) => i.source.ref);
	}
	async landed(file: string, id: string | undefined, session?: AgentSession, message?: AgentMessage): Promise<void> {
		const pending = (this.landings.get(file) ?? Promise.resolve()).then(() => this.land(file, id, session, message));
		this.landings.set(file, pending);
		try {
			await pending;
		} finally {
			if (this.landings.get(file) === pending) this.landings.delete(file);
		}
	}
	private async land(
		file: string,
		id: string | undefined,
		session?: AgentSession,
		message?: AgentMessage,
	): Promise<void> {
		if (this.mode === "temporary_native_baseline" || !this.ready || this.ports.guard.state.status !== "ready") return;
		const role = this.role(file);
		if (!role) return;
		await this.refresh();
		const read = this.runtime.read(role);
		if (read.status !== "ok") return;
		const provenance =
			session && message ? nativeInboxRoot(session.sessionManager, file, message, this.ports.messages) : undefined;
		const item = id
			? read.items.find((i) => i.source.ref === id)
			: provenance?.sourceKind === "owner"
				? read.items.find((i) => i.class !== "passive" && i.lifecycle.state === "open")
				: undefined;
		if (!item || item.class === "passive" || this.active.has(file)) return;
		if (this.runtime.failedAttempts(item.key) >= 3) {
			if (!provenance) return;
			const original = this.ports.messages.byId(item.source.ref);
			// Even a legacy attempt without metadata already consumed this original role-chain root.
			if (provenance.sourceKind === "role" && original && provenance.rootRef === `rm:${original.root ?? original.id}`)
				return;
		}
		const claim = await this.runtime.claim(
			item.key,
			{ kind: "home", role, session: file },
			provenance && session ? { sm: session.sessionManager, provenance } : undefined,
		);
		if ("leaseId" in claim) {
			this.active.set(file, claim);
			if (provenance) this.roots.set(file, provenance);
			else this.roots.delete(file);
		}
	}
	async ended(file: string, outcome: "turn_completed" | "aborted", session: AgentSession): Promise<void> {
		if (this.mode === "temporary_native_baseline") return;
		const claim = this.active.get(file);
		const role = this.role(file);
		if (!claim || !role) return;
		this.active.delete(file);
		const record = this.ports.messages.byId(claim.key.slice(3));
		const hadAlarm = this.runtime
			.audit(role, role)
			.some((line) => line.key === claim.key && line.op === "alarm" && line.cause === "unanswered");
		const replied = !!record?.replyId;
		await this.runtime.end(
			claim,
			replied
				? "replied"
				: outcome === "aborted"
					? outcome
					: record?.kind === "question" || record?.kind === "request"
						? "turn_ended_unanswered"
						: "turn_completed",
		);
		const read = this.runtime.read(role);
		if (!read || read.status !== "ok") return;
		const item = read.items.find((i) => i.key === claim.key);
		const failures = this.runtime.failedAttempts(claim.key);
		// Self-generated continuation is not an independent event (RETRY3).
		if (record && item?.lifecycle.state === "open" && !item.lifecycle.effect && failures < 3) {
			const continuation: AgentMessage = {
				role: "user",
				timestamp: this.ports.now(),
				content: [
					{
						type: "text",
						text: `[Unanswered from attempt ${item.lifecycle.attempts} — reply with message_role kind "reply", replyTo "${record.id}"]\n${roleMessageText(record)}`,
					},
				],
			};
			inheritInboxRoot(continuation, this.roots.get(file));
			session.agent.followUp(continuation);
		}
		if (item && !hadAlarm && failures >= 3 && item.lifecycle.state === "open")
			await session.sendCustomMessage(
				{
					customType: "role-inbox-alarm",
					display: true,
					content: `An unanswered role message needs attention: ${item.key}; attempts: ${item.lifecycle.attempts}. It remains open.`,
				},
				{ triggerTurn: false },
			);
	}
	async reply(
		sender: RoleMessageSender,
		input: RoleMessageSendInput,
		toolCallId: string,
	): Promise<RoleMessageGuardSendResult | undefined> {
		if (this.mode === "temporary_native_baseline") return undefined;
		const pending = (this.replies.get(sender.file) ?? Promise.resolve())
			.catch(() => {})
			.then(() => this.replyInTurn(sender, input, toolCallId));
		this.replies.set(sender.file, pending);
		try {
			return await pending;
		} finally {
			if (this.replies.get(sender.file) === pending) this.replies.delete(sender.file);
		}
	}
	private async replyInTurn(
		sender: RoleMessageSender,
		input: RoleMessageSendInput,
		toolCallId: string,
	): Promise<RoleMessageGuardSendResult | undefined> {
		const role = this.role(sender.file);
		if (!role || role !== sender.role || input.kind !== "reply" || typeof input.replyTo !== "string") return undefined;
		if (this.ports.guard.state.status !== "ready")
			return {
				ok: false,
				error:
					"Inbox reply held: E_RPI_UNKNOWN (approval guard unavailable; requests retained; guard recovery required)",
			};
		if (!this.ready) return { ok: false, error: "Inbox reply held: E_RPI_UNKNOWN (recovery not ready)" };
		await this.landings.get(sender.file);
		const original = this.ports.messages.byId(input.replyTo);
		if (!original || original.peer || original.to.role !== role) return undefined;
		if (input.to !== original.from.role) return { ok: false, error: "Inbox reply held: E_RPI_TARGET" };
		await this.refresh();
		let claim = this.active.get(sender.file);
		if (claim && claim.key !== `rm:${original.id}`) return { ok: false, error: "Inbox reply held: E_RPI_BUSY" };
		if (!claim) {
			const got = await this.runtime.claim(`rm:${original.id}`, { kind: "home", role, session: sender.file });
			if (!("leaseId" in got))
				return { ok: false, error: `Inbox reply held: ${"code" in got ? got.code : "E_RPI_BUSY"}` };
			claim = got;
			this.active.set(sender.file, claim);
		}
		const result = await this.runtime.reply(claim, sender, input, toolCallId);
		const record = result.resultRef ? this.ports.messages.byId(result.resultRef) : undefined;
		return record
			? { ok: true, record, paused: this.ports.messages.paused, targetChat: "the chat that asked" }
			: { ok: false, error: `Inbox reply held: ${result.code ?? "E_RPI_UNKNOWN"}` };
	}
}
export function initializeInboxHome(
	dataDir: string,
	messages: InboxRuntimePorts["messages"],
	guard: InboxRuntimePorts["guard"],
	homes: () => readonly Home[],
): InboxHomeHost {
	const host = new InboxHomeHost(
		{
			ledgerFile: join(dataDir, "role-inbox-ledger.jsonl"),
			roleMessagesFile: join(dataDir, "role-messages.json"),
			messages,
			guard,
			now: Date.now,
		},
		homes,
		INSTALLED_HOME_INBOX_MODE,
	);
	configureInboxHome(host);
	return host;
}

export function installHomeInboxBoundary(session: AgentSession): void {
	const file = () => session.sessionFile ?? undefined;
	installRoleMailBoundary(session, {
		legacy: () => !service?.role(file()),
		select: (rows) => (service && file() ? service.select(file()!, rows) : Promise.resolve(rows.map((r) => r.id))),
		landed: (id, message) => (service && file() ? service.landed(file()!, id, session, message) : Promise.resolve()),
		ended: (outcome) => (service && file() ? service.ended(file()!, outcome, session) : Promise.resolve()),
	});
}
export function homeInboxApprovalsUnavailable(): boolean {
	return service?.mode === "temporary_native_baseline";
}
/** Ops #1180: resolves once the HOME inbox start attempt ended, or after its bound; never rejects. */
export function homeInboxStarted(): Promise<void> {
	return service ? service.whenStarted() : Promise.resolve();
}
export function homeInboxReply(
	sender: RoleMessageSender,
	input: RoleMessageSendInput,
	toolCallId: string,
): Promise<RoleMessageGuardSendResult | undefined> {
	return service ? service.reply(sender, input, toolCallId) : Promise.resolve(undefined);
}
