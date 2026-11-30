# Prospective dependency steering carrier (Ops1196)

## Hypothesis and scope
The host stages add-ons per web commit: a released queue alone does not update the running bundle. A docs-only carrier lets the supported installer stage the tested queue fix without changing host behavior. Success requires the actual installed manifest to identify the released queue and paired OpenViking code, followed by normal health checks; source refs alone cannot prove installation.

## Intended staged inputs
- pi-queue v1.0.1: bde822cbfa727739df52a02afe6add959b600658 (implementation 5056bd2ba86a9607b87de0658701b98f400c13cf; seam e6e568687f1c0f353be7be2f9862e32899428d62).
- pi-web-ui base 64ba6ab1: includes Ops1179 cooperative journal ports; preserve all existing queued request scopes.
- pi-openviking source at carrier preparation: a52ac566797f3a13ad94ea1ccd6c26fd2cb5ef8b. Installer must verify this pair or an explicitly verified descendant; capture actual staged refs, never infer them from this note.
- Queue immutable acceptance SHA256: a8914fe56c48a43413f67c4ed170d5fe44a7abc02af2c99249702d78f947150c. Manual release land115-ed588c passed 1223 unit tests and test:e2e.

## Unchanged fences
Only future native v1 steer/steered classification changes, using one canonical reader with strict boundary checks. Unknown/malformed operations, target mutation, identity/revision, complete native coverage, owner/stop/consent and pause fences remain. Old Backend306/QA258 remain stuck/evidence-gap; answered Frontend385 untouched. No recapture, restore, start, cleanup or historical coverage fabrication. Product HOME explicit Phase2 ACCEPTED(all11/native proof) is not task completion.

## Installation and undo
Lead alone coordinates Systems200 and the current native recovery before supported pi-web-deploy dry-run/install; never install as blind recovery. This commit does not install or restart anything. Preserve prior manifest, install result, actual new manifest paths/refs and health receipt. Undo through supported pi-web-deploy rollback to the prior staged carrier/add-ons, without history edits. Existing sole QA274 receives installed refs only after runtime proof; no new review campaign or SDK/provider/model upgrade.
