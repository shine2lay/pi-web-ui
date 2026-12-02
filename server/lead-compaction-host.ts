import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { performance } from "node:perf_hooks";
import { LeadAdmission, type FileAdmission } from "./lead-compaction-admission.js";
import type { Fence, LeadNativeHost, Prepared, Status, Ticket, VerifiedCommit } from "./lead-compaction-contract.js";
import { appliedEntry, nativeDetails, syncNativeFile, validateDraft } from "./lead-compaction-native.js";
import { fenceSession } from "./lead-compaction-session.js";
import { formatHoldStages, HoldStageTimer } from "./lead-compaction-stages.js";
import {
	createRecoveryPortTracker,
	ownErrorCode,
	resolveRecoveryDiagnostic,
	type RecoveryBranch,
	type RecoveryDiagnostic,
	type RecoveryPortTracker,
	type RecoveryStage,
} from "./lead-recovery-diagnostic.js";

/** §4n: one slice holds the file at most this long before the next pause point (Architecture ruling). */
export const SLICE_HOLD_MS = 2_000;
export interface LeadSparseHostPorts {
	validate(verified: VerifiedCommit): void;
	/** `pause` is asked by the kernel at pause-safe cursors; true = the file was released and is held again. */
	apply(
		session: AgentSession,
		verified: VerifiedCommit,
		pause?: (final: boolean) => Promise<boolean>,
		/** Ops #1179: times the kernel's port calls per held slice (log only). */
		stages?: HoldStageTimer,
		/** Closed diagnostic port tracker for this single apply invocation. */
		ports?: RecoveryPortTracker,
	): Promise<{ nativeEntryId: string; afterEstimate?: number }>;
	findApplied(session: AgentSession, verified: VerifiedCommit): string | undefined;
	/** §4n released pass: fill or extend the session's running prefix cache while the file is NOT held; returns ms. */
	warm(session: AgentSession, verified?: VerifiedCommit): Promise<number>;
	/** Rows the session's cache digested under holds and in released passes so far. */
	cacheRows(session: AgentSession): { held: number; released: number };
}
export interface LeadHostPorts {
	sparse?: LeadSparseHostPorts;
	/** Canonical registry reader, not data from a caller or model. */
	resolveHome(sessionId: string): { source: string; role: string; bindingEpoch: number } | undefined;
	busy(session: AgentSession): boolean;
	invalidate(session: AgentSession): void;
	acknowledge(prepared: Prepared, result: { nativeEntryId: string; fence: Fence; recovered: boolean }): Promise<void>;
	/** Local native worker only. No archive/network in this exclusive interval. */
	coldApply(verified: VerifiedCommit): Promise<{ nativeEntryId: string; afterEstimate?: number }>;
	/** Canonical off-thread v3/truncation check before public native reopen, without writes. */
	verifySource(source: string, sessionId: string): Promise<void>;
	/** Must rebuild/rebind the SAME home and preserve host-owned UI/work/unread state. */
	reconstruct(source: string, previous: AgentSession): Promise<AgentSession>;
}
function sameFence(a: Fence, b: Fence): boolean {
	return (
		a.sessionId === b.sessionId &&
		a.source === b.source &&
		a.generation === b.generation &&
		a.mutationRevision === b.mutationRevision &&
		a.bindingEpoch === b.bindingEpoch &&
		a.leafId === b.leafId &&
		a.cached === b.cached
	);
}
/** H owns this object; give issueTicket only to the trusted E bridge, not an RPC route. */
export class LeadCompactionHost implements LeadNativeHost {
	readonly admission: LeadAdmission;
	private readonly failures = new Map<string, RecoveryDiagnostic>();
	latestRecoveryFailure(sessionId: string): RecoveryDiagnostic | undefined {
		return this.failures.get(sessionId);
	}
	private recordFailure(
		sessionId: string,
		stage: RecoveryStage,
		error: unknown,
		branch?: RecoveryBranch,
		portTracker?: RecoveryPortTracker,
	): RecoveryDiagnostic {
		const diagnostic = resolveRecoveryDiagnostic(stage, error, new Date().toISOString(), {
			branch,
			port: portTracker?.portFor(error),
		});
		this.failures.set(sessionId, diagnostic);
		return diagnostic;
	}
	private readonly tickets = new WeakMap<Ticket, VerifiedCommit>();
	private readonly owed = new Map<string, { verified: VerifiedCommit; nativeEntryId?: string }>();
	private readonly spans = new Map<string, number>();
	private readonly slices = new Map<string, number[]>();
	private readonly stageTimers = new Map<string, HoldStageTimer>();
	/** Time of released cache passes since the last application on the file, in ms (logged with the slice holds). */
	private readonly warmed = new Map<string, number>();
	/** Longest hold of one slice when nothing waits; a waiting send/open/append ends it at the next pause point. */
	sliceHoldMs = SLICE_HOLD_MS;
	constructor(
		private readonly ports: LeadHostPorts,
		admission = new LeadAdmission(),
	) {
		this.admission = admission;
	}
	markSparsePending(sessionId: string, pending: { applicationId: string; applicationHash: string }): void {
		const fence = this.captureFence(sessionId),
			file = this.admission.file(fence.source);
		if (
			file.pendingSparse &&
			(file.pendingSparse.applicationId !== pending.applicationId ||
				file.pendingSparse.applicationHash !== pending.applicationHash)
		)
			throw new Error("conflicting-native-recovery");
		file.pendingSparse = { ...pending };
		file.recovery = true;
	}
	clearSparsePending(sessionId: string, planId: string, planHash: string): void {
		const file = this.admission.file(this.captureFence(sessionId).source);
		if (!file.recovery && !file.pendingSparse) return;
		if (
			file.locked ||
			file.session ||
			file.pendingSparse?.applicationId !== planId ||
			file.pendingSparse.applicationHash !== planHash
		)
			throw new Error("native-recovery-not-confirmed");
		file.pendingSparse = undefined;
		file.recovery = false;
		this.admission.release(file);
	}
	attach(session: AgentSession): void {
		fenceSession(session, this.admission);
	}
	/** §4n entry and finish inside the bound: the released pass, run before a check prepares (so the fence it captures
	 * is not staled by the pass) and at every pause. Never while the file is held; a failure only leaves the cache void,
	 * which the held check reports as prefix-cache-void with nothing written. */
	async warm(sessionId: string, verified?: VerifiedCommit): Promise<void> {
		try {
			const file = this.admission.file(this.captureFence(sessionId).source);
			if (!this.ports.sparse || !file.session || file.locked) return;
			const ms = await this.ports.sparse.warm(file.session, verified);
			this.warmed.set(file.source, (this.warmed.get(file.source) ?? 0) + ms);
		} catch {
			/* void cache: the held check ends its hold with no write */
		}
	}
	captureFence(sessionId: string): Fence {
		const home = this.ports.resolveHome(sessionId);
		if (!home) throw new Error("not-canonical-home");
		const file = this.admission.file(home.source);
		if (file.bindingEpoch !== home.bindingEpoch) {
			file.bindingEpoch = home.bindingEpoch;
			file.generation++;
		}
		const session = file.session;
		if (session && (session.sessionId !== sessionId || session.sessionManager.getSessionFile() !== home.source))
			throw new Error("native-binding-drift");
		return Object.freeze({
			sessionId,
			source: home.source,
			generation: file.generation,
			mutationRevision: file.revision,
			bindingEpoch: file.bindingEpoch,
			leafId: session?.sessionManager.getLeafId() ?? null,
			cached: !!session,
		});
	}
	private validate(verified: VerifiedCommit): void {
		if (verified.prepared.strategy === "sparse" || verified.draft.strategy === "sparse") {
			if (verified.prepared.strategy !== "sparse" || verified.draft.strategy !== "sparse" || !this.ports.sparse)
				throw new Error("sparse-strategy-mismatch");
			this.ports.sparse.validate(verified);
		} else validateDraft(verified.prepared, verified.draft);
	}
	issueTicket(verified: VerifiedCommit): Ticket {
		this.validate(verified);
		if (!sameFence(verified.fence, this.captureFence(verified.fence.sessionId))) throw new Error("stale-fence");
		if (
			verified.prepared.originalFence.sessionId !== verified.fence.sessionId ||
			verified.prepared.originalFence.source !== verified.fence.source
		)
			throw new Error("plan-source-drift");
		const ticket = Object.freeze({}) as Ticket;
		this.tickets.set(ticket, structuredClone(verified));
		return ticket;
	}
	private status(
		verified: VerifiedCommit,
		state: Status["state"],
		errorCode?: string,
		nativeEntryId?: string,
		afterEstimate?: number,
	): Status {
		return {
			sessionId: verified.fence.sessionId,
			state,
			planId: verified.prepared.planId,
			planHash: verified.prepared.planHash,
			errorCode,
			nativeEntryId,
			...(afterEstimate !== undefined ? { afterEstimate } : {}),
			at: new Date().toISOString(),
		};
	}
	async tryApply(ticket: Ticket): Promise<Status> {
		const verified = this.tickets.get(ticket);
		if (!verified) return { sessionId: "", state: "blocked", errorCode: "invalid-ticket" };
		this.tickets.delete(ticket);
		// §4n: the released prefix-cache pass runs before the hold (it writes nothing, so the fence stays the same).
		if (verified.prepared.strategy === "sparse") await this.warm(verified.fence.sessionId, verified);
		let file: FileAdmission;
		try {
			if (!sameFence(verified.fence, this.captureFence(verified.fence.sessionId)))
				return this.status(verified, "blocked", "stale-fence");
			file = this.admission.file(verified.fence.source);
		} catch {
			return this.status(verified, "blocked", "authority-drift");
		}
		const session = file.session;
		const sparseRecovery =
			verified.prepared.strategy === "sparse" &&
			file.recovery &&
			file.pendingSparse?.applicationId === verified.prepared.planId &&
			file.pendingSparse.applicationHash === verified.prepared.planHash;
		if (
			(session &&
				(!session.isIdle || session.isStreaming || session.pendingMessageCount || this.ports.busy(session))) ||
			!(sparseRecovery ? this.admission.acquireRecovery(file) : this.admission.acquire(file))
		)
			return this.status(verified, "waiting_busy", "admission-busy");
		let nativeEntryId: string | undefined;
		let afterEstimate: number | undefined;
		let stage: RecoveryStage = "host-apply";
		let portTracker: RecoveryPortTracker | undefined;
		try {
			// Final scalar CAS and native pair deliberately contain NO await.
			if (!sameFence(verified.fence, this.captureFence(verified.fence.sessionId)))
				return this.status(verified, "blocked", "stale-fence");
			if (session && verified.draft.strategy === "sparse") {
				const began = performance.now();
				this.owed.set(file.source, { verified });
				const holds: number[] = [];
				this.slices.set(file.source, holds);
				const stages = new HoldStageTimer();
				this.stageTimers.set(file.source, stages);
				const rowsBefore = this.ports.sparse!.cacheRows(session).held;
				this.admission.beginSlice(file, began);
				try {
					nativeEntryId = await this.admission.owned(file, async () => {
						portTracker = createRecoveryPortTracker();
						const result = await this.ports.sparse!.apply(
							session,
							verified,
							(final) => this.pauseSlice(file, session, holds, final, stages),
							stages,
							portTracker,
						);
						portTracker = undefined;
						stage = "host-finish";
						await stages.time("hostFinish", async () => {
							await syncNativeFile(file.source);
							session.refreshContext();
						});
						afterEstimate = result.afterEstimate;
						return result.nativeEntryId;
					});
					this.owed.set(file.source, { verified, nativeEntryId });
					this.ports.invalidate(session);
				} finally {
					if (file.slice) {
						const held = performance.now() - file.slice.since;
						holds.push(held);
						stages.endSlice(held);
					}
					this.admission.endSlices(file);
					this.spans.set(file.source, performance.now() - began);
					console.log(
						`[lead-compaction] sparse ${verified.prepared.planId} slices=${holds.length} ` +
							`maxHoldMs=${Math.round(Math.max(0, ...holds))} holdsMs=${holds.map(Math.round).join(",")} ` +
							`releasedPassMs=${Math.round(this.warmed.get(file.source) ?? 0)} ` +
							`heldRows=${this.ports.sparse!.cacheRows(session).held - rowsBefore}` +
							formatHoldStages(stages),
					);
					this.warmed.delete(file.source);
				}
			} else if (session) {
				const draft = verified.draft;
				if (draft.strategy === "sparse") throw new Error("prefix-draft-required");
				const began = performance.now();
				file.internal = true;
				this.owed.set(file.source, { verified });
				try {
					nativeEntryId =
						appliedEntry(session, verified.prepared) ??
						session.sessionManager.appendCompaction(
							draft.summary,
							draft.firstKeptEntryId,
							draft.tokensBefore,
							nativeDetails(verified.prepared, verified.draft),
						);
					this.owed.set(file.source, { verified, nativeEntryId });
					stage = "host-finish";
					session.refreshContext();
				} finally {
					file.internal = false;
					this.spans.set(file.source, performance.now() - began);
				}
				this.ports.invalidate(session);
				await syncNativeFile(file.source);
			} else {
				this.owed.set(file.source, { verified });
				const coldResult = await this.ports.coldApply(verified);
				nativeEntryId = coldResult.nativeEntryId;
				afterEstimate = coldResult.afterEstimate;
				this.owed.set(file.source, { verified, nativeEntryId });
				file.revision++;
			}
			// Sparse edits leave the last model usage describing the context before them, or nothing at all,
			// so only a prefix cut reads the session's own usage here.
			if (session && verified.draft.strategy !== "sparse") {
				try {
					const tokens = session.getContextUsage()?.tokens;
					if (typeof tokens === "number" && Number.isFinite(tokens)) afterEstimate = tokens;
				} catch {
					/* Missing measurement is not permission for a second native effect. */
				}
			}
			stage = "host-acknowledge";
			await this.ports.acknowledge(verified.prepared, {
				nativeEntryId,
				fence: this.captureFence(verified.fence.sessionId),
				recovered: false,
			});
			file.recovery = false;
			file.pendingSparse = undefined;
			this.owed.delete(file.source);
			this.failures.delete(verified.fence.sessionId);
			return this.status(verified, "applied", undefined, nativeEntryId, afterEstimate);
		} catch (error) {
			if (ownErrorCode(error) === "E_SPARSE_CACHE_VOID") {
				// §4n: the running cache was void when checked, before any write or journal record of this hold. Not a
				// conflict and never a recovery hold: release as before the hold; the next check runs a released pass first.
				file.recovery = sparseRecovery;
				this.owed.delete(file.source);
				return this.status(verified, "waiting_busy", "prefix-cache-void");
			}
			if (ownErrorCode(error) === "E_SPARSE_ABANDONED") {
				// §4n: one journal record was written; the chat is released as it is, never held or adopted.
				file.recovery = false;
				file.pendingSparse = undefined;
				this.owed.delete(file.source);
				if (session) this.ports.invalidate(session);
				return this.status(verified, "blocked", "sparse-abandoned");
			}
			// Even an uncertain worker outcome is recovery-required; never issue a blind retry cut.
			file.recovery = true;
			return {
				...this.status(verified, "blocked", "native-recovery-required", nativeEntryId),
				latestRecoveryFailure: this.recordFailure(verified.fence.sessionId, stage, error, undefined, portTracker),
			};
		} finally {
			this.admission.release(file);
		}
	}
	/** Ops #1234: whether an application on this file is owed (written or in flight, not yet acknowledged). */
	owes(source: string): boolean {
		return this.owed.has(source);
	}
	/** Retains the admission hold on any failure. No provider may enter through input until repaired. */
	async recover(sessionId: string): Promise<void> {
		let fence: Fence;
		try {
			fence = this.captureFence(sessionId);
		} catch (error) {
			this.recordFailure(sessionId, "recover-ready", error);
			throw error;
		}
		const file = this.admission.file(fence.source);
		const owed = this.owed.get(file.source);
		if (!file.recovery || file.locked || !owed) {
			const error = new Error("recovery-not-ready");
			this.recordFailure(sessionId, "recover-ready", error);
			throw error;
		}
		file.locked = true;
		const branch: RecoveryBranch = !file.session ? "cold" : "loaded";
		let stage: RecoveryStage = "recover-apply";
		let portTracker: RecoveryPortTracker | undefined;
		try {
			if (branch === "cold") {
				const result = await this.ports.coldApply(owed.verified).catch((error: unknown) => {
					if (ownErrorCode(error) !== "E_SPARSE_ABANDONED") throw error;
					return undefined;
				});
				stage = "recover-acknowledge";
				if (result) await this.ports.acknowledge(owed.verified.prepared, { ...result, fence, recovered: true });
				file.recovery = false;
				file.pendingSparse = undefined;
				file.generation++;
				file.revision++;
				this.owed.delete(file.source);
				this.failures.delete(sessionId);
				return;
			}
			stage = "recover-source";
			await this.ports.verifySource(file.source, sessionId);
			stage = "recover-reconstruct";
			const replacement = await this.admission.owned(file, () => this.ports.reconstruct(file.source, file.session!));
			let abandoned = false;
			stage = owed.verified.draft.strategy === "sparse" ? "recover-apply" : "recover-readback";
			const recoveredId =
				owed.verified.draft.strategy === "sparse"
					? await this.admission.owned(file, async () => {
							try {
								portTracker = createRecoveryPortTracker();
								const result = await this.ports.sparse!.apply(
									replacement,
									owed.verified,
									undefined,
									undefined,
									portTracker,
								);
								portTracker = undefined;
								stage = "recover-readback";
								await syncNativeFile(file.source);
								replacement.refreshContext();
								return result.nativeEntryId;
							} catch (error) {
								// §4n: abandoned (journal record written): bind the rebuilt home as it is, never hold it.
								if (ownErrorCode(error) !== "E_SPARSE_ABANDONED") throw error;
								abandoned = true;
								return undefined;
							}
						})
					: appliedEntry(replacement, owed.verified.prepared);
			stage = "recover-readback";
			if (
				replacement.sessionId !== sessionId ||
				(!abandoned && owed.nativeEntryId && recoveredId !== owed.nativeEntryId)
			)
				throw new Error("native-recovery-mismatch");
			await syncNativeFile(file.source);
			stage = "recover-acknowledge";
			if (recoveredId)
				await this.ports.acknowledge(owed.verified.prepared, { nativeEntryId: recoveredId, fence, recovered: true });
			this.admission.recovered(file, replacement);
			file.pendingSparse = undefined;
			this.admission.owned(file, () => this.attach(replacement));
			this.ports.invalidate(replacement);
			this.owed.delete(file.source);
			this.failures.delete(sessionId);
		} catch (error) {
			file.recovery = true;
			this.recordFailure(sessionId, stage, error, branch, portTracker);
			throw error;
		} finally {
			this.admission.release(file);
		}
	}
	/** §4n pause point. A slice ends after SLICE_HOLD_MS, or at once when a send/open/append waits, and always at the
	 * last pause point so the finish check runs in a slice of its own; the file comes back only when nothing waits or
	 * runs on it and the same session is idle. */
	private async pauseSlice(
		file: FileAdmission,
		session: AgentSession,
		holds: number[],
		final: boolean,
		stages: HoldStageTimer,
	): Promise<boolean> {
		const slice = file.slice;
		if (!slice) throw new Error("slice-not-owned");
		const held = performance.now() - slice.since;
		if (!final && held < this.sliceHoldMs && !this.admission.contended(file)) return false;
		holds.push(held);
		stages.endSlice(held);
		this.admission.pauseSlice(file);
		const busy = () =>
			!session.isIdle || session.isStreaming || session.pendingMessageCount || this.ports.busy(session);
		for (;;) {
			await new Promise((resolve) => setTimeout(resolve, 20));
			if (file.session !== session) throw new Error("sparse-owner-changed");
			if (busy()) continue;
			// The released pass extends the running cache by what arrived, so the next hold digests only later growth.
			if (!file.locked && this.ports.sparse) {
				const ms = await this.ports.sparse.warm(session).catch(() => 0);
				this.warmed.set(file.source, (this.warmed.get(file.source) ?? 0) + ms);
				if (file.session !== session) throw new Error("sparse-owner-changed");
				if (busy()) continue;
			}
			if (this.admission.resumeSlice(file, performance.now())) return true;
		}
	}
	nativePairMilliseconds(source: string): number | undefined {
		return this.spans.get(source);
	}
	/** §4n: hold of each slice of the last live sparse application on this file, in ms. */
	sliceHoldMilliseconds(source: string): readonly number[] | undefined {
		return this.slices.get(source);
	}
	/** Ops #1179: where the held time of the last live sparse application on this file went. */
	holdStages(source: string): HoldStageTimer | undefined {
		return this.stageTimers.get(source);
	}
}
