# HOME reply regression: WIP only, not restored

Ops1161;1126 owns installation and original-sender restoration receipts. Do not land or deploy this WIP. No live store writes were made.

## Checked partial correction
`server/inbox-home-host.ts` now keeps HOME unavailable when guard startup degrades, avoids new claims through the unavailable HOME path, and explains that requests remain retained pending guard recovery. It does not bypass the guard, recover gen50, restore replies, change the BUSY single-claim rule, or remove retention pins.

`tests/unit/inbox-home-unavailable.test.ts`: failing-first supported guard-off startup created1 phantom claim; after correction PASS with0 claims/effect intents, original retained, explicit unavailable reason and changed callback once.

`tests/unit/inbox-role-tool-continuity.test.ts`:2 PASS using actual registered tool and native stores on a healthy isolated guard: task-worker request -> HOME reply -> original worker exactly once, repeated reply uses existing result, unknown/unowned originals refuse. These tests do not prove degraded live recovery.

Checked with sealed Vitest selections (10 workers) and complete sealed `npm run typecheck` (PASS). Full wt/landing gates not run; no landing/deployment success claimed.

## Restoration blocker
Architecture ruling: `E_UNPROVEN_MAINTENANCE_SCOPE` and `E_UNPROVEN_ADMISSION_SEPARATION`. Missing complete pre-attempt requests/grants/uses/replay tombstones and authoritative cutoff. The prepared post-image, beforeLegacyDigest, accepted message projection and native dropped metadata cannot prove those negatives. Backup inventory NOTFOUND is final under current scope; no guessed predicate, same-body commit, empty generation, refund, resend, native bypass or reset.

`tests/unit/inbox-prepared-maintenance.test.ts` is the preserved failing interrupted-real-producer acceptance. It remains failing at real guard restart because safe reply restoration has not been implemented. Do not weaken its success assertions to manufacture green gates.

## Preservation and ownership
Detailed bounded receipts: `/home/shinelay/ops-checks/priority-inbox-1161/hypothesis.md` and `/home/shinelay/ops-checks/priority-inbox-1161/scope-checkpoint.md`.

The separate diagnostic importer draft (`scripts/sealed-inputs.mjs`, `scripts/sealed.sh`, `tests/unit/sealed-inputs.test.ts`) passed6 isolated intake cases; no real inputs were admitted. It is not a shipped capability or recovery authority; remaining hardening is recorded in the scope checkpoint.

Ops lead owns recovery plan via Architecture rm-ebe8aadb: assess retention-preserving source rollback of new HOME integration versus owner-authorized reconstruction, with exact guarantees and authority trade-offs. No implementation of that undecided plan. Independent OpenViking recovery/worker activation must not wait for this historical reply recovery.
