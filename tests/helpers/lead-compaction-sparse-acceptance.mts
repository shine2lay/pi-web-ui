// Architecture §4i drivers: the two prefix-era A5 cases under the §4g sparse strategy.
// Observations come from effects only: the session file, the native branch and projection, the append-only
// plan journal and the archive store's request log. Nothing here returns a prewritten expectation.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { acceptanceFixture, loadExecutor } from "./lead-compaction-acceptance-fixture.mts";

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const archiveWrites = (f: any) =>
 f.server.requests.filter((r: any) => r.method === "POST" && r.path.includes("content/")).length;

/** A5-floor: at least 220K of retained protected entries and no eligible run. A floor has no effects at all. */
export async function runFloorCase(): Promise<Record<string, unknown>> {
 const f = await acceptanceFixture(false, "floor");
 try {
  const source = f.f.fence().source;
  const before = readFileSync(source);
  f.usage(undefined);
  const status: any = await f.scheduler.requestCheck({ sessionId: f.f.fence().sessionId, trigger: "idle" });
  assert.equal(archiveWrites(f), 0, "a floor writes nothing to the archive");
  assert.equal(f.entries().filter((e: any) => e.type === "context_edit").length, 0, "a floor omits nothing");
  assert.equal(f.records().filter((r: any) => r.kind === "plan" || r.kind === "sparse-plan").length, 0, "no plan is left pending");
  assert.ok(Number.isFinite(status.protectedFloorEstimate) && status.protectedFloorEstimate >= 220000,
   "the floor is reported as a quantified scalar of at least the modelled 220K");
  return {
   state: status.state, protectedUnchanged: readFileSync(source).equals(before),
   spinRetries: f.records().filter((r: any) => r.kind === "attempt").length,
   cuts: f.entries().filter((e: any) => e.type === "compaction").length, modelCalls: f.modelCalls(),
  };
 } finally { await f.close(); }
}

/** A5-protected-first-v2: a protected first entry stays in place; later ordinary runs are archived, then omitted. */
export async function runProtectedFirstCase(): Promise<Record<string, unknown>> {
 const [{ protectedEntry }, { SPARSE_MARKER }] = await Promise.all([
  loadExecutor("src/v2/lead-handoff-source.ts"), loadExecutor("src/v2/lead-sparse-plan.ts"),
 ]);
 const f = await acceptanceFixture(false, "protected");
 try {
  const source = f.f.fence().source;
  const before = readFileSync(source);
  const read = () => {
   const manager = f.manager();
   const projection = manager.buildSessionProjection().entries.filter((e: any) => e.messages.length > 0);
   return { branch: manager.getBranch() as any[], projection };
  };
  const first = read();
  const visible = new Set(first.projection.map((e: any) => e.sourceEntry.id));
  // Protected source entries: visible ones the one canonical predicate retains, and every state entry.
  const visibleProtected = first.projection.filter((e: any) => protectedEntry(e));
  const protectedIds = new Set<string>([
   ...visibleProtected.map((e: any) => e.sourceEntry.id),
   ...first.branch.filter(e => !visible.has(e.id)).map(e => e.id),
  ]);
  assert.equal(first.projection[0].sourceEntry.id, visibleProtected[0]?.sourceEntry.id, "the first visible entry is protected");
  const rawBefore = first.branch.filter(e => protectedIds.has(e.id)).map(e => [e.id, digest(e)]);
  const projectedBefore = visibleProtected.map((e: any) => [e.sourceEntry.id, digest(e)]);

  // Observe the store and the file at the moment the host starts omitting.
  let atApply: { receipts: number; readbacks: number; archivedRows: number; edits: number } | undefined;
  const apply = f.ports.sparse.apply;
  f.ports.sparse.apply = async (...args: unknown[]) => {
   atApply ??= {
    receipts: [...f.server.store.keys()].filter((k: string) => k.endsWith("receipt.json")).length,
    readbacks: f.server.requests.filter((r: any) => r.path.startsWith("/api/v1/content/read") &&
     decodeURIComponent(r.path).includes("receipt.json")).length,
    archivedRows: f.records().filter((r: any) => r.kind === "sparse-progress" && r.phase === "archived").length,
    edits: f.entries().filter((e: any) => e.type === "context_edit").length,
   };
   return apply(...args);
  };
  f.usage(undefined);
  const status: any = await f.scheduler.requestCheck({ sessionId: f.f.fence().sessionId, trigger: "idle" });

  const plans = f.records().filter((r: any) => r.kind === "sparse-plan");
  assert.equal(plans.length, 1, "one frozen sparse application");
  const app = plans[0].application;
  const runs = app.selection.runs.length;
  assert.ok(runs >= 1, "at least one eligible ordinary run after the protected entry");
  const after = read();
  const rawAfter = after.branch.filter(e => protectedIds.has(e.id)).map(e => [e.id, digest(e)]);
  const projectedAfter = after.projection.filter((e: any) => protectedIds.has(e.sourceEntry.id)).map((e: any) => [e.sourceEntry.id, digest(e)]);
  const appended = after.branch.slice(first.branch.length);
  const edits = appended.filter(e => e.type === "context_edit");
  const planned = new Set(app.selection.runs.flatMap((r: any) => r.entries.map((e: any) => e.id)));
  const marker = (e: any, phase: string) => e?.type === "custom" && e.customType === SPARSE_MARKER &&
   e.data?.phase === phase && e.data?.applicationId === app.id;
  const operations = appended.slice(1, -1);
  return {
   state: status.state,
   cuts: f.entries().filter((e: any) => e.type === "compaction").length,
   protectedEntriesUnchanged: JSON.stringify(rawAfter) === JSON.stringify(rawBefore) &&
    JSON.stringify(projectedAfter) === JSON.stringify(projectedBefore) && edits.every(e => !protectedIds.has(e.targetId)),
   rawPrefixUnchanged: readFileSync(source).subarray(0, before.length).equals(before),
   archivedBeforeOmit: !!atApply && atApply.receipts === runs && atApply.archivedRows === runs &&
    atApply.readbacks >= runs && atApply.edits === 0,
   ownedAppendsOnly: marker(appended[0], "start") && marker(appended.at(-1), "applied") &&
    operations.length === app.operations.length &&
    operations.every((e, i) => {
     const draft = app.operations[i].draft;
     return draft.type === "context_edit"
      ? e.type === "context_edit" && e.targetId === draft.targetId && e.replacement === null && planned.has(e.targetId)
      : e.type === "custom_message" && e.customType === "openviking.archive" && e.content === draft.content;
    }) && operations.filter(e => e.type === "custom_message").length === runs && edits.length === planned.size,
   visibleFailure: status.state === "protected_floor" || !!status.errorCode,
   modelCalls: f.modelCalls(), runs, omitted: edits.length,
  };
 } finally { await f.close(); }
}
