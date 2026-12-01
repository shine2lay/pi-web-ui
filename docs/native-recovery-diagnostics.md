# Native recovery diagnostic seam (Ops 1199)

## Hypothesis

Host/checks/worker/transport discard failure detail while retaining the correct recovery hold.
One change: optional closed latest-failure metadata in existing diagnostic transport.
Synthetic distinct failures must become distinguishable without changing admission or effects.
Falsifier: generic collapse persists, private data leaks, or recovery decisions/effects change.
This seam adds no runtime wiring. Original versus latest failure remain distinct: neither the
original Systems exception nor the 2026-11-30 04:22Z normal-open failure is recoverable from old code.
Installed 5b2b5567 and source 8e3d475f have identical host/checks/cold-worker/cold transport files.

## Contract

Canonical SDK-free codec: `server/lead-recovery-diagnostic.ts`.
`RecoveryDiagnostic = { stage: RecoveryStage, cause: RecoveryCause, observedAt: string, branch?: RecoveryBranch, port?: RecoveryPort }`.
Closed enums, own-data `code` / absent-`code` exact static-message mapping, and the shared sparse-port diagnostic wrapper (`createRecoveryPortTracker`) live ONLY in that module. `branch` is `cold | loaded` (selected once at `LeadCompactionHost.recover`'s `if (!file.session)`, omitted before that choice); `port` is one of the 14 sparse port literals (`authorize`, `verifyPrefix`, `sessionId`, `branch`, `projection`, `leafId`, `get`, `append`, `sync`, `progress`, `started`, `prefixDigests`, `pause`, `abandon`), recorded only when `Object.is` matches the propagated error without awaiting synchronous ports or mutating errors/kernels. Validated inner worker stage/cause/time/port is preserved and enriched with actual outer `branch`; `projectLeadStatus` projects validated `latestRecoveryFailure` for scheduled checks. UNKNOWN is intentional;
never derive a code from substring matching, stack, error name, arbitrary errno or coercion, and any present unknown/non-string/accessor own `code` yields UNKNOWN without message fallback.
Timestamp is canonical UTC ISO milliseconds, observed by the server at the failing boundary.
No historical timestamp reconstruction. Existing Status.at and ordinary journal timing unchanged.
`Status.latestRecoveryFailure?` is optional diagnostic metadata, not a native journal schema.
`LeadNativeHost.latestRecoveryFailure?(sessionId)` is a read-only metadata accessor, not an operator.
Missing metadata means unknown/not observed, never success or permission to clear a hold.

Use `formatRecoveryDiagnostic(stage, error, observedAt)` at originating catches and
`readRecoveryDiagnostic(value)` at transport boundaries. Rebuild only the three fields; never
spread an exception/worker object. Unknown or malformed transport becomes a newly observed
cold-transport/UNKNOWN failure, while valid worker metadata retains its originating time/stage.
Worker error envelope and parent Error use `latestRecoveryFailure` (same codec); never serialize
message, stack, payload, request, response, args, prompt, tool body, source or binding.

## Boundary ownership

| Boundary                                                   | Stage                                                                |
| ---------------------------------------------------------- | -------------------------------------------------------------------- |
| Host native apply / finish / acknowledgement               | host-apply / host-finish / host-acknowledge                          |
| Recovery readiness / source validation / reconstruction    | recover-ready / recover-source / recover-reconstruct                 |
| Recovery apply / readback / acknowledgement                | recover-apply / recover-readback / recover-acknowledge               |
| Checks fallback when no host metadata exists               | checks-recover                                                       |
| Worker imports/start / inspect / prefix / apply / readback | cold-start / cold-inspect / cold-prefix / cold-apply / cold-readback |
| Worker error/exit or invalid failure envelope              | cold-transport                                                       |

Track current boundary locally, not through a second recovery operator. Worker-originated valid
metadata takes precedence over the enclosing host-apply stage. Host recovery rethrows the SAME
error object, preserving special guard identities; latest metadata is exposed separately.
Checks replace initial diagnostic metadata with the latest observed recovery failure, not the
initial Status timestamp. No change to existing top-level native-recovery-required decisions.
Cache-void and abandoned take their existing branches before generic diagnostics; no new hold,
retry or acknowledgement. Success keeps existing acknowledgement/release semantics and must not
advertise a new failure. No new operation, plan, cut, model, viewer, journal or native writer.

## Acceptance and handoff

Pure codec tests: `tests/unit/lead-recovery-diagnostic.test.ts` (normal gate).
Failing-first external harness: `tests/acceptance/recovery-diagnostics/vitest.config.ts`.
Run from a worktree: `scripts/sealed.sh npx vitest run --config tests/acceptance/recovery-diagnostics/vitest.config.ts`.
External harness intentionally is outside normal unit include; no skip, todo or expected-failure
assertion. Builder must run it green without weakening assertions, then include it in ongoing
coverage through the existing test system. This task does not change the gate or runtime wiring.

Fake host ports cover same cause/different stages, private-data nonleak, held admission,
unchanged special branches, acknowledgement count, latest recovery replacing original metadata,
and error identity through source/reconstruct faults. Fake Worker transport covers malformed,
error/exit, abandoned and successful envelopes. Real worker uses only external synthetic
fold-binding modules that throw before SDK opening, native writes or model access.
Existing native/owner/format/admission tests remain untouched. No live recovery or deployment.
Builder also covers finish/readback and cached native paths using existing isolated fixtures;
this seam's synthetic tests do not claim every kernel substage has been executed.

## Result and undo

Baseline 2026-11-30 04:49Z: 19 external cases, 14 expected diagnostic failures and 5 unchanged
controls passing. Failures are missing metadata (host 5, transport 4, worker 4) and stale initial
metadata (checks 1); held/generic outcome assertions pass before diagnostic assertions. HIT:
collapse reproduced without native writes. Implementation hypothesis remains untested until wiring.
Harness corrections: replaced config array merge (which included the full unit suite; cancelled)
and used an existing canonical parent for the nonexistent fake source. Neither changed production.
Typecheck passed. doc-check passed: 3 path references, zero required-section coverage (no feature).
Reverting the seam commit removes only unused pure code, optional types and test/spec files.
It cannot undo or authorize native recovery.
