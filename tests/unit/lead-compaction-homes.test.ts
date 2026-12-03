// The real canonical-home resolver over a real identities folder (QA256 F4): every acceptance fixture
// stubs resolveHome, so a fault planted in lead-compaction-homes.ts flipped no case before this file.
// identityRegistry caches for 3 s; each write below is followed by identityRegistry(true), which reloads
// and restarts that window, so the resolver's own unforced read is deterministic without any sleep.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { identityRegistry } from "../../server/identities.js";
import { enumerateCanonicalHomes, resolveCanonicalLeadHome } from "../../server/lead-compaction-homes.js";

const saved = process.env.PI_IDENTITY_DIR;
let root: string;
let identities: string;
/** A native session file path; the resolver reads the id after the underscore and never opens the file. */
const chat = (folder: string, sessionId: string) => join(root, folder, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
/** Replace the whole identities folder, then force the registry to read it. */
function roles(defs: Record<string, { homeChat?: string }>): void {
	rmSync(identities, { recursive: true, force: true });
	for (const [id, def] of Object.entries(defs)) {
		mkdirSync(join(identities, id), { recursive: true });
		writeFileSync(join(identities, id, "identity.json"), JSON.stringify({ id, ...def }));
	}
	mkdirSync(identities, { recursive: true });
	expect(
		identityRegistry(true)
			.identities.map((role) => role.id)
			.sort(),
	).toEqual(Object.keys(defs).sort());
}

beforeAll(() => {
	root = mkdtempSync(join(tmpdir(), "lead-homes-"));
	identities = join(root, "identities");
	process.env.PI_IDENTITY_DIR = identities;
});
afterAll(() => {
	if (saved === undefined) delete process.env.PI_IDENTITY_DIR;
	else process.env.PI_IDENTITY_DIR = saved;
	identityRegistry(true);
	rmSync(root, { recursive: true, force: true });
});

describe("canonical lead homes from the identity registry", () => {
	it("resolves one home with its role, source and a stable binding epoch", () => {
		roles({ ops: { homeChat: chat("sessions", "home-one") } });
		expect(enumerateCanonicalHomes()).toEqual([{ role: "ops", sessionId: "home-one" }]);
		const first = resolveCanonicalLeadHome("home-one");
		expect(first).toEqual({ role: "ops", source: chat("sessions", "home-one"), bindingEpoch: 1 });
		expect(resolveCanonicalLeadHome("home-one")).toEqual(first);
		expect(resolveCanonicalLeadHome("not-a-home")).toBeUndefined();
	});

	it("bumps the binding epoch when the role's homeChat changes", () => {
		roles({ ops: { homeChat: chat("sessions", "home-two") } });
		expect(resolveCanonicalLeadHome("home-two")?.bindingEpoch).toBe(1);
		// Same session id at another path: still the home, under a new binding.
		roles({ ops: { homeChat: chat("moved", "home-two") } });
		expect(resolveCanonicalLeadHome("home-two")).toEqual({
			role: "ops",
			source: chat("moved", "home-two"),
			bindingEpoch: 2,
		});
		expect(resolveCanonicalLeadHome("home-two")?.bindingEpoch).toBe(2);
		// Another role takes the same file: a new binding again.
		roles({ qa: { homeChat: chat("moved", "home-two") } });
		expect(resolveCanonicalLeadHome("home-two")).toEqual({
			role: "qa",
			source: chat("moved", "home-two"),
			bindingEpoch: 3,
		});
		// The role moves to another chat: the old id is no home, the new id starts its own binding.
		roles({ qa: { homeChat: chat("moved", "home-two-next") } });
		expect(resolveCanonicalLeadHome("home-two")).toBeUndefined();
		expect(enumerateCanonicalHomes()).toEqual([{ role: "qa", sessionId: "home-two-next" }]);
		expect(resolveCanonicalLeadHome("home-two-next")?.bindingEpoch).toBe(1);
		// Coming back is a change too: the epoch never returns to an earlier value.
		roles({ qa: { homeChat: chat("moved", "home-two") } });
		expect(resolveCanonicalLeadHome("home-two")?.bindingEpoch).toBe(5);
	});

	it("resolves nothing and enumerates nothing for a session id two roles claim", () => {
		roles({
			ops: { homeChat: chat("sessions", "claimed-twice") },
			qa: { homeChat: chat("elsewhere", "claimed-twice") },
			design: { homeChat: chat("sessions", "claimed-once") },
		});
		expect(resolveCanonicalLeadHome("claimed-twice")).toBeUndefined();
		expect(enumerateCanonicalHomes()).toEqual([{ role: "design", sessionId: "claimed-once" }]);
		expect(resolveCanonicalLeadHome("claimed-once")?.role).toBe("design");
		// Once one claim is gone the remaining role is the home again.
		roles({ ops: { homeChat: chat("sessions", "claimed-twice") } });
		expect(resolveCanonicalLeadHome("claimed-twice")).toMatchObject({
			role: "ops",
			source: chat("sessions", "claimed-twice"),
		});
	});

	it("ignores a relative, missing or id-less homeChat", () => {
		roles({
			ops: { homeChat: "sessions/2026-01-01T00-00-00-000Z_relative-home.jsonl" },
			qa: {},
			design: { homeChat: join(root, "sessions", "no-session-id.jsonl") },
			product: { homeChat: join(root, "sessions", "2026-01-01T00-00-00-000Z_not-a-journal.txt") },
		});
		expect(enumerateCanonicalHomes()).toEqual([]);
		expect(resolveCanonicalLeadHome("relative-home")).toBeUndefined();
		expect(resolveCanonicalLeadHome("no-session-id")).toBeUndefined();
		expect(resolveCanonicalLeadHome("not-a-journal")).toBeUndefined();
	});
});
