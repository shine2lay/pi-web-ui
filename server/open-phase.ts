// Diagnostic scope only: no admission, timeout, cancellation, retry or recovery authority.
import { AsyncLocalStorage } from "node:async_hooks";

export type OpenPhase =
	| "open"
	| "recovery-preflight"
	| "recovery-existing"
	| "startup"
	| "cold-inspect"
	| "host-recover"
	| "recover-pending"
	| "session-factory";
interface Frame {
	phase: OpenPhase;
	since: number;
	parent?: Frame;
	done?: boolean;
}
interface Trace {
	active: boolean;
	current?: Frame;
	now: () => number;
}
const context = new AsyncLocalStorage<Trace>();
let next = 0;

/** A trace survives give-way until the actual operation settles, just like the existing open job. */
export function createOpenPhaseTrace(now: () => number) {
	const operation = `open-${process.pid}-${++next}`;
	const trace: Trace = { active: true, now, current: { phase: "open", since: now() } };
	return {
		run<T>(run: () => Promise<T>): Promise<T> {
			return context.run(trace, run);
		},
		settle() {
			trace.active = false;
			trace.current = undefined;
		},
		suffix(): string {
			const f = trace.current;
			return `operation=${operation} phase=${f?.phase ?? "settled"} phaseElapsedMs=${f ? Math.max(0, Math.round(now() - f.since)) : 0}`;
		},
	};
}

/** Wrap only an existing await. Outside a named open it is a direct call, with no trace or logging. */
export async function withOpenPhase<T>(phase: OpenPhase, run: () => Promise<T>): Promise<T> {
	const trace = context.getStore();
	if (!trace?.active) return run();
	const frame: Frame = { phase, since: trace.now(), parent: trace.current };
	trace.current = frame;
	try {
		return await run();
	} finally {
		frame.done = true;
		while (trace.current?.done) trace.current = trace.current.parent;
	}
}
