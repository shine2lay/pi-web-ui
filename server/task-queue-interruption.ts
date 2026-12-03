import { DEFAULT_EVERY_MS, type State, type Task } from "./task-queue-fields.js";

/** Route continuation records without growing the general task reducer. */
export function applyContinuationOp(s: State, task: Task, op: Record<string, unknown>): boolean {
	if (op.op === "continued") {
		if (task.status === "working" && task.pendingContinuation === op.event) task.pendingContinuation = undefined;
		return true;
	}
	if (op.op !== "interrupt") return false;
	applyInterruption(s, task, op);
	return true;
}

/** Cold-reader mirror of pi-queue/queue-interruption.ts; parity checked by task-queue-interruption.test.ts. */
export function applyInterruption(s: State, task: Task, op: Record<string, unknown>): void {
	if (
		typeof op.event !== "string" ||
		!op.event.trim() ||
		typeof op.ts !== "number" ||
		!Number.isFinite(op.ts) ||
		op.ts <= 0
	)
		return;
	if (
		op.notBefore !== undefined &&
		(typeof op.notBefore !== "number" || !Number.isFinite(op.notBefore) || op.notBefore < op.ts)
	)
		return;
	if (
		task.lastInterruption === op.event ||
		task.hold ||
		s.hold ||
		s.pausedReason === "user" ||
		s.pausedReason === "stopped"
	)
		return;
	if (task.status !== "working" && !(task.status === "stuck" && task.card === "stopped")) return;
	task.pendingContinuation = undefined;
	task.status = "waiting";
	task.lastInterruption = op.event;
	task.question = undefined;
	task.choices = undefined;
	task.card = undefined;
	task.inShort = undefined;
	task.detail = undefined;
	task.askOps = undefined;
	task.askLead = undefined;
	task.ask = undefined;
	task.mainAnswered = undefined;
	task.back = undefined;
	task.wait = {
		what: "Interrupted run",
		check: "",
		everyMs: DEFAULT_EVERY_MS,
		until: op.notBefore ?? op.ts,
		since: op.ts,
		overAt: op.ts,
		interruption: op.event,
	};
	task.startedAt ??= op.ts;
}
