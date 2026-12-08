// ---------------------------------------------------------------------------
// queue-lane-watchdog.ts — the queue lanes' stall watchdog (Architecture #516)
// ---------------------------------------------------------------------------
// Contract: ~/architecture-dept/conventions/queue-resilience.md. On 2026-11-10 one role's stuck task chat
// held the queue's single global lane and no task chat opened for any of the 15 roles for 30 minutes, with
// no alarm. queue-chat-lane.ts gives every role its own open/close/home lanes (Q-ISO-1, Q-LANE-1); this
// module holds what watches them:
// - the deadlines (Q-WATCHDOG-1) and the error a timed-out lane operation rejects with (Q-WATCHDOG-2);
// - the log line built from one stall record (Q-WATCHDOG-2); lane stalls do not send Telegram notifications;
// - heap/RSS sampling, as read-only telemetry that never gates or pauses a lane (Q-HEAP-1/2);
// - whether a chat is still working, so nothing here ever closes or disposes a working chat (Q-WATCHDOG-3);
// - QueueLaneWatchdog: one host's no-progress timers and the race that frees a stalled operation's lane.
// What it frees (the lane lock, the ceiling slot, the pseudo client's generation) is queue-chat-lane.ts's: the
// caller hands it in as `free`. Nothing here closes, releases or disposes a chat.
// ---------------------------------------------------------------------------

import { hasActiveSubagentRun, hasPendingWaitSubscription } from "./wait-subscription-scan.js";

/** Q-WATCHDOG-1: Phase A (opening a task chat, or one close/home operation) without progress. */
export const QUEUE_LANE_DEADLINE_MS = 60_000;
/** Q-WATCHDOG-1: Phase B, a task chat's first turn (`opened.started`) without progress. */
export const QUEUE_START_TURN_DEADLINE_MS = 120_000;
/** Q-WATCHDOG-1: a role waiting for a slot under the open ceiling (Q-ISO-3). */
export const QUEUE_CEILING_WAIT_DEADLINE_MS = 120_000;
/**
 * Q-WATCHDOG-1 / Ops #807: how long closing a finished task chat waits for it to go idle before leaving it
 * open. Must stay above Ops #771's 10-minute settle window so post-`queue_done` replies finish undisturbed.
 */
export const QUEUE_CLOSE_DEADLINE_MS = 15 * 60_000;
/** Q-ISO-3: open lanes running at once across roles; more wait in FIFO order, never dropped. */
export const MAX_CONCURRENT_ROLE_OPENS = 4;
/** Q-ISO-1: the role key of a lane operation no department could be found for. */
export const UNASSIGNED_QUEUE_ROLE = "__unassigned__";
/** Q-WATCHDOG-2: the code of a lane operation the watchdog gave up on. */
export const QUEUE_LANE_STALL_TIMEOUT = "QUEUE_LANE_STALL_TIMEOUT";
/** Q-WATCHDOG-2: the prefix of the watchdog's log line. */
export const QUEUE_WATCHDOG_LOG_PREFIX = "[queue-watchdog] lane stall freed:";

/** Q-LANE-1: the three lanes each role has. */
export type QueueLaneKind = "open" | "close" | "home";
export const QUEUE_LANE_KINDS: readonly QueueLaneKind[] = ["open", "close", "home"];

/** Q-WATCHDOG-1: the open lane's phases; Phase A ends with "starting_prompt", Phase B is "awaiting_turn_start". */
export type QueueOpenPhase =
	| "queued_ceiling"
	| "attaching_client"
	| "creating_runtime"
	| "binding_session"
	| "preparing_launch"
	| "starting_prompt"
	| "awaiting_turn_start";
export type QueueClosePhase = "waiting_settle" | "releasing_chat";
export type QueueHomePhase = "switching_home_session" | "running_home_action";
export type QueueLanePhase = QueueOpenPhase | QueueClosePhase | QueueHomePhase;

/** The tunable limits (tests shorten them); anything missing or not a positive number takes its default. */
export interface QueueLaneTuning {
	laneDeadlineMs?: number;
	startTurnDeadlineMs?: number;
	ceilingWaitDeadlineMs?: number;
	maxConcurrentOpens?: number;
}

export type ResolvedQueueLaneTuning = Required<QueueLaneTuning>;

const positive = (v: unknown, fallback: number) =>
	typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;

/** The limits to use: the given ones where they are positive numbers, the contract's defaults otherwise. */
export function resolveQueueLaneTuning(t: QueueLaneTuning | undefined): ResolvedQueueLaneTuning {
	return {
		laneDeadlineMs: positive(t?.laneDeadlineMs, QUEUE_LANE_DEADLINE_MS),
		startTurnDeadlineMs: positive(t?.startTurnDeadlineMs, QUEUE_START_TURN_DEADLINE_MS),
		ceilingWaitDeadlineMs: positive(t?.ceilingWaitDeadlineMs, QUEUE_CEILING_WAIT_DEADLINE_MS),
		maxConcurrentOpens: Math.floor(positive(t?.maxConcurrentOpens, MAX_CONCURRENT_ROLE_OPENS)) || 1,
	};
}

/** Q-WATCHDOG-2: one lane operation the watchdog gave up on. */
export interface QueueLaneStall {
	role: string;
	lane: QueueLaneKind;
	phase: QueueLanePhase;
	elapsedMs: number;
	deadlineMs: number;
	taskId: number | null;
	sessionFile: string | null;
	conversationId: string | null;
	heapUsedMB: number;
	rssMB: number;
}

/** Q-WATCHDOG-2: what a lane operation rejects with when the watchdog frees its lane. */
export class QueueLaneWatchdogError extends Error {
	readonly code = QUEUE_LANE_STALL_TIMEOUT;
	readonly stall: QueueLaneStall;
	constructor(stall: QueueLaneStall) {
		super(
			`queue lane stall: ${stall.role}'s ${stall.lane} lane made no progress in ${stall.phase} for ${stall.elapsedMs}ms (limit ${stall.deadlineMs}ms)`,
		);
		this.name = "QueueLaneWatchdogError";
		this.stall = stall;
	}
}

export function isQueueLaneWatchdogError(err: unknown): err is QueueLaneWatchdogError {
	return err instanceof QueueLaneWatchdogError || (err as { code?: unknown } | null)?.code === QUEUE_LANE_STALL_TIMEOUT;
}

/** The part of process.memoryUsage() the telemetry reads. */
export interface QueueMemoryUsage {
	heapUsed: number;
	rss: number;
}

const MB = 1024 * 1024;

/** Q-HEAP-2: heap and RSS in whole MB, read only (never a reason to pause or refuse anything, Q-HEAP-1). */
export function sampleQueueHeap(mem: QueueMemoryUsage = process.memoryUsage()): { heapUsedMB: number; rssMB: number } {
	return { heapUsedMB: Math.round(mem.heapUsed / MB), rssMB: Math.round(mem.rss / MB) };
}

/** Q-WATCHDOG-2: the console.warn line for a freed lane (keys in the contract's order). */
export function queueLaneStallLogLine(stall: QueueLaneStall): string {
	const record = {
		role: stall.role,
		lane: stall.lane,
		phase: stall.phase,
		elapsedMs: stall.elapsedMs,
		deadlineMs: stall.deadlineMs,
		taskId: stall.taskId,
		sessionFile: stall.sessionFile,
		conversationId: stall.conversationId,
		heapUsedMB: stall.heapUsedMB,
		rssMB: stall.rssMB,
		action: "lane_freed",
	};
	return `${QUEUE_WATCHDOG_LOG_PREFIX} ${JSON.stringify(record)}`;
}

/** Q-WATCHDOG-3: what says a chat is still at work (missing fields count as not). */
export interface QueueChatActivity {
	isStreaming?: boolean;
	isCompacting?: boolean;
	sendsInFlight?: number;
	blockingTerminals?: number;
	hasActiveSubagentRun?: boolean;
	hasPendingWaitSubscription?: boolean;
}

/** Q-WATCHDOG-3: whether a chat must not be closed, released or disposed now. */
export function queueChatIsWorking(a: QueueChatActivity | null | undefined): boolean {
	if (!a) return false;
	return (
		a.isStreaming === true ||
		a.isCompacting === true ||
		(a.sendsInFlight ?? 0) > 0 ||
		(a.blockingTerminals ?? 0) > 0 ||
		a.hasActiveSubagentRun === true ||
		a.hasPendingWaitSubscription === true
	);
}

/** Q-WATCHDOG-3: what an open chat is doing, from its session, its sends on their way and its blocking terminals. */
export function queueChatActivityOf(
	session: { isStreaming: boolean; isCompacting: boolean; sessionFile: string | undefined },
	sendsInFlight: number | undefined,
	blockingTerminals: number,
): QueueChatActivity {
	const sessionId = session.sessionFile;
	return {
		isStreaming: session.isStreaming,
		isCompacting: session.isCompacting,
		sendsInFlight: sendsInFlight ?? 0,
		blockingTerminals,
		// pi-subagents' runs and wait subscriptions on disk (read as displaceActive reads them).
		hasActiveSubagentRun: !!sessionId && hasActiveSubagentRun({ sessionId }),
		hasPendingWaitSubscription: !!sessionId && hasPendingWaitSubscription({ sessionId }),
	};
}

/** Q-WATCHDOG-2 Phase B: a task chat whose first turn runs, or whose first message is on its way. */
export function queueTurnUnderWay(a: QueueChatActivity | null | undefined): boolean {
	return a?.isStreaming === true || (a?.sendsInFlight ?? 0) > 0;
}

/** What the watchdog reads from its host (AgentService; tests give their own). */
export interface QueueWatchdogHost {
	/** Q-WATCHDOG-1 / Q-ISO-3 limits (tests shorten them). */
	queueLaneTuning?: QueueLaneTuning;
	/** Q-HEAP-2: read-only telemetry (default process.memoryUsage). */
	queueMemoryUsage?(): QueueMemoryUsage;
}

/** Where one lane operation is: what a stall record says about it besides the times. */
export interface QueueLaneWatchStart {
	role: string;
	lane: QueueLaneKind;
	phase: QueueLanePhase;
	deadlineMs: number;
	taskId?: number | null;
	sessionFile?: string | null;
	conversationId?: string | null;
}

/** Q-WATCHDOG-1: one lane operation's no-progress deadline. */
export interface QueueLaneWatch {
	/** Progress: the operation entered `phase`; the deadline starts again. */
	progress(phase: QueueLanePhase): void;
	/** The operation ended: no expiry any more. */
	stop(): void;
	/** Settles with the stall record once the deadline passed without progress; never once stopped. */
	readonly expired: Promise<QueueLaneStall>;
}

/** One host's lane timers. Heap and RSS are only read for the stall record (Q-HEAP-1/2). */
export class QueueLaneWatchdog {
	constructor(private readonly host: QueueWatchdogHost) {}

	get tuning(): ResolvedQueueLaneTuning {
		return resolveQueueLaneTuning(this.host.queueLaneTuning);
	}

	/** Start the deadline of one lane operation in its first phase. */
	watch(start: QueueLaneWatchStart): QueueLaneWatch {
		let phase = start.phase;
		let since = Date.now();
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let fire!: (stall: QueueLaneStall) => void;
		const expired = new Promise<QueueLaneStall>((resolve) => {
			fire = resolve;
		});
		const arm = (delayMs = start.deadlineMs) => {
			if (timer) clearTimeout(timer);
			timer = setTimeout(() => {
				if (stopped) return;
				const elapsedMs = Date.now() - since;
				// Timer delivery alone is not proof the deadline clock has reached its limit.
				if (elapsedMs < start.deadlineMs) {
					arm(start.deadlineMs - elapsedMs);
					return;
				}
				stopped = true;
				fire({
					role: start.role,
					lane: start.lane,
					phase,
					elapsedMs,
					deadlineMs: start.deadlineMs,
					taskId: start.taskId ?? null,
					sessionFile: start.sessionFile ?? null,
					conversationId: start.conversationId ?? null,
					...sampleQueueHeap(this.host.queueMemoryUsage?.()),
				});
			}, delayMs);
			timer.unref?.();
		};
		arm();
		return {
			progress(next) {
				if (stopped) return;
				phase = next;
				since = Date.now();
				arm();
			},
			stop() {
				stopped = true;
				if (timer) clearTimeout(timer);
			},
			expired,
		};
	}

	/**
	 * Q-WATCHDOG-2: `work` under `watch`. On expiry: `free` (only the lane lock, the ceiling slot and the pseudo
	 * client's generation; never a chat, Q-WATCHDOG-3), log the stall, then settle with `fallback`'s answer
	 * when it has one (Phase B: the first turn is under way), else reject with QueueLaneWatchdogError.
	 */
	async guard<T>(
		watch: QueueLaneWatch,
		work: Promise<T>,
		free: () => void,
		fallback?: (stall: QueueLaneStall) => T | undefined,
	): Promise<T> {
		const stalled = watch.expired.then((stall): T => {
			free();
			this.report(stall);
			const answer = fallback?.(stall);
			if (answer !== undefined) return answer;
			throw new QueueLaneWatchdogError(stall);
		});
		try {
			return await Promise.race([work, stalled]);
		} finally {
			watch.stop();
		}
	}

	/** Q-WATCHDOG-2: record the stall without an outbound notification. */
	report(stall: QueueLaneStall): void {
		console.warn(queueLaneStallLogLine(stall));
	}
}
