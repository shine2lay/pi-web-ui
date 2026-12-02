# OpenViking recovery carrier: transport and per-call inspection

## Why this web commit exists
The web installer snapshots add-ons for each new web commit. Reloading the existing ad4575db stage would keep its older OpenViking snapshot, so a new, otherwise unchanged web carrier is needed for the reviewed add-on fixes. No UI, model, provider, SDK or Telegram code changes are included here.

## Intended add-on source
OpenViking `0e9fdd6ea4c6dcf90836f21a07dd16490968024e` (descendant of `0dddca68809fcf7685cb38010158736c0296eea4`, paired with `pi-queue` `16c7ccdc59e53df4d17aa520fda4fdab656990bb` docs-only trim) includes:
- `0e9fdd6`: streamed 256 KiB chunk reads into immutable 1 MiB slabs (`JournalBytes`), 2-tier persistent `JournalMap`/`JournalList`, and single `readJournalState` pass + O(1) map lookups in `appendSparseNativeProgress`, `appendLeadHandoffRecord`, `sparseNativeStarted`, `openSparseHandoffPlan`, and `openLeadHandoffPlan`. On a 146.5 MB journal copy + 340 MB chat heap, `appendSparseNativeProgress` median fell from 683.7 ms to 26.5 ms (0 whole-file Buffer allocations, 0 Major GCs), and warm `hit` fell from 394.1 ms to 21.1 ms, while preserving byte-for-byte prefix verification, frozen records, and `fsyncSync(fd)` + `fsyncSync(dir)`.
- `3502ea9`: HTTP loopback store calls default to `Connection: close`; closed allowlisted transport diagnostics retain cause/attempt information. Writes remain single-send; existing eligible reads retain their one retry. Isolated real Node transport tests reproduced the stale multi-socket mechanism; the historical fetch-failed rows are not retroactively attributed solely from their text.
- `d2836ca`: one synchronous recovery inspection reuses privately computed canonical digest/chain proofs. Every historical plan, marker, prefix and acknowledgement check remains; no persistent trust or public caller-supplied cache. On the same frozen copied case, 21 digest/chain passes became one, and the measured obligation stage fell from 30.9 seconds to 2.68 seconds. This is not proof of a live hold-bound pass or a complete cold-open time.
- `0dddca6`: diagnostics preserve frozen, sealed and non-extensible transport/cancellation errors instead of replacing them with a TypeError. The focused regressions failed before the correction and passed afterwards; the mandatory combined gate passed 1,463 tests plus 33 inbox tests.

## Release checks and limits
Use the normal fresh before-install smoke, isolated canary and post-install live checks. Do not reuse an earlier stage's green result. Verify the actual new add-on manifest before claiming the intended source is loaded. Existing QA274's ad4575db/OV242/queuebde pin window must end before moving the live tuple; source preparation does not move it.

The existing private-copy rollback compatibility check read 30,889 frozen journal records with a valid new transport diagnostic through both the previous ad4575db-staged reader and the new reader: identical results, source unchanged. This proves that checked handoff-record compatibility case, not every possible rollback state. The supported paired undo remains the installer's previous stage, never hand-edited journals or a new native application.

Keep frozen plans, cursors, native formats, ownership and all owner holds unchanged. This carrier does not close the broader compaction A6, live hold-bound or owner-send evidence gaps. Existing QA256/262 and QA274 lineages remain distinct; no new independent campaign or legacy capture repair is introduced.
