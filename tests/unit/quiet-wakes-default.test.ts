import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClientStateStore } from "../../server/client-state.js";
import { quietSwitchesOf } from "../../web/src/quiet-turns.js";

/** Shine 2026-11-28, on the "[Scheduled task …]" wake-ups filling lead chats: "then make it look less
 *  conspicious in pi-web-ui". The three quiet-turn switches (scheduled wake-ups, finished-task wake-ups,
 *  stall-check pokes) fold their turn into one closed row; they are now on unless turned off in Settings,
 *  which stores `false`. The live settings never stored the keys. */
const KEYS = ["quietScheduledWakes", "quietQueueWakes", "quietStallPokes"] as const;

describe("quiet wake-up switches are on unless turned off", () => {
	let dir: string;
	let file: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "pi-quiet-wakes-default-"));
		file = join(dir, "client-state.json");
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));
	const stored = (): Record<string, unknown> =>
		(JSON.parse(readFileSync(file, "utf8")) as { __settings__: { settings: Record<string, unknown> } }).__settings__
			.settings;

	it("are on when nothing has been stored, and the browser folds what the server sends", () => {
		const settings = new ClientStateStore(file).getSettings("");
		for (const key of KEYS) expect(settings[key]).toBe(true);
		expect(quietSwitchesOf(settings)).toEqual({ queueWakes: true, stallPokes: true, scheduledWakes: true });
	});

	it("are on for stored settings that never had the keys (the live file)", () => {
		writeFileSync(file, JSON.stringify({ __settings__: { projects: [], settings: { promptMode: "append" } } }));
		const settings = new ClientStateStore(file).getSettings("");
		for (const key of KEYS) expect(settings[key]).toBe(true);
	});

	it("stay off once turned off, through other saves and a restart", () => {
		const store = new ClientStateStore(file);
		store.saveSettings("c1", { quietScheduledWakes: false });
		store.saveSettings("c1", { thinkingWrap: true });
		expect(stored().quietScheduledWakes).toBe(false);
		const again = new ClientStateStore(file).getSettings("");
		expect(again.quietScheduledWakes).toBe(false);
		expect(again.quietQueueWakes).toBe(true);
	});

	it("a partial save that does not name a switch keeps it on", () => {
		const store = new ClientStateStore(file);
		store.saveSettings("c1", { thinkingWrap: true });
		for (const key of KEYS) expect(stored()[key]).toBe(true);
	});
});
