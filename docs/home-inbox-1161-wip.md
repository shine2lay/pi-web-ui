# HOME reply repair: temporary native baseline, not recovered inbox

Ops1161. Shine approved Option A (Build temporary restoration); original recovery remains unproved. Latest scope authorizes normal landing and immediate coordinated deployment after gates. Installation and real reply receipts are separate from isolated checks.

## Explicit operating-mode change

Installed HOME selects `temporary_native_baseline` before startup recovery, claims, effects or retry continuations. Advisory priority selection is separate and journal-free. Registered tools retain their raw argument, identity, QA and peer checks, then use existing guard/native admission. No inbox effect catches an unknown result and retries natively. Helpers and advanced approval/grant controls remain unavailable.

The owner gives up the new inbox priority/crash/replay guarantees. Existing native depth, hourly limits/exemptions, routing and pause rules remain. Replies must belong to the current HOME actor and an existing original. Missing depth/unknown causality refuses; original reply depth cannot reset through a fresh turn. Previously delivered unanswered wrappers verify the original native words and target rather than treating the wrapper as a new chain root.

## Ordering-only HOME slice (Ops1126)

The ordering-only slice restores HOME selection order only: verified sender-task priority, source-time FIFO within priority, one actionable message per completed turn and at most twenty passive notes per packet. Native admission, delivery and replies remain the temporary baseline; the installed mode does not change. Helpers remain unavailable.

Ordering reads only native source rows and verified sender-task metadata. It reuses the journal-free classification/45-minute P2 aging and shared comparator; it deliberately omits journal-derived `needs_home` promotion, attempts and leases. Unknown sender metadata takes the existing P2 fallback; unplaceable ids stay at the end in their native order. Ordering errors are logged and preserve native order, never refusal or dropped delivery.

Native packet restart tests discard buffered memory and reopen the native source reader: remaining actionables deliver once, and an aborted turn consumes none. No inbox journal protocol is used to close this boundary. Ordering is not authority and does not recover gen50. Claims, leases, effect intents, inbox retry/alarm accounting, crash recovery and cross-crash exactly-once/replay guarantees remain withdrawn. A native duplicate-reply refusal proves the existing original/reply linkage, not recovered transactional inbox receipts. Installation remains a separate lead-owned step after the source checks.

## Data and uncertainty retained

Read-only canonical ledger pins remain attached to retention independently of disabled execution; absent/torn ledger fails pruning closed. Old request/reply rows and every observed ledger reference remain protected. Any original with a historical inbox effect intent remains query-only, including ambiguous outcomes. Native admission never settles, edits or acknowledges the old journal or ledger.

Generation50 remains held. Architecture findings remain `E_UNPROVEN_MAINTENANCE_SCOPE` and `E_UNPROVEN_ADMISSION_SEPARATION`: missing complete predecessor requests/grants/uses/replay tombstones and authoritative cutoff. Backup inventory NOTFOUND is not permission to invent history. Historical failing priority-recovery assertions remain unchanged inside an explicitly expected-failure test, never a restored-inbox success claim.

## Current native admission proof

Admission checks the canonical actor and current writer-lock identity, byte-exact continuity with the native writer's last source image, unchanged ledger cutoff, and known causal depth. Native source drift, writer change, clock reversal or persistence uncertainty holds.

Dropped on 2026-11-28 (Shine, decision `ask:toolu_01QtbfUHXnfuT2RJcLLB1h7c`: "lets just drop it altogether"): the one-hour hold on capped roles after every restart. It refused every lead-to-lead message for an hour after each install, and five installs in one day kept handoffs blocked. Capped roles now send at once after a restart; the 40-an-hour limit is unchanged and counts the saved rows of the last hour, so a send that crashed before its row was saved can go uncounted. Policy-exempt roles remain exempt. Elapsed time alone never did qualify admission: writer/source/ledger/actor predicates still apply.

Start-up wait (Ops #1180, after COO's sends at 17:27 were refused "cutover not ready" right after a restart): a registered `message_role` send made before the first start attempt ends waits for it, at most `HOME_INBOX_START_WAIT_MS` (30 min since Ops #1231; was 120 s), then meets the unchanged admission. A failed start, or one still running at the bound, is refused with the same "cutover not ready" text as before. Every start logs `[home-inbox] cutover ready|failed in N ms after server start (began at S ms; guard G ms)`; why and how it was measured: `docs/inbox-cutover-wait.md`.

Native persistence uses file and directory flushes and exact readback. A save failure returns unknown/refusal, does not kick delivery or acknowledge a reply, and fences further admission. Unconfirmed records cannot be delivered by a later queued tick. Retrying a known accepted original refuses duplicates.

## Checks and historical evidence

- `tests/unit/inbox-native-ordering.test.ts`: ordering-only priority/FIFO, completed-turn packet bounds and retained native reply uniqueness without ledger/guard mutation.
- `tests/unit/inbox-native-ordering-readonly.test.ts`: source-only permutation, unknown id/metadata, no ledger/guard reads or writes, native fallback and projection parity.
- `tests/unit/inbox-native-ordering-restart.test.ts`: fresh boundary/source-reader restart preserves three buffered requests once; aborted turn consumes none.
- `tests/unit/inbox-native-baseline.test.ts`: real producer crash -> degraded native host -> old/new and worker-origin replies; held old effect; identity/causality/control refusals; drift and planted save failure.
- `tests/unit/inbox-native-start-wait.test.ts`: send during start-up delivered once after it; failed start and overlong start refused with today's text.
- `tests/unit/inbox-native-policy.test.ts`: depth/hourly/exempt rules, original unanswered wrapper, racing reply uniqueness, fresh source reader and canonical pruning pins.
- `tests/unit/inbox-prepared-maintenance.test.ts`: preserved historical priority-recovery success assertions, explicitly expected to fail; NOT native-baseline or restoration proof.
- `tests/unit/inbox-home-unavailable.test.ts`: pre-native honest-status failing-first correction (one phantom claim before fix, zero after).
- `tests/unit/inbox-role-tool-continuity.test.ts`: healthy isolated registered-tool ownership and worker destination checks.

Prior WIP commits c0010fd1 and5c1aafd7 preserve investigation;3d37eb60 preserves an unused diagnostic importer draft. That importer was not activated and is removed from the shipped source delta; ordinary sealed behavior stays unchanged. No real diagnostic inputs were copied or admitted.

Detailed investigation and deployment receipts live under `/home/shinelay/ops-checks/priority-inbox-1161/`. Do not describe source tests, expected historical failures, or a green deploy canary as a real delivered reply. Obtain a native result from the original sending HOME without proxying/forwarding on its behalf.

## Undo

Use a current-source revert of this baseline change through the normal deployment tool, retaining source, ledger and pins. This returns replies to honest unavailable status; it does not repair gen50. Never deploy the older retention-unaware bundle, reset the guard or delete original requests.
