# Queue transient continuation (Ops #1238)

Carrier for pi-queue `e31c88ddc5475ecb8041656be2011026355f6ead`.

The staged add-on resumes the two observed routine provider failures through
existing saved-progress scheduler admission, with the existing retry cadence:
`no response headers within 180000ms` and
`Provider stopped with: MALFORMED_FUNCTION_CALL`.

No routine Carry on question is created. Consecutive failures produce increasingly
spaced diagnostic-only notices to the lead. Quota routing, explicit holds, source
admission, dependencies and substantive question provenance are unchanged.

Regression: both cases fail on the previous queue source (asking, not waiting);
the new source passes wt check and the pi-queue landing gate. Tests use synthetic
sessions only. Existing untyped owner questions are not silently migrated: their
provenance does not establish permission for withdrawal.

Install through pi-web-deploy with ordinary checks (including its existing
throwaway model canary). No independent restart or live failure injection.
Rollback: pi-web-deploy rollback restores the preceding build and add-on bundle.
