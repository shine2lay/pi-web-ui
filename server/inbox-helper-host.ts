/** Inert helper host implementation. No installation or live activation here.
 * Canonical runtime owns leases/effects; identity owns ceiling/schema decisions;
 * queue owns HOME acceptance. Bootstrap supplies actual dependency ports.
 */
import { randomUUID } from "node:crypto";
import type { InboxClaim, InboxClaimResult, InboxRuntime, InboxTaskIntent, InboxTaskResult } from "./inbox-runtime.js";
import { claimInboxHelper, inboxEffectId, inboxEffectKey, taskInboxHelper } from "./inbox-helper-coordinator.js";
import { InboxHelperTickets, type HelperTicketAcceptancePorts } from "./inbox-helper-tickets.js";
import type { loadHelperAuthority } from "./inbox-helper-authority.js";
import { startTaskChat } from "./task-chat-start.js";
import { inboxDigest } from "./inbox-home-reader.js";
import { samePath } from "./identities.js";
import { readInboxHelperBranch } from "./inbox-helper-branch.js";
import type { InboxClass, InboxNeed, InboxOutcome, InboxPriority } from "./shared/inbox-wire.js";
import type { TaskStartHooks } from "./task-chat-start.js";
import type { RoleMessageSender, RoleMessageSendInput } from "./role-messages.js";
import type { RoleMessageGuardSendResult } from "./role-message-guard-host.js";

export interface InboxHelperBinding {
	role: string;
	msgId: string;
	leaseId: string;
	epoch: number;
	homeChat: string;
}
/** Existing queue-host transport, never a second global registry. No install here. */
export const INBOX_HELPER_HOST_KEY = Symbol.for("pi-web-ui.queue-host");
export type InboxHelperBindingError = Error & { code: "E_RPI_STALE_LEASE" | "E_RPI_UNKNOWN" };
export interface InboxHelperRegistryHost {
	/** Undefined = no binding. Ended/superseded throws code E_RPI_STALE_LEASE;
	 * unreadable authority throws code E_RPI_UNKNOWN. Callers preserve the code.
	 */
	inboxHelperBinding(sessionId: string): InboxHelperBinding | undefined;
}
export interface InboxHelperSeal {
	tools: readonly string[];
	toolSetSha: string;
	ceilingPolicySha: string;
	rolesConfigSha: string;
}
export interface InboxHelperLaunch extends InboxHelperBinding {
	sessionId: string;
	sessionFile: string;
	class: InboxClass;
	priority: InboxPriority;
	seal: InboxHelperSeal;
}
export type InboxToolDecision = { allowed: true } | { allowed: false; code: string };
export interface InboxHelperHostPorts {
	runtime: InboxRuntime;
	/** Canonical worker-default resolution before allocation/claim; false leaves the item untouched. */
	prepare(role: string): Promise<boolean>;
	/** Canonical current owner config, not a launch-time cached capacity. */
	capacity(role: string): 3 | 4;
	/** Actual canonical HOME journal/admission and native command lane; missing refuses. */
	taskTransport?: HelperTicketAcceptancePorts | ((role: string) => HelperTicketAcceptancePorts | undefined);
	/** Current canonical role HOME, reread for every binding/acceptance fence. */
	home(role: string): string | undefined;
	allocate(role: string): { sessionId: string; sessionFile: string };
	/** Drop only the unlaunched SDK staging handle; never delete a session journal. */
	abandon(sessionId: string, sessionFile: string): void;
	/** Hashes/sealed names come from existing identity canonical primitives. */
	seal(role: string): Promise<InboxHelperSeal>;
	/** Production supplies the one pi-identity resolver, including schema/narrowing. */
	decideTool(sessionId: string, name: string, args: unknown): Promise<InboxToolDecision>;
	/** Canonical entry/raw/current ceiling bridge; absence refuses, never prepared-args fallback. */
	authority?: Awaited<ReturnType<typeof loadHelperAuthority>>;
	/** Current SDK branch, not cached launch entries; later identity forgery must be seen. */
	entries?(sessionId: string): Iterable<{ type: string; customType?: string; data?: unknown }>;
	/** Trusted host resolves exact current registered implementation, never tool arguments. */
	registeredDispatch?(sessionId: string, name: string): ((original: unknown) => Promise<unknown>) | undefined;
	/** Journal entries/seal precede this call; implementation uses startTaskChat. */
	launch(binding: InboxHelperLaunch, hooks: TaskStartHooks): Promise<void>;
	append(sessionFile: string, customType: string, data: unknown): void;
	working(sessionId: string): boolean;
	close(sessionId: string): Promise<boolean>;
	archive(sessionId: string): Promise<void>;
}
export interface InboxHelperAdmission {
	role: string;
	homeChat: string;
	homeWorking: boolean;
	k: 3 | 4;
}
interface HelperSession {
	launch: InboxHelperLaunch;
	claim: InboxClaim;
	ended: boolean;
	closed: boolean;
	archived: boolean;
	turnEnded: boolean;
	cleanup?: Promise<void>;
}
const error = (code: string) => Object.assign(new Error(code), { code });

/** Read the existing queue-host transport; never installs another global registry.
 * Undefined with a helper-marked entry means E_RPI_HELPER_ENTRY, never plain role.
 */
export function inboxHelperBinding(sessionId: string): InboxHelperBinding | undefined {
	const host = (globalThis as Record<symbol, unknown>)[INBOX_HELPER_HOST_KEY] as InboxHelperRegistryHost | undefined;
	return host?.inboxHelperBinding?.(sessionId);
}

export class InboxHelperHost {
	private readonly sessions = new Map<string, HelperSession>();
	private readonly admission = new Map<string, Promise<unknown>>();
	private readonly tickets: InboxHelperTickets;
	constructor(readonly ports: InboxHelperHostPorts) {
		this.tickets = new InboxHelperTickets((claim) => this.requireCurrent(claim));
	}
	/** Queue extension handoff; caller can neither supply the operation handle nor bearer. */
	async inboxQueueAdd(sessionId: string, params: Record<string, unknown>): Promise<InboxTaskResult> {
		this.inboxHelperBinding(sessionId);
		const record = this.sessions.get(sessionId);
		if (!record || !this.ports.taskTransport) return { status: "refused", code: "E_RPI_UNKNOWN" };
		const result = await taskInboxHelper(this.ports.runtime, record.claim, params, `inbox-task-${randomUUID()}`);
		if (result.status === "refused" && result.code === "E_RPI_NEEDS_HOME") {
			record.ended = true;
			this.tickets.revoke(record.claim);
			await this.cleanup(record);
		}
		return result;
	}
	/** Trusted runtime.queue.accept target, invoked while the canonical key coordinator is held. */
	acceptTask(intent: InboxTaskIntent, opRef?: string): Promise<InboxTaskResult> {
		const record = [...this.sessions.values()].find(
			(candidate) =>
				!candidate.ended &&
				candidate.launch.msgId === intent.requester.id &&
				candidate.launch.homeChat === intent.homeSession &&
				inboxEffectKey(candidate.claim.key, "task") === intent.opKey &&
				inboxEffectId(intent.opKey, candidate.claim) === intent.effectId,
		);
		if (!record || !opRef) return Promise.resolve({ status: "refused", code: "E_RPI_STALE_LEASE" });
		const transport =
			typeof this.ports.taskTransport === "function"
				? this.ports.taskTransport(record.launch.role)
				: this.ports.taskTransport;
		if (!transport) return Promise.resolve({ status: "refused", code: "E_RPI_UNKNOWN" });
		return this.tickets.accept(record.claim, intent, opRef, transport);
	}
	consumeHelperAdd(homeSession: string, bearer: string) {
		return this.tickets.consumeHelperAdd(homeSession, bearer);
	}
	inboxHelperIdentity(
		sessionId: string,
		entries: Iterable<{ type: string; customType?: string; data?: unknown }>,
	): InboxHelperBinding | undefined {
		const branch = [...entries];
		const parsed = this.ports.authority?.readEntry(branch) ?? readInboxHelperBranch(branch);
		if (parsed.result === "absent" && !this.sessions.has(sessionId)) return undefined;
		if (!this.sessions.has(sessionId) || parsed.result !== "valid") throw error("E_RPI_HELPER_ENTRY");
		const binding = this.inboxHelperBinding(sessionId)!;
		if (
			parsed?.result !== "valid" ||
			parsed.entry.id !== binding.role ||
			Object.entries(parsed.entry.inbox).some(([key, value]) => binding[key as keyof InboxHelperBinding] !== value)
		)
			throw error("E_RPI_HELPER_ENTRY");
		return binding;
	}
	async inboxHelperReply(
		sessionId: string,
		sender: RoleMessageSender,
		input: RoleMessageSendInput,
		callId: string,
	): Promise<RoleMessageGuardSendResult> {
		const record = this.sessions.get(sessionId);
		if (!record || !this.ports.entries) return { ok: false, error: "E_RPI_UNKNOWN" };
		try {
			this.inboxHelperIdentity(sessionId, this.ports.entries(sessionId));
			const result = await this.ports.runtime.reply(record.claim, sender, input, callId);
			if (result.code) return { ok: false, error: result.code };
			const reply = result.resultRef && this.ports.runtime.ports.messages.byId(result.resultRef);
			return reply
				? {
						ok: true,
						record: reply,
						paused: this.ports.runtime.ports.messages.paused,
						targetChat: "the chat that asked",
					}
				: { ok: false, error: "E_RPI_UNKNOWN" };
		} catch (failure) {
			return { ok: false, error: (failure as { code?: string })?.code ?? "E_RPI_UNKNOWN" };
		}
	}
	private requireCurrent(claim: InboxClaim): void {
		this.ports.runtime.requireCurrent(claim);
		const record = [...this.sessions.values()].find((row) => row.claim.session === claim.session);
		if (record) {
			const home = this.ports.home(record.launch.role);
			if (!home || !samePath(home, record.launch.homeChat)) throw error("E_RPI_STALE_LEASE");
		}
	}
	inboxHelperBinding(sessionId: string): InboxHelperBinding | undefined {
		const record = this.sessions.get(sessionId);
		if (!record) return undefined;
		if (record.ended) throw error("E_RPI_STALE_LEASE");
		this.requireCurrent(record.claim);
		const { role, msgId, leaseId, epoch, homeChat } = record.launch;
		return { role, msgId, leaseId, epoch, homeChat };
	}
	/** Rebuild only from an actual host-loaded session branch, never an inbox model/tool request. */
	restore(sessionId: string, sessionFile: string): void {
		const existing = this.sessions.get(sessionId);
		if (existing) {
			if (existing.launch.sessionFile !== sessionFile) throw error("E_RPI_HELPER_ENTRY");
			return;
		}
		if (!this.ports.entries || !this.ports.authority) throw error("E_RPI_UNKNOWN");
		const entries = [...this.ports.entries(sessionId)];
		const identity = this.ports.authority.readEntry(entries);
		if (identity.result !== "valid") throw error("E_RPI_HELPER_ENTRY");
		const seal = entries.find((row) => row.customType === "inbox-helper-seal")?.data;
		if (!this.ports.authority.validSeal(seal)) throw error("E_RPI_HELPER_ENTRY");
		const read = this.ports.runtime.read(identity.entry.id);
		if (read.status !== "ok") throw error("E_RPI_UNKNOWN");
		const item = read.items.find((row) => row.source.ref === identity.entry.inbox.msgId);
		if (!item) throw error("E_RPI_UNKNOWN");
		const claim = {
			key: item.key,
			session: sessionFile,
			leaseId: identity.entry.inbox.leaseId,
			epoch: identity.entry.inbox.epoch,
		};
		let ended = false;
		try {
			this.requireCurrent(claim);
		} catch (failure) {
			const code = (failure as { code?: string }).code;
			if (code !== "E_RPI_STALE_LEASE" && code !== "E_RPI_ALREADY_REPLIED") throw failure;
			ended = true;
		}
		this.sessions.set(sessionId, {
			launch: {
				sessionId,
				sessionFile,
				role: identity.entry.id,
				...identity.entry.inbox,
				class: item.class,
				priority: item.effectivePriority,
				seal,
			},
			claim,
			ended,
			closed: false,
			archived: false,
			turnEnded: false,
		});
	}
	async admit(admission: InboxHelperAdmission, onlyMsgId?: string): Promise<readonly InboxHelperLaunch[]> {
		if (![3, 4].includes(admission.k) || !admission.role || !admission.homeChat) throw error("E_RPI_SCHEMA");
		const previous = this.admission.get(admission.role) ?? Promise.resolve();
		const pending = previous.catch(() => undefined).then(() => this.admitRole(admission, onlyMsgId));
		this.admission.set(admission.role, pending);
		try {
			return await pending;
		} finally {
			if (this.admission.get(admission.role) === pending) this.admission.delete(admission.role);
		}
	}
	private async admitRole(admission: InboxHelperAdmission, onlyMsgId?: string): Promise<readonly InboxHelperLaunch[]> {
		const home = this.ports.home(admission.role);
		if (!home || !samePath(home, admission.homeChat)) throw error("E_RPI_TARGET");
		const read = this.ports.runtime.read(admission.role);
		if (read.status !== "ok") throw error("E_RPI_UNKNOWN");
		const candidates = read.items.filter(
			(item) => item.route === "helper_eligible" && item.lifecycle.state === "open" && !item.lifecycle.lease,
		);
		if (!admission.homeWorking && candidates.length < 2) return [];
		const launched: InboxHelperLaunch[] = [];
		const available = () => {
			const currentHome = this.ports.home(admission.role);
			if (!currentHome || !samePath(currentHome, admission.homeChat)) return false;
			const current = this.ports.capacity(admission.role);
			if (current !== 3 && current !== 4) throw error("E_RPI_SCHEMA");
			return this.live(admission.role) < Math.min(admission.k, current);
		};
		for (const item of onlyMsgId ? candidates.filter((item) => item.source.ref === onlyMsgId) : candidates) {
			if (!available()) break;
			if (!(await this.ports.prepare(admission.role))) break;
			const seal = await this.ports.seal(admission.role);
			if (!available()) break;
			const allocated = this.ports.allocate(admission.role);
			if (this.sessions.has(allocated.sessionId)) throw error("E_RPI_HELPER_ENTRY");
			let claim: InboxClaimResult;
			try {
				claim = await claimInboxHelper(
					this.ports.runtime,
					item.key,
					{
						kind: "helper",
						role: admission.role,
						session: allocated.sessionFile,
					},
					available,
				);
			} catch (failure) {
				this.ports.abandon(allocated.sessionId, allocated.sessionFile);
				throw failure;
			}
			if (!("leaseId" in claim)) {
				this.ports.abandon(allocated.sessionId, allocated.sessionFile);
				continue;
			}
			const launch: InboxHelperLaunch = {
				...allocated,
				role: admission.role,
				msgId: item.source.ref,
				leaseId: claim.leaseId,
				epoch: claim.epoch,
				homeChat: admission.homeChat,
				class: item.class,
				priority: item.effectivePriority,
				seal,
			};
			const record: HelperSession = {
				launch,
				claim,
				ended: false,
				closed: false,
				archived: false,
				turnEnded: false,
			};
			this.sessions.set(allocated.sessionId, record);
			try {
				this.requireCurrent(claim);
				const source = this.ports.runtime.ports.messages.byId(item.source.ref);
				if (!source) throw error("E_RPI_UNKNOWN");
				const { msgId, leaseId, epoch, homeChat } = launch;
				const rows = [
					["identity", { v: 1, id: admission.role, via: "inbox-helper", inbox: { msgId, leaseId, epoch, homeChat } }],
					["inbox-helper-seal", seal],
					[
						"inbox-helper-binding",
						{
							v: 1,
							role: admission.role,
							msgId,
							itemSha256: item.contentHash,
							class: item.class,
							priority: item.effectivePriority,
							route: item.route,
							leaseId,
							epoch,
							homeChat,
							sender: { role: source.from.role },
							scope: { tags: source.tags ?? [], ...(source.initiative ? { initiative: source.initiative } : {}) },
							k: admission.k,
							spawnedAt: this.ports.runtime.ports.now(),
						},
					],
				] as const;
				for (const [customType, data] of rows) {
					this.ports.append(allocated.sessionFile, customType, data);
				}
				await startTaskChat({
					send: (hooks) =>
						this.ports.launch(launch, {
							...hooks,
							givenUp: () => {
								try {
									this.requireCurrent(claim);
								} catch {
									return "E_RPI_STALE_LEASE";
								}
								return hooks.givenUp();
							},
							ended: (refusal) => {
								record.turnEnded = true;
								hooks.ended(refusal);
							},
						}),
					ranTurn: () => false, // Only the native acceptance callback qualifies helper transport.
				});
				launched.push(launch);
			} catch {
				await this.ports.runtime.coordinate(item.key, async (context) => {
					let current;
					try {
						current = context.current(claim);
					} catch (failure) {
						if (failure instanceof Error && ["E_RPI_STALE_LEASE", "E_RPI_ALREADY_REPLIED"].includes(failure.message))
							return;
						throw failure;
					}
					context.append({ op: "release", leaseId: claim.leaseId, epoch: claim.epoch, reason: "spawn_failed" });
					context.append({
						op: "attempt",
						leaseId: claim.leaseId,
						epoch: claim.epoch,
						n: current.lifecycle.attempts + 1,
						outcome: "crashed",
						cause: "spawn_failed",
					});
				});
				record.ended = true;
				await this.cleanup(record);
			} finally {
				this.ports.abandon(allocated.sessionId, allocated.sessionFile);
			}
		}
		return launched;
	}
	async call(
		sessionId: string,
		name: string,
		_args: unknown,
		dispatch: (original: unknown) => Promise<unknown>,
		toolCallId?: string,
	): Promise<InboxToolDecision> {
		const record = this.sessions.get(sessionId);
		if (!record || !toolCallId || !this.ports.authority || !this.ports.entries)
			return { allowed: false, code: "E_RPI_TOOL_DENIED" };
		const decision = await this.ports.authority.authorize(
			{ sessionId, toolCallId, toolName: name },
			this.ports.entries(sessionId),
		);
		if (!decision.allowed) {
			if (decision.unsupported) await this.release(sessionId, "capability");
			return decision;
		}
		if (this.ports.registeredDispatch?.(sessionId, name) !== dispatch)
			return { allowed: false, code: "E_RPI_TOOL_DENIED" };
		this.inboxHelperBinding(sessionId);
		await dispatch(decision.args);
		return { allowed: true };
	}
	async end(sessionId: string, outcome: InboxOutcome): Promise<void> {
		const record = this.sessions.get(sessionId);
		if (!record) throw error("E_RPI_UNKNOWN");
		if (!record.ended) {
			await this.ports.runtime.end(record.claim, outcome);
			record.ended = true;
			this.tickets.revoke(record.claim);
		}
		await this.cleanup(record);
	}
	inboxRelease(sessionId: string, need: InboxNeed, note?: string): Promise<void> {
		return this.release(sessionId, need, note);
	}
	async release(sessionId: string, need: InboxNeed, note?: string): Promise<void> {
		if (note !== undefined && (typeof note !== "string" || note.length > 500)) throw error("E_RPI_ARG_DENIED");
		const record = this.sessions.get(sessionId);
		if (!record) throw error("E_RPI_UNKNOWN");
		if (record.ended) return;
		await this.ports.runtime.coordinate(record.claim.key, async (context) => {
			context.current(record.claim);
			context.append({
				op: "release",
				leaseId: record.claim.leaseId,
				epoch: record.claim.epoch,
				reason: "needs_home",
				need,
				...(note === undefined ? {} : { noteSha256: inboxDigest(note) }),
			});
		});
		record.ended = true;
		this.tickets.revoke(record.claim);
		await this.cleanup(record);
	}
	private async cleanup(record: HelperSession): Promise<void> {
		if (record.cleanup) return record.cleanup;
		const pending = this.cleanupOnce(record);
		record.cleanup = pending;
		try {
			await pending;
		} finally {
			record.cleanup = undefined;
		}
	}
	private async cleanupOnce(record: HelperSession): Promise<void> {
		if (!record.ended || record.archived || this.ports.working(record.launch.sessionId)) return;
		if (!record.closed) record.closed = await this.ports.close(record.launch.sessionId);
		if (!record.closed) return;
		await this.ports.archive(record.launch.sessionId);
		record.archived = true;
	}
	async reconcile(): Promise<void> {
		for (const record of this.sessions.values()) {
			if (!record.ended) {
				try {
					this.requireCurrent(record.claim);
				} catch (failure) {
					const code = (failure as { code?: string }).code;
					if (code !== "E_RPI_STALE_LEASE" && code !== "E_RPI_ALREADY_REPLIED") throw failure;
					record.ended = true;
				}
				if (!record.ended && record.turnEnded) await this.end(record.launch.sessionId, "turn_ended_unanswered");
			}
			await this.cleanup(record);
		}
	}
	live(role: string): number {
		return [...this.sessions.values()].filter((record) => record.launch.role === role && !record.archived).length;
	}
}
