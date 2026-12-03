# Memory Explorer: Access

Ops #1236, Shine 2026-12-02: “Why do we need owner keys in local environments remove all of them” and “Remove the locks already put in place.” This supersedes the earlier owner check for writes. Anyone who can reach pi-web-ui on the tailnet can read and change notes in the Memory Explorer without signing in or using a passkey. Agent and department memory isolation is unchanged.

- The app-wide Host allowlist is unchanged. Explorer reads, including audit, still reject malformed or trailing-dot hosts and origins. Reads don't require an Origin header.
- Edits, deletes and undo still require an exact `Origin` of `https://pi.wai2shine.com` or `https://spark.tailbb5055.ts.net:8787`. Neither this check nor an audit entry identifies the individual caller. Address refusals return `403 ORIGIN_REFUSED`.
- URI restrictions, setup-file protection, edit validation, and the 10-second undo window stay in place. The in-page Save and Delete confirmation stays; there is no passkey step.
- The passkey API and UI are removed, not stubbed. The old `~/.pi-web-ui/owner-passkeys.json` is untouched and unused.

See [read routes](spec-explorer.md) and [writes and audit](spec-explorer-writes.md).
