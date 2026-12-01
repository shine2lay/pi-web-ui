import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { Fence, Prepared, VerifiedCommit } from "./lead-compaction-contract.js";
import type { LeadSparseHostPorts } from "./lead-compaction-host.js";
import { performance } from "node:perf_hooks";
import { syncNativeFile } from "./lead-compaction-native.js";
import { createRecoveryPortTracker } from "./lead-recovery-diagnostic.js";

/** §4n entry and finish inside the bound: OpenViking's running prefix digest cache, one per live session object. */
export interface SparsePrefixCacheLike {
	fill(key: SparsePrefixKey, branchOf: () => readonly unknown[], extra?: Iterable<number>): Promise<void>;
	digests(
		key: SparsePrefixKey,
		branch: readonly unknown[],
		lengths: readonly number[],
	): Map<number, string> | undefined;
	readonly rowsHeld: number;
	readonly rowsReleased: number;
}
export interface SparsePrefixKey {
	readonly session: object;
	readonly manager: object;
	readonly generation: number;
}
/** Loaded only from the pinned canonical OpenViking add-on by server integration. */
export interface SparseLibrary {
	SparsePrefixCache: new () => SparsePrefixCacheLike;
	validateSparseApplication(value: unknown): void;
	sparsePrepared(value: unknown): Prepared;
	sparseEqual(a: unknown, b: unknown): boolean;
	applySparseNative(value: unknown, port: Record<string, unknown>): Promise<{ nativeEntryId: string }>;
	findSparseApplied(value: unknown, branch: readonly unknown[]): string | undefined;
	appendSparseNativeProgress(
		planPath: string,
		expected: { planId: string; planHash: string; sessionId: string; source: string },
		progress:
			{ phase: "native"; cursor: number; nativeId: string } | { phase: "abandoned"; cursor: number; reason: string },
	): void;
	sparseNativeStarted(planPath: string, planId: string, timing?: Record<string, unknown>): boolean;
	prepareLeadHandoffRecords(planPath: string): Promise<void>;
}
export function createSparseHostPorts(options: {
	library: SparseLibrary;
	captureFence(sessionId: string): Fence;
	resolveHome(sessionId: string): { source: string; role: string; bindingEpoch: number } | undefined;
	verifyPrefix(source: string, sessionId: string, bytes: number, hash: string): Promise<void>;
	/** Released pass before the hold: renew the chat's durable-rows proof, so the held prefix checks parse only the
	 * rows appended after it (Ops #1179). A failure leaves no proof: the held check then parses every row. */
	primePrefix?(source: string, sessionId: string): Promise<void>;
	/** The handoff journal; H writes its own native progress there (§4n R5), never through E's worker queue. */
	planPath: string;
}): LeadSparseHostPorts {
	const { library } = options;
	// Bound to the live session object: a new object (reopen, restart, recovery rebuild) starts with no cache.
	const caches = new WeakMap<AgentSession, SparsePrefixCacheLike>();
	const cacheOf = (session: AgentSession) => {
		let cache = caches.get(session);
		if (!cache) caches.set(session, (cache = new library.SparsePrefixCache()));
		return cache;
	};
	// Revision is deliberately not part of the key: ordinary appends change it and would starve a busy home.
	const keyOf = (session: AgentSession): SparsePrefixKey => ({
		session,
		manager: session.sessionManager,
		generation: options.captureFence(session.sessionId).generation,
	});
	function application(verified: VerifiedCommit) {
		if (verified.prepared.strategy !== "sparse" || verified.draft.strategy !== "sparse")
			throw new Error("sparse-strategy-mismatch");
		library.validateSparseApplication(verified.draft.application);
		if (!library.sparseEqual(library.sparsePrepared(verified.draft.application), verified.prepared))
			throw new Error("sparse-plan-mismatch");
		return verified.draft.application as {
			sessionId: string;
			binding: { principal: string; source: string };
			afterEstimate: number;
			nativePrefixIds: readonly string[];
		};
	}
	return {
		validate(verified) {
			application(verified);
		},
		async warm(session, verified) {
			const started = performance.now();
			// Released-only warmup: same canonical reader/cache, cooperatively prepared before the held reads.
			// Ordinary reads still validate current bytes and every appended tail; this is not cached truth.
			await library.prepareLeadHandoffRecords(options.planPath);
			// The plan's frozen native prefix length is one of the digests the entry check reads (§4n inspect).
			const extra = verified ? [application(verified).nativePrefixIds.length] : [];
			await cacheOf(session).fill(keyOf(session), () => session.sessionManager.getBranch(), extra);
			if (verified) await options.primePrefix?.(verified.fence.source, session.sessionId).catch(() => {});
			return performance.now() - started;
		},
		cacheRows(session) {
			const cache = caches.get(session);
			return { held: cache?.rowsHeld ?? 0, released: cache?.rowsReleased ?? 0 };
		},
		findApplied(session, verified) {
			application(verified);
			return library.findSparseApplied(
				verified.draft.strategy === "sparse" ? verified.draft.application : undefined,
				session.sessionManager.getBranch(),
			);
		},
		async apply(session: AgentSession, verified, pause, stages, portTracker) {
			const app = application(verified),
				manager = session.sessionManager;
			const expected = () => {
				const fence = options.captureFence(session.sessionId);
				return {
					planId: verified.prepared.planId,
					planHash: verified.prepared.planHash,
					sessionId: fence.sessionId,
					source: fence.source,
				};
			};
			const authorize = async () => {
				const home = options.resolveHome(verified.fence.sessionId);
				if (
					!home ||
					home.source !== verified.fence.source ||
					home.role !== app.binding.principal ||
					home.bindingEpoch !== verified.fence.bindingEpoch ||
					session.sessionId !== app.sessionId ||
					manager.getSessionFile() !== app.binding.source
				)
					throw new Error("sparse-authority-drift");
			};
			await authorize();
			const tracker = portTracker ?? createRecoveryPortTracker();
			const timed = <P extends Record<string, unknown>>(port: P) => (stages ? stages.wrap(port) : port);
			const applied = await library.applySparseNative(
				app,
				timed(
					tracker.wrap({
						sessionId: () => session.sessionId,
						branch: () => manager.getBranch(),
						projection: () => manager.buildSessionProjection().entries,
						leafId: () => manager.getLeafId(),
						get: (id: string) => manager.getEntry(id),
						append: (draft: {
							type: string;
							targetId?: string;
							replacement?: unknown;
							customType?: string;
							content?: string;
							display?: boolean;
							details?: unknown;
							data?: Record<string, unknown>;
						}) => {
							if (draft.type === "context_edit" && typeof draft.targetId === "string" && draft.replacement === null)
								return manager.appendContextEdit(draft.targetId, null);
							if (draft.type === "custom" && typeof draft.customType === "string")
								return manager.appendCustomEntry(draft.customType, draft.data);
							if (
								draft.type === "custom_message" &&
								typeof draft.customType === "string" &&
								typeof draft.content === "string" &&
								typeof draft.display === "boolean"
							)
								return manager.appendCustomMessageEntry(draft.customType, draft.content, draft.display, draft.details);
							throw new Error("unsupported-sparse-native-operation");
						},
						sync: () => syncNativeFile(verified.fence.source),
						verifyPrefix: (bytes: number, hash: string) =>
							options.verifyPrefix(verified.fence.source, session.sessionId, bytes, hash),
						authorize,
						progress: async (cursor: number, nativeId: string) =>
							library.appendSparseNativeProgress(options.planPath, expected(), { phase: "native", cursor, nativeId }),
						started: () => {
							const facts = stages?.isEntry ? {} : undefined;
							try {
								return library.sparseNativeStarted(options.planPath, verified.prepared.planId, facts);
							} finally {
								if (facts) stages?.entryJournal(facts);
							}
						},
						pause: (final: boolean) => pause?.(final) ?? Promise.resolve(false),
						// Live slices read the running cache; recovery (no pause port) keeps the full pass under its hold.
						...(pause
							? {
									prefixDigests: (branch: readonly unknown[], lengths: readonly number[]) =>
										cacheOf(session).digests(keyOf(session), branch, lengths),
								}
							: {}),
						abandon: async (cursor: number, reason: string) =>
							library.appendSparseNativeProgress(options.planPath, expected(), { phase: "abandoned", cursor, reason }),
					}),
				),
			);
			// The validated, hash-bound plan's own estimate: the same figure E reports while archiving.
			return { nativeEntryId: applied.nativeEntryId, afterEstimate: app.afterEstimate };
		},
	};
}
