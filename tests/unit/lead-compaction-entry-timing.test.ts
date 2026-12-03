import { test, expect } from "vitest";
import { HoldStageTimer, formatHoldStages } from "../../server/lead-compaction-stages.js";

test("entry attribution names started/projection/get, carries scalar journal facts, and excludes later slices", () => {
	const stages = new HoldStageTimer();
	const port = stages.wrap({ started: () => false, projection: () => [], get: () => undefined });
	port.started();
	port.projection();
	port.get();
	stages.entryJournal({
		cache: "cold",
		readMs: 2,
		decodeMs: 3,
		admitMs: 4,
		freezeMs: 5,
		otherMs: 1,
		totalMs: 15,
		secret: "never log records",
	});
	stages.endSlice(20);
	const entry = formatHoldStages(stages);
	expect(entry).toMatch(/entryPorts=started:1\//);
	expect(entry).toContain("projection:1/");
	expect(entry).toContain("get:1/");
	expect(entry).toContain("journalCache=cold");
	expect(entry).toContain("journalReadMs=2");
	expect(entry).toContain("journalAdmitMs=4");
	expect(entry).not.toContain("secret");
	expect(entry).not.toContain("never log");
	port.started();
	port.projection();
	port.get();
	stages.entryJournal({ cache: "hit", totalMs: 0 });
	stages.endSlice(5);
	expect(formatHoldStages(stages).split(" stages.entry=")[0]).toBe(entry.split(" stages.entry=")[0]);
});
