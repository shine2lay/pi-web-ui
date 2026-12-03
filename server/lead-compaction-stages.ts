// Ops #1179: where a sparse application's held time goes. Each port call the kernel makes while the chat file is
// held is timed (wall time, not CPU) under one constant stage label; whatever the labels do not cover (the kernel's
// own work and event-loop waits between calls) is reported as `other`, so every slice reconciles exactly to its hold.
// One log fragment per application: the entry slice, the finish slice and the slices between them merged.
import { performance } from "node:perf_hooks";

export const HOLD_STAGES = ["prefix", "inspect", "authorize", "append", "sync", "progress", "hostFinish"] as const;
export type HoldStage = (typeof HOLD_STAGES)[number];
/** The kernel port each label times; the pause port is never timed (its released wait is not held). */
const PORT_STAGE: Readonly<Record<string, HoldStage>> = {
	verifyPrefix: "prefix",
	branch: "inspect",
	projection: "inspect",
	leafId: "inspect",
	get: "inspect",
	prefixDigests: "inspect",
	started: "inspect",
	sessionId: "inspect",
	authorize: "authorize",
	append: "append",
	sync: "sync",
	progress: "progress",
	abandon: "progress",
};
interface Tally {
	count: number;
	sumMs: number;
	maxMs: number;
}
export interface SliceStages {
	holdMs: number;
	slices: number;
	stages: Partial<Record<HoldStage, Tally>>;
}
export class HoldStageTimer {
	private readonly done: SliceStages[] = [];
	private current: SliceStages["stages"] = {};
	private readonly entryPorts: Record<string, Tally> = {};
	private journal: Record<string, unknown> = {};
	get isEntry(): boolean {
		return this.done.length === 0;
	}
	/** Fixed scalar allowlist: never serialize a reader record, path, or error message. */
	entryJournal(facts: Record<string, unknown>): void {
		if (!this.isEntry) return;
		for (const name of ["readMs", "decodeMs", "admitMs", "freezeMs", "otherMs", "totalMs"]) {
			const value = facts[name];
			if (typeof value === "number" && Number.isFinite(value) && value >= 0) this.journal[name] = value;
		}
		if (["cold", "rebuild", "tail", "hit", "missing"].includes(String(facts.cache))) this.journal.cache = facts.cache;
	}
	entryDetail(): string {
		const ports = Object.entries(this.entryPorts).map(
			([name, t]) => `${name}:${t.count}/${Math.round(t.sumMs)}/${Math.round(t.maxMs)}`,
		);
		return (
			(ports.length ? ` entryPorts=${ports.join(",")}` : "") +
			Object.entries(this.journal)
				.map(
					([name, value]) =>
						` journal${name[0].toUpperCase() + name.slice(1)}=${typeof value === "number" ? Math.round(value) : value}`,
				)
				.join("")
		);
	}
	record(stage: HoldStage, ms: number): void {
		const t = (this.current[stage] ??= { count: 0, sumMs: 0, maxMs: 0 });
		t.count++;
		t.sumMs += ms;
		t.maxMs = Math.max(t.maxMs, ms);
	}
	/** Closes the slice that held for `holdMs`; the next record starts the next slice. */
	endSlice(holdMs: number): void {
		this.done.push({ holdMs, slices: 1, stages: this.current });
		this.current = {};
	}
	/** Times one call; a promise is timed until it settles. */
	time<T>(stage: HoldStage, call: () => T): T {
		const began = performance.now();
		const result = call();
		if (result instanceof Promise)
			return result.finally(() => this.record(stage, performance.now() - began)) as unknown as T;
		this.record(stage, performance.now() - began);
		return result;
	}
	/** The kernel port with every labelled function timed; other members pass through unchanged. */
	wrap<P extends Record<string, unknown>>(port: P): P {
		const out: Record<string, unknown> = { ...port };
		for (const [name, stage] of Object.entries(PORT_STAGE)) {
			const fn = port[name];
			if (typeof fn === "function")
				out[name] = (...args: unknown[]) =>
					this.time(stage, () => {
						if (!this.isEntry || !["started", "projection", "get"].includes(name))
							return (fn as (...a: unknown[]) => unknown)(...args);
						const began = performance.now();
						try {
							return (fn as (...a: unknown[]) => unknown)(...args);
						} finally {
							const ms = performance.now() - began;
							const tally = (this.entryPorts[name] ??= { count: 0, sumMs: 0, maxMs: 0 });
							tally.count++;
							tally.sumMs += ms;
							tally.maxMs = Math.max(tally.maxMs, ms);
						}
					});
		}
		return out as P;
	}
	/** Entry slice, finish slice, and the slices between merged (absent when there are none). */
	phases(): { entry?: SliceStages; mid?: SliceStages; finish?: SliceStages } {
		const [first, ...rest] = this.done;
		const last = rest.length ? rest[rest.length - 1] : undefined;
		const between = rest.slice(0, -1);
		return { entry: first, ...(between.length ? { mid: merge(between) } : {}), ...(last ? { finish: last } : {}) };
	}
}
function merge(slices: readonly SliceStages[]): SliceStages {
	const out: SliceStages = { holdMs: 0, slices: 0, stages: {} };
	for (const s of slices) {
		out.holdMs += s.holdMs;
		out.slices += s.slices;
		for (const stage of HOLD_STAGES) {
			const t = s.stages[stage];
			if (!t) continue;
			const o = (out.stages[stage] ??= { count: 0, sumMs: 0, maxMs: 0 });
			o.count += t.count;
			o.sumMs += t.sumMs;
			o.maxMs = Math.max(o.maxMs, t.maxMs);
		}
	}
	return out;
}
/** Held time the labels do not cover: the kernel's own work and waits between port calls. */
export const otherMs = (s: SliceStages) =>
	s.holdMs - HOLD_STAGES.reduce((sum, stage) => sum + (s.stages[stage]?.sumMs ?? 0), 0);
/** ` stages.entry=hold:5055,prefix:1/368/368,...,other:1234` (count/sum/max ms per label, constant order). */
export function formatHoldStages(timer: HoldStageTimer): string {
	const r = Math.round;
	return (
		timer.entryDetail() +
		Object.entries(timer.phases())
			.map(([phase, s]) => {
				const parts = [`hold:${r(s.holdMs)}`, ...(phase === "mid" ? [`slices:${s.slices}`] : [])];
				for (const stage of HOLD_STAGES) {
					const t = s.stages[stage];
					if (t) parts.push(`${stage}:${t.count}/${r(t.sumMs)}/${r(t.maxMs)}`);
				}
				parts.push(`other:${r(otherMs(s))}`);
				return ` stages.${phase}=${parts.join(",")}`;
			})
			.join("")
	);
}
