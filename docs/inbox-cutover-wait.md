# Role messages after a restart: wait for the cutover (Ops #1231)

## Problem and evidence

After a pi-web-ui restart, `message_role` sends were refused with "Temporary native baseline unavailable: cutover not ready" 12 times in 7 days (11-28 12:16, 17:27 x2; 11-29 17:24; 11-30 20:16-20:17 x4; 12-02 06:15-06:18 x4). The sender had to notice and retry by hand.

Measured from the journal (63 restarts, 11-25 to 12-02; time from `Started` to the `approval ladder` line that ends the guard start):

- The HOME inbox start does not begin until `index.ts` has finished the restart's carry-on and reopened the queue chats; only then does `startRoleMessages()` call `startWithGuard`. The guard start itself takes 0-8 s; `NativeInboxBaseline.start` is synchronous and negligible.
- Restart to cutover: median 109 s, p90 353 s, max 532 s overall; in the last week (21 restarts) median 315 s, max 532 s, and growing as more chats are carried on.
- Ops #1180 (live from 11-28 18:22) made a send wait for the start, but at most 120 s. On 12-02 (restart 06:11:46, cutover 06:20:38) the four sends were made about 133-311 s after the restart and needed 221-399 s more, so all four ran out the 120 s and were refused.

## Change (one)

Raise `HOME_INBOX_START_WAIT_MS` from 120 s to 30 min. The wait already ends as soon as the first start attempt settles (worked or failed); the bound only guards a start that never settles. 30 min is about 3x the worst send wait seen (399 s) and 3x the worst restart-to-cutover (532 s), leaving room for the growth.

Every start now logs one line: `[home-inbox] cutover ready|failed in N ms after server start (began at S ms; guard G ms)`, so the next slow start is visible without reconstructing it.

Not changed: admission (writer/source/actor/ledger/causality checks), the refusal text, the start order behind carry-on. A failed start is still refused at once with today's text.

Not done here, on purpose: starting the guard before carry-on would remove the wait itself, but it reorders a start-up handoff that `docs/role-mail-restart.md` (Ops #176) keeps fixed; that is a separate change with its own risk.

## Expected result and measurement

- `tests/unit/inbox-native-start-wait.test.ts`: a send that needs 399 s for the start is delivered once, with the installed bound (red on the 120 s bound, green after); a failed start is still refused and logs `cutover failed`; a start still running at a (test) bound is still refused.
- Live: after the install restart, the journal shows one `[home-inbox] cutover ready` line and 0 "cutover not ready" refusals; over the following restarts, 0 such refusals while the start settles inside 30 min.

## What proves it wrong

Any "cutover not ready" refusal after a start that logged `cutover ready` within 30 min of the send, or a send delivered twice. A start taking longer than 30 min also misses: then the fix is starting the guard earlier, not a larger bound.

## Undo

Revert the commit in a fresh worktree, land, `pi-web-deploy`.
