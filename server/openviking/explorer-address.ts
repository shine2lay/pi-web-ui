/**
 * Memory Explorer — the address check every explorer route runs first (Ops #1236, replacing the passkey owner gate:
 * Shine 2026-12-02 "Why do we need owner keys in local environments remove all of them", "Remove the locks already
 * put in place"). pi-web-ui is reached on the tailnet only and the app-wide Host allowlist (`httpHostAllowed`) is
 * unchanged; anyone who reaches it reads and changes memory with no sign-in and no passkey. What stays:
 * - a `Host` or `Origin` whose host ends in "." never passes (rm-638da86a);
 * - every write must still name one of the page's two allowed origins, so another site open in the browser
 *   cannot change memory.
 * The check runs before a route reads its input, so a refused request learns nothing about it.
 */
import type { Request } from "express";
import { explorerRefusal } from "./explorer-rules.js";

/** The addresses the owners open pi-web-ui at (tailscale serve and the tailnet name). */
export const EXPLORER_PAGE_ORIGINS: readonly string[] = [
	"https://pi.wai2shine.com",
	"https://spark.tailbb5055.ts.net:8787",
];

const refuse = () => explorerRefusal("ORIGIN_REFUSED", "This address can't use the memory explorer.");

/** `value` (a Host, or an Origin when `scheme` is "") parses as a URL whose host does not end in "." */
function undottedHost(value: string, scheme: "http://" | ""): boolean {
	try {
		const host = new URL(`${scheme}${value}`).hostname;
		return host !== "" && !host.endsWith(".");
	} catch {
		return false;
	}
}

/** The request's `Host` and `Origin` (when sent) each parse as a URL whose host does not end in "." */
export function explorerAddressAllowed(req: Request): boolean {
	const host = req.headers.host;
	if (typeof host !== "string" || !undottedHost(host, "http://")) return false;
	const origin = req.headers.origin;
	return origin === undefined || undottedHost(origin, "");
}

/** Throws `403 ORIGIN_REFUSED` unless the read's address is allowed. */
export function assertExplorerRead(req: Request): void {
	if (!explorerAddressAllowed(req)) throw refuse();
}

/** Throws `403 ORIGIN_REFUSED` unless the write's address is allowed and a browser sent it from the page. */
export function assertExplorerWrite(req: Request): void {
	const origin = req.headers.origin;
	if (!explorerAddressAllowed(req) || origin === undefined || !EXPLORER_PAGE_ORIGINS.includes(origin)) {
		throw refuse();
	}
}
