import { afterEach, expect, it, vi } from "vitest";
import { makeOpenChain } from "../../server/open-chain.js";
import { createOpenPhaseTrace, withOpenPhase, type OpenPhase } from "../../server/open-phase.js";
import { readFileSync } from "node:fs";

afterEach(() => vi.useRealTimers());
const timing = { boundMs: 1000, slowAfterMs: 10, slowEveryMs: 10 };
function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
it("an existing open warning identifies the operation and its unclassified opening phase", async () => {
	vi.useFakeTimers();
	const lines: string[] = [],
		g = gate();
	const chain = makeOpenChain({ timing: () => timing, log: (s) => lines.push(s) });
	const pending = chain({ label: "fixture", owner: "fixture", disk: null }, () => g.promise);
	await vi.advanceTimersByTimeAsync(11);
	g.resolve();
	await pending;
	expect(lines[0]).toMatch(/operation=open-\d+-\d+ phase=open phaseElapsedMs=10/);
});

const phases: OpenPhase[] = [
	"recovery-preflight",
	"recovery-existing",
	"startup",
	"cold-inspect",
	"host-recover",
	"recover-pending",
	"session-factory",
];
it.each(phases)("existing warning reports the actual awaited %s phase and stops after settlement", async (stage) => {
	vi.useFakeTimers();
	const lines: string[] = [],
		g = gate();
	const chain = makeOpenChain({ timing: () => timing, log: (s) => lines.push(s) });
	const pending = chain({ label: "fixture", owner: "fixture", disk: null }, () =>
		withOpenPhase(stage, () => g.promise),
	);
	await vi.advanceTimersByTimeAsync(11);
	expect(lines[0]).toContain(`phase=${stage} phaseElapsedMs=10`);
	expect(lines[0]).toMatch(/operation=open-\d+-\d+/);
	g.resolve();
	await pending;
	const count = lines.length;
	await vi.advanceTimersByTimeAsync(100);
	expect(lines).toHaveLength(count);
});
it("nested phases restore the parent; failure is unchanged; settlement clears retained async context", async () => {
	let now = 0;
	const trace = createOpenPhaseTrace(() => now);
	const failure = new Error("synthetic failure");
	await trace.run(() =>
		withOpenPhase("recovery-preflight", async () => {
			now = 5;
			await expect(
				withOpenPhase("cold-inspect", async () => {
					now = 9;
					throw failure;
				}),
			).rejects.toBe(failure);
			expect(trace.suffix()).toContain("phase=recovery-preflight phaseElapsedMs=9");
			trace.settle();
			await withOpenPhase("session-factory", async () => {
				expect(trace.suffix()).toContain("phase=settled");
			});
		}),
	);
	expect(trace.suffix()).toContain("phase=settled phaseElapsedMs=0");
	await expect(
		withOpenPhase("startup", async () => {
			throw failure;
		}),
	).rejects.toBe(failure);
});
it("give-way retains the phase until actual settlement; another operation has a different correlation", async () => {
	vi.useFakeTimers();
	const lines: string[] = [],
		g = gate();
	const chain = makeOpenChain({ timing: () => ({ ...timing, boundMs: 30 }), log: (s) => lines.push(s) });
	const first = chain({ label: "first", owner: "a", disk: null }, () => withOpenPhase("cold-inspect", () => g.promise));
	const observed = first.catch((e: Error) => e);
	await vi.advanceTimersByTimeAsync(31);
	expect(await observed).toMatchObject({ code: "open_gave_way" });
	expect(chain.held()).toHaveLength(1);
	expect(lines.find((l) => l.includes("gave way after"))).toContain("phase=cold-inspect");
	const g2 = gate();
	const second = chain({ label: "second", owner: "b", disk: null }, () =>
		withOpenPhase("session-factory", () => g2.promise),
	);
	await vi.advanceTimersByTimeAsync(11);
	const ids = lines.filter((l) => l.includes("still running")).map((l) => l.match(/operation=(open-\d+-\d+)/)![1]);
	expect(new Set(ids).size).toBe(2);
	g2.resolve();
	await second;
	g.resolve();
	await vi.advanceTimersByTimeAsync(1);
	expect(chain.held()).toHaveLength(0);
});
it("phase labels wrap the existing production awaits, not a parallel recovery path", () => {
	const integration = readFileSync(
		new URL("../../server/lead-compaction-integration.ts", import.meta.url),
		"utf8",
	).replace(/\s+/g, " ");
	const runtime = readFileSync(new URL("../../server/lead-compaction-runtime.ts", import.meta.url), "utf8").replace(
		/\s+/g,
		" ",
	);
	for (const [phase, target] of [
		["startup", "startLeadCompaction("],
		["cold-inspect", "inspect!("],
		["host-recover", "host!.recover("],
		["recover-pending", "checks!.recoverPending("],
		["recovery-existing", "existing"],
	]) {
		expect(integration).toContain(`withOpenPhase("${phase}", () => ${target}`);
	}
	expect(runtime).toContain('withOpenPhase("session-factory", create)');
	expect(runtime.match(/withOpenPhase\("recovery-preflight"/g)).toHaveLength(3);
});
