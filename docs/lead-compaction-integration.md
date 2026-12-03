# Lead compaction: joined native lifecycle

## Scope and hypothesis

Ops1159 joins the H native admission owner, E off-thread canonical executor and T scheduler.
One host owns each native source. The add-on's replaced synchronous v2 turn-end orchestrator
is removed in the paired OpenViking release; the canonical handoff planner/archive implementation,
v1 paths and worker hooks remain. Never activate both orchestration paths.

Hypothesis: off-thread preparation/archive plus native same-manager commit allows eligible
lead homes to catch up without inference or starving HTTP. A timeout, unarchived cut, accepted
drift, duplicate input/cut or changed current work disproves it. Source gates are not installed proof.

## Runtime ownership

`server/lead-compaction-integration.ts` resolves the trusted staged add-on through the existing
bundle resolver and obtains configuration from its canonical path readers. No request supplies
a path, ticket, authority or executor module. The web host uses the existing admission singleton.
`server/lead-compaction-checks.ts` joins prepare, frozen-plan resume and native apply. The host
owns durable acknowledgement. Native recovery is awaited before another preparation; failures
retain the home hold. Successful reopen alone is never reported as an applied cut.

A recovery preflight is registered before clients are accepted; canonical homes with a durable
unfinished sparse application cannot open/admit input until that same application is reconciled.
Normal scheduling consumes native `agent_settled`, successful home-open and the existing quiesce-aware maintenance cadence.
No second timer or durable status store is introduced. Shutdown detaches and closes the worker
before disposing native sessions. The scheduler launches homes independently and coalesces
same-home checks; retries occur on later lifecycle events, not an internal spin loop.

`GET /api/busy` includes `leadCompaction` for the native engine: enabled, optional machine-only
startup error and sanitized per-home snapshots. This existing authenticated diagnostic surface
is not public health and contains no transcript or model request. Same-attempt E measurements
survive H's final native receipt; a new attempt clears previous measurements. Errors remain
visible without a model turn. A startup failure does not claim activation.

## Preservation and limits

Routine protected entries, prior fold notes, latest user/work/checkpoint and complete tool groups
remain protected. No emergency or worker archive authority is added. Cold checkpoints are derived
from the newest retained real native assistant and all following real tool-result IDs, then frozen
in the canonical plan; hints never override native facts. No real/unique checkpoint still refuses.
Sparse application reuses §4g selection, not the rolled-back synchronous raw-run coordinator.

The first completed large-copy component used authorized historical 92,684,261-byte Frontend
and 50,516,119-byte Backend captures concurrently, plus three growth/reopen cycles. Original
hashes/stats remained unchanged. Both reported unavailable-checkpoint floors, with zero archives,
native cuts or model calls. Initial estimates were 1,029,662 and 1,222,724 respectively;
these are projection estimates, not provider-token measurements or recovered contexts.

The external component recorded zero 10-second health/15-second page timeouts, maximum health
gap 2,999.113187 ms and event-loop maximum 552.075263 ms. It did not exercise a native pair,
application-serving-during-compaction, browser/socket behavior, or installed trigger wiring.
These measurements are NOT full A6 or installed reliability. The first import-stage attempt
failed missing dependencies; its receipt remains alongside the subsequent component evidence.

## Sparse archive and native application

A typed sparse plan shares the canonical append-only handoff journal with prefix plans. Every selected
ordinary run gets its canonical frozen fold fingerprint and durable archive/readback before native
omission. Protected notices stay at their original native IDs/types/content/order; current tail and
all raw history remain. No old prefix plan is reinterpreted as sparse under its old identity.

H issues an unforgeable ticket for the full application hash. Under same-file ownership it syncs an
owned start marker, appends only exact planned context edits/archive references, syncs native progress,
and yields between operations. Ownership across awaits uses AsyncLocalStorage, never the global
internal flag. Final durable validation precedes one owning refresh and acknowledgement. Native markers
without durable acknowledgement remain startup recovery obligations, not ready state. Unknown effects
refuse. Current input waits outside native state and resumes against the recovered owner.

Fixed private E/archive/native and H cached-yield/crash/cold-open tests exercise this path. Large-case
attempt4 reached the real sparse plan but an external archive fixture lacked mkdir; zero native cuts
occurred, original captures stayed unchanged and the failure is retained. The fixture was corrected,
checked separately, and the next attempt resumes the SAME frozen private plans rather than refreezing.
No largest-real or installed success is claimed until that evidence is complete.

## Real-size result, 2026-11-28 (attempt 9)

Hypothesis (pi-openviking `docs/hypotheses/2026-11-28-sparse-invisible-closure.md`): entries with no
model-visible message pinned tool pairs, so plans froze above the trigger. Outcome: HIT. With
pi-openviking fcff71f the same two private copies went from 1,032,768 to 171,025 estimated tokens
(Frontend) and from 1,225,840 to 177,421 (Backend) in one sparse application each, then stayed at
170,637 and 174,134 after three growth and reopen rounds with a second application each. Zero model
calls, 3 of 3 inputs delivered once per home, 0 archive conflicts, original captures unchanged.

The harness still recorded the run as failed, for two reasons that are not shrink failures: the
final status carried no after-estimate (fixed here: the frozen plan's estimate is reported), and one
HTTP error among 1,430 health samples of the separate live service during the 40 minutes, with no
10-second timeout. That error cannot be attributed to the code under test and is not counted either way.

Cost seen: the first catch-up of a 1M-token home takes about 30 to 40 minutes of background CPU,
mostly complete-byte identity re-checks per archived run. It runs in the worker, not the web thread.

Open limit: visible protected notices (role messages, memory cards, queue reports, terminal notices)
are never archived and were 110K to 115K of each copy. They grow with history, so the floor rises
over time. Which of them may be archived once old is an Architecture question (rm-909a51ad).

## Installed wiring test

`tests/lead-compaction-wiring-test.mjs` starts the built server in its own temp home with the add-on
staged the way `pi-web-deploy` stages it. It shows recovery enabled with no startup error, a made-up
lead home checked off-thread (ready, below the trigger), and that home opening after the recovery
preflight. Its planted fault (nothing staged) shows the startup error reported, never "enabled", and
the home refused. The first run of that fault found the open hanging with no answer; the page now
gets a plain refusal naming the hold, and the server log gets one line with the machine code.

## QA256 blind final, 2026-11-28: FAIL, and what the stall was

QA's single blind final on 986819f5 + pi-openviking fcff71f held the install binding, wiring, the frozen
A1 to A5 cases it could run and the live Docs application (95 archive lines for 95 runs, 2,495 edits in
plan order, prefix bytes equal, 829 protected ids untouched, 1,459,743 to 72,290). It failed five rows.

F1, a 27 s web-thread stall. Two causes were found by profiling the live main thread, neither in the
lead-compaction modules:

- Chronic load: `peerQueueTasks` parsed the whole home chat file for a waiting peer note on every
  delivery step. Fixed in 255b6ea5 (the one incremental queue reader). Memory freed by full collections
  on the main isolate fell from 335.6 GB to 22.4 GB per 20 minutes. The stall remained: MISS for F1.
- The stall itself: the OpenViking add-on's `before_agent_start` resolved the caller once per listed
  tool name, about nine walks of the chat's whole branch each, roughly 1,000 walks at every turn start
  of a long lead home. Two profiles (10.8 s and 25.0 s) show 55% and 63% self time in
  `SessionManager.getBranch` under that stack. Fixed in pi-openviking c4b2620: 10 walks, whatever the
  tool count.

F3, partial journal rows written with cursor 0: fixed in pi-openviking 5e1fb74.
F2 and F4 were in the acceptance adapter: its fixture host had no sparse port, so `A5-protected-first`
passed only because a sparse ticket threw, and seven cases had no driver. Under Architecture ruling 4i
(`openviking-contract/v2/4i-acceptance-under-sparse.md`) the sparse port is wired in the fixture host only,
`A5-floor` models a real floor (about 240K of explicitly protected entries, no eligible run, no effects),
and `A5-protected-first` is retired for `A5-protected-first-v2`, which reads state, protected entries, raw
prefix, archive-before-omit and owned appends from effects. The seven missing drivers hold a real tool
call, retry backoff, continuation and queued input, race an open against a cold commit, and terminate the
executor worker after partial content and after a durable receipt. `tests/unit/lead-compaction-homes.test.ts`
covers the canonical-home resolver. Frozen suite: 46 of 47, the remaining case being A6 itself.

F5 needs a large-copy record on the installed build with health probed on the process doing the work.
Its harness (`installed-large.mjs` beside the receipts) runs a second instance of the installed build over
private copies, archiving to a local store through `OPENVIKING_URL`. Still owed at this commit.

An add-on-only fix does not reach the live app with `pi-web-deploy restart`: the add-on bundle is
staged per web commit. It needs a web commit to deploy, which is why this note ships with c4b2620.

## A working home may grow while its plan is only archiving (Architecture 4j)

Found live on 2026-11-28: the Ops lead home archived 8 of its 18 runs in 58 minutes while the chat
worked, every failure `E_HANDOFF_FENCE_CHANGED`, and finished only after about 25 idle minutes. The
busiest home, the one that needs recovery most, got it last. From pi-openviking 4c99e97, append-only
growth is no fence violation before the application's first native effect: the archived runs are frozen
entries inside the pinned prefix, and `verify()` still catches a rewritten prefix, a moved branch, a
foreign edit on a selected or protected entry, a compaction in the tail and a reassigned home, each with
its own code. The ready step keeps its strict leaf check, and the host applies only when the home is
idle with an exact fence, as before. Hit or miss is recorded in the add-on's hypothesis file once a busy
lead home has been observed live.

## Owner-found 2026-11-28: the omissions did not reach the model

Every token figure above this section is a chars/4 ESTIMATE of the SDK's projection. None is what the
provider received. Shine saw the Ops lead home at over 600K after its recovery had been reported done.

- Cause A: the context add-on (billion-context-pi) rebuilds the outgoing messages in its `context` hook
  from the SDK's raw context entries and did not apply `context_edit`. A sparse application therefore
  changed the projection, the estimate and QA's projection check, and nothing at the provider: the Ops
  home sent 1,165 messages where the projection has 607, at 710K real tokens. Fixed in billion-context-pi
  0813ded (the view applies the newest edit per target, as the SDK's `projectContextEntry`).
- Cause A measured live on the Ops home: 1,239 messages and 752,110 provider tokens on the last turn
  before the fix, 715 messages and 415,108 on the first turn after.
- Cause B fixed in pi-openviking a6a4a2a: with no current host usage the executor anchors on the newest assistant
  turn's usage plus an estimate of what followed, and refuses that reading once a compaction, context
  edit or sparse marker follows it. `measurementSource` then reads `native-usage`. What it replaced:
- Cause B as found: the trigger and all reported sizes use the estimate; the host passes no real usage to
  the executor. Estimate against provider usage: 224K against 710K (Ops), 60K against 153K
  (Architecture), 28K against 98K (QA). A home therefore triggers far above 200K real tokens.
- What it means for the evidence: the Docs and COO applications are archived and edited correctly on
  disk, but their effect at the provider was unproven until this fix; the installed large-copy run loads
  no add-ons and measures no provider payload, so it could not see this. A row that reads real usage and
  the live message count before and after an application on a live home is now part of the final check.
- The morning's manual recovery used a native compaction and was real: 947K to 197K provider tokens.

## Checks and rollout

Preserve frozen Ops1154 A1–A6 assertions. The external actual-host adapter must fail unsupported
cases, never fabricate observed scalars. Native SDK startup patches precede first SDK loading;
plain production-Node worker loading is separately checked from development-loader tests.
Use unit tests, sealed typecheck/format, normal worktree gates, actual joined acceptance and
real concurrent copies before installation. One QA installed blind final checks the brief,
checklist, diff and source pins independently, including the authorized next normal model call.
No production reliability claim follows from this document or isolated native tests.

## A long native application held the home for minutes (Ops #1179, stage 1)

Owner-found 2026-11-28: the Ops lead home stayed owned for 17-27 minutes while a 543-756 step
sparse application ran, so his send, queue wakes and opens waited behind it. pi-openviking 2ef9de4
makes each step cheaper with the same checks: the lead journal reader validates only the appended
tail (the earlier bytes must be byte-identical, or it reads everything again), and the prefix digests
are computed in one canonical pass. On a copy of the 318 MB Ops home with its real 542-step plan the
whole application went from 376 s to 32 s, a step from 635 ms to about 50 ms, the entry check from
9.5 s to 3.1 s; each run appended exactly 544 lines. This is a mitigation only: the application still
holds the home from start to finish. Short, bounded slices are Architecture 4n, built next.

### Release note: 4n reader first (Ops #1179, build A)

Architecture 4n changes the stored format of a native application: a long application may give the
file back between short slices and continue after a resume marker, and an application that meets a
not-allowed item in someone else's growth ends as abandoned (one journal record) instead of holding
the home. Older code finds the end of an application by counting entries, so it would hold every
home whose branch ever contains a resume marker; reverting both builds is not a safe undo.

Required order: install build A (pi-openviking reader: reads resume markers and abandoned plans,
never writes them), confirm it is live, then install build B (writes them). Rolling back build B
lands on build A, never earlier. Build A also gives the event loop a turn during the entry and
finish checks: on the 318 MB Ops home copy with its 542-step plan the longest event-loop block went
from 3.1 s to 370 ms. The pending-application answer of build A equals the earlier code's on copies
of all six real lead homes that carry native applications.

### Release note: 4n bounded hold (Ops #1179, build B)

Build B writes the 4n format. A native application holds the home for one slice at a time: the host
ends the slice at the first pause-safe cursor after 2,000 ms held, or right away when a send or an open
is waiting or an extension append was refused (after at least one unit). Between slices the file is
released, waiting sends run in order, and the application takes the file back and continues from its cursor; a resume marker is written only when the chat
grew meanwhile. Pause-safe cursors are every operation boundary where no tool call is split from its
result; an entry omitted before its run's archive line is identified by its receipt (the fold is
archived before the first native operation). Something not allowed in the growth (a manual
compaction, branch navigation, an edit of a planned or protected entry) ends the application as
abandoned: one journal record, the file released, never held; the next trigger plans a new
application and reuses each unapplied run's fold when it is selected again unchanged.

A synchronous native append (`appendCustomEntry`, `appendSessionInfo`, `appendLabelChange`,
`appendThinkingLevelChange`, reached through `pi.appendEntry`) is refused during a slice with
`file-owned-for-compaction`, as in build A; retry after the pause, which comes at the next pause-safe
cursor. Nothing is held in memory, so a normal return always means the entry is on the branch and in
the file (Architecture ruling rm-24ff9017, 4n section "Synchronous native appends during a held slice").

On the 318 MB Ops home copy with its 542-step plan: 267 pause-safe cursors, largest unit 5
operations, provider view valid at every one; slices held 2,007-2,190 ms, the last (finish check)
3,134 ms, longest event-loop block 330 ms, 544 lines appended. Undo: `pi-web-deploy rollback` to
build A (it reads everything build B writes), never earlier.

### Entry and finish inside the bound (Ops #1179, B+cache)

Live on build B (Ops home, 322 MB) the entry slice held 9,083 ms and the finish slice 7,245 ms: both
re-digested the whole branch under the hold. Now each live session object keeps a running prefix digest
in memory (OpenViking `SparsePrefixCache`, Architecture ruling rm-70fe4fb5). A released pass fills it
before the file is taken (in `tryApply`, with the plan's frozen prefix length) and extends it at every
pause; under the hold only the rows after it are digested. A void cache (new session object, manager or
generation, or the cached rows changed) ends the hold before any write or journal record, state
`waiting_busy` / `prefix-cache-void`, never a conflict or a recovery hold; the next check runs the
released pass again. Recovery and the cold worker keep the full pass. The slice log line adds
`releasedPassMs` and `heldRows`. Copy bench (318 MB, 542 steps): entry 2,006 -> 761 ms, finish slice
1,772 -> 712 ms, rows digested under the hold 2. Undo: rollback to the previous build B carrier.

### Held prefix check parses only new rows (Ops #1179)

Live on the cache build the Ops home still held 7,200 ms at entry and 5,075 ms at finish: the prefix
check's worker parsed every row of the 322 MB chat (~1.9 s) and then read and hashed it again, twice per
application. It now runs OpenViking `checkDurableRows`: one read and one hash pass give the plan's prefix
digest and a proof of the whole file, and only the rows after this chat's last proof are parsed when the
same pass shows those bytes unchanged. `nativePrefixVerifier` keeps the proofs (plain data, re-proved by
hash, dropped on a failed check) and `prime` renews one in the released pass of `tryApply`. Refusals are
those of the whole-file reader. Copy with the production ports: entry 3,420 -> 1,336-1,426 ms, finish
3,070 -> 816-906 ms, prefix check 2.5 s -> 340-392 ms. Undo: rollback to 917fc1d4 (same records).

### One chat fsync per pause-safe unit (Ops #1179)

Live on f7108214 a 9-append application spent 2,370 ms in 9 chat fsyncs (263 ms each) inside its holds.
The OpenViking kernel now appends a pause-safe unit's rows in plan order, makes them durable with ONE fsync
and a readback, then writes the per-operation journal records as before (Architecture 4n "One chat fsync
per pause-safe unit"). Markers keep their own fsync; a failed fsync records nothing of the unit. Records and
reader are unchanged: a crash between a unit's fsync and its records leaves rows without records, which
recovery owns as before (`lead-compaction-unit-sync.test.ts`: no send admitted, foreign appends refused,
recovery finishes once, live and cold). Copy: fsync 544 -> 270 per 542-step application. Entry and finish
holds are not addressed by this. Undo: rollback to f7108214 (same records).

## Cooperative journal preparation (Ops #1179)

Released sparse warmup cooperatively prepares the **same** canonical OpenViking journal reader/cache.
Ordinary reads still validate current bytes and all new tail; no cached truth bypass is added.
Preparation uses detached maps and arrays, publishes only complete validated state, and discards/rebases
when a synchronous reader publishes a newer generation. Decode, prefix comparison, record freezing and
sparse-plan validation loops yield actual event-loop turns. Cancellation publishes no partial state.
The web host's real admission test asserts that preparation occurs with file ownership released.
This targets the observed cold-journal opening delay only; entry/finish hold compliance and live send
latency remain unproven until measured after the paired installation. No journal/native format changes;
rollback to the previously installed paired release is format-compatible (never before reader A).

## A hold nothing was owed for stayed until a restart (Ops #1234)

12-02 08:33-10:35 PST the Systems home refused every open (`recovery-not-ready`). An open landed while the
home's own sparse application ran; its cold inspection still saw that application pending, so the open marked
the file recovering. The application then finished, the loaded home made the confirmation refuse
(`native-recovery-not-confirmed`), and every later open found nothing pending, asked the host to recover and,
the host owing nothing, was held until `pi-web-deploy restart`. Now an open that finds nothing pending and a
hold the host owes nothing for verifies the source (`verifySource`) and releases it (log line
`home open released an unowed recovery hold`). Still held: an owed application, a locked or applying file, a
pending application, or a source that fails verification. Test: `tests/unit/lead-recovery-unowed-hold.test.ts`.

## Paired release and rollback

Install the web orchestration and paired OpenViking executor/configuration/removal together
through `pi-web-deploy` with its normal canary. Do not install the add-on removal alone while
an old host is running, or activate a new host against an old add-on. Record installed bundle
hashes and the pre-install reference; a repository HEAD alone is not a loaded release.

Rollback through the canonical deployment path to the previously recorded paired release.
Stop new orchestration admissions, but preserve every archive, native append, immutable plan
and append-only attempt. Never restore a live transcript to pre-cut bytes, reset a journal,
or delete an error to make a retry pass. Pending work must remain reconcilable.
