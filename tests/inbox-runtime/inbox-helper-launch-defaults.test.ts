import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { loadHelperLaunchDefaults } from "../../server/inbox-helper-launch-defaults.js";
import { inboxRepoFile } from "./inbox-repo-roots.js";

const fixtures = await import(inboxRepoFile("pi-queue", "tests/model-fixtures.ts").href);
const queueRoot = dirname(fileURLToPath(inboxRepoFile("pi-queue", "helper-launch.ts")));
const roots: string[] = [];
const limitsKey = Symbol.for("pi-multi-pass.limits");
const globals = globalThis as Record<symbol, unknown>;
const previous = globals[limitsKey];
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
	if (previous === undefined) delete globals[limitsKey];
	else globals[limitsKey] = previous;
});
function isolated() {
	const root = fixtures.agentFolder(fixtures.calm());
	roots.push(root);
	vi.stubEnv("PI_CODING_AGENT_DIR", root);
	delete globals[limitsKey];
	return root;
}
it("actual canonical defaults are reread for every preparation and consumed only once", async () => {
	const cwd = isolated();
	let reads = 0;
	let model = "anthropic/claude-opus-5-5";
	const resolver = await loadHelperLaunchDefaults(queueRoot, {
		read: async () => {
			reads++;
			return { cwd, profile: { model }, same: {} };
		},
		now: () => fixtures.NOW,
		wake: () => {},
	});
	expect(await resolver.prepare("coo")).toBe(true);
	expect(resolver.take("coo").launch.model).toBe(model);
	expect(() => resolver.take("coo")).toThrow("not prepared");
	model = "openai-codex/gpt-6.1-sol";
	expect(await resolver.prepare("coo")).toBe(true);
	expect(resolver.take("coo").launch.model).toBe(model);
	expect(reads).toBe(2);
});
it("canonical refusal cannot fall back to a cached or guessed launch", async () => {
	const cwd = isolated();
	const resolver = await loadHelperLaunchDefaults(queueRoot, {
		read: async () => ({ cwd, same: { model: "invalid-model" } }),
		now: () => fixtures.NOW,
		wake: () => {},
	});
	expect(await resolver.prepare("coo")).toBe(false);
	expect(resolver.lastDecision("coo")).toHaveProperty("refused");
	expect(() => resolver.take("coo")).toThrow("not prepared");
});
it("actual fresh-reading pending and wait remain unprepared until a fresh canonical launch", async () => {
	const cwd = isolated();
	let now = fixtures.NOW;
	const limited = fixtures.calm();
	for (const account of limited.allowances)
		account.weekly = { usedPercent: 100, limited: true, resetAt: now + fixtures.DAY };
	let fresh = fixtures.limitsFile(limited);
	globals[limitsKey] = { api: { fresh: async () => ({ readings: fresh }) } };
	let signal!: () => void;
	let awakened = new Promise<void>((resolve) => {
		signal = resolve;
	});
	const resolver = await loadHelperLaunchDefaults(queueRoot, {
		read: async () => ({ cwd, same: {} }),
		now: () => now,
		wake: () => signal(),
	});
	expect(await resolver.prepare("ops")).toBe(false);
	expect(resolver.lastDecision("ops")).toEqual({ pending: true });
	expect(() => resolver.take("ops")).toThrow("not prepared");
	await awakened;
	expect(await resolver.prepare("ops")).toBe(false);
	expect(resolver.lastDecision("ops")).toHaveProperty("wait.until", now + fixtures.DAY);
	fresh = fixtures.limitsFile(fixtures.calm());
	now += 60_001;
	awakened = new Promise<void>((resolve) => {
		signal = resolve;
	});
	expect(await resolver.prepare("ops")).toBe(false);
	await awakened;
	expect(await resolver.prepare("ops")).toBe(true);
	expect(typeof resolver.take("ops").launch.model).toBe("string");
});
