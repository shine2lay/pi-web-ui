/**
 * Ops #1236 (Shine 2026-12-02: "Why do we need owner keys in local environments remove all of them", then "Remove the
 * locks already put in place"): the Memory Explorer has no owner lock. With the routes as the server mounts them (no
 * gate to inject), every read and every write answers with no session, no cookie and no passkey assertion. What stays:
 * the address check (a `Host` or `Origin` whose host ends in "." never passes, rm-638da86a), the exact write Origin
 * allowlist, the setup-file lock and write validation. The passkey routes are gone.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { registerOpenVikingRoutes } from "../../server/openviking/index.js";
import { daemon } from "./openviking-daemon-fake.js";

const NOTE = "viking://user/default/memories/preferences/backend_code.md";
const PAGE = "https://pi.wai2shine.com";

interface Reply {
	status: number;
	body: any;
}

let stop: (() => Promise<void>) | null = null;
afterEach(async () => {
	await stop?.();
	stop = null;
});

/** The OpenViking routes as server/route-modules.ts mounts them, over the daemon fake (never `:1933`). */
async function start() {
	const fake = daemon("up", { explorer: true });
	const stateDir = mkdtempSync(join(tmpdir(), "ov-explorer-open-"));
	const app = express();
	app.use(express.json({ limit: "10mb" }));
	registerOpenVikingRoutes(app, { stateDir, fetchImpl: fake.fetchImpl, now: fake.clock.now });
	const server: Server = createServer(app);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	stop = async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		rmSync(stateDir, { recursive: true, force: true });
	};
	/** node:http, so the test sends the exact `Host` and `Origin` a browser would. */
	const call = (
		method: string,
		path: string,
		opts: { body?: unknown; origin?: string; host?: string } = {},
	): Promise<Reply> =>
		new Promise((resolve, reject) => {
			const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
			const headers: Record<string, string> = { host: opts.host ?? `127.0.0.1:${port}` };
			if (opts.origin) headers.origin = opts.origin;
			if (body) headers["content-type"] = "application/json";
			const req = httpRequest(`http://127.0.0.1:${port}${path}`, { method, headers }, (res) => {
				const chunks: Buffer[] = [];
				res.on("data", (c: Buffer) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let parsed: unknown = text;
					try {
						parsed = text === "" ? null : JSON.parse(text);
					} catch {
						/* an HTML 404 stays text */
					}
					resolve({ status: res.statusCode ?? 0, body: parsed });
				});
			});
			req.on("error", reject);
			req.end(body);
		});
	const modTime = (uri: string) =>
		new Date(Math.floor((fake.store.nodes.get(uri)?.modTimeMs ?? NaN) / 1000) * 1000).toISOString();
	return { fake, call, modTime };
}

describe("no owner lock: reads and writes need no passkey (Ops #1236)", () => {
	it("every read route answers 200 with no session", async () => {
		const x = await start();
		expect((await x.call("GET", "/api/openviking/tree/roots")).status).toBe(200);
		expect((await x.call("GET", `/api/openviking/tree?uri=${encodeURIComponent("viking://resources")}`)).status).toBe(
			200,
		);
		const note = await x.call("GET", `/api/openviking/note?uri=${encodeURIComponent(NOTE)}&level=full`, {
			origin: PAGE,
		});
		expect([note.status, note.body.text]).toEqual([200, "Money in integer minor units.\n"]);
		const search = await x.call("POST", "/api/openviking/search", {
			body: { mode: "exact", query: "money", roots: ["viking://user/default/memories"] },
			origin: PAGE,
		});
		expect(search.status).toBe(200);
	});

	it("an edit from the page with no passkey assertion: 200, written, recorded; its undo: 200", async () => {
		const x = await start();
		const edit = await x.call("PUT", "/api/openviking/note", {
			body: { uri: NOTE, content: "Money in cents.\n", opened_mod_time: x.modTime(NOTE) },
			origin: PAGE,
		});
		expect(edit.status).toBe(200);
		expect(x.fake.store.nodes.get(NOTE)?.content).toBe("Money in cents.\n");
		const undo = await x.call("POST", "/api/openviking/undo", {
			body: { operation_id: edit.body.operation_id },
			origin: PAGE,
		});
		expect([undo.status, undo.body.state]).toEqual([200, "undone"]);
		const audit = await x.call("GET", "/api/openviking/audit?owner_only=true");
		expect(audit.status).toBe(200);
		expect(audit.body.events.map((e: any) => e.action)).toEqual(["owner_edit"]);
	});

	it("a delete from the page with no passkey assertion: 202 held; undo cancels it", async () => {
		const x = await start();
		const del = await x.call("DELETE", `/api/openviking/note?uri=${encodeURIComponent(NOTE)}`, { origin: PAGE });
		expect([del.status, del.body.state]).toEqual([202, "pending"]);
		const undo = await x.call("POST", "/api/openviking/undo", {
			body: { operation_id: del.body.operation_id },
			origin: PAGE,
		});
		expect([undo.status, undo.body.state]).toEqual([200, "cancelled"]);
	});

	it("a write whose Origin is another site's: 403, nothing written", async () => {
		const x = await start();
		const edit = await x.call("PUT", "/api/openviking/note", {
			body: { uri: NOTE, content: "pwned\n", opened_mod_time: x.modTime(NOTE) },
			origin: "https://evil.example",
		});
		expect([edit.status, edit.body.error.code]).toEqual([403, "ORIGIN_REFUSED"]);
		expect(x.fake.store.nodes.get(NOTE)?.content).toBe("Money in integer minor units.\n");
	});

	it("a Host or Origin ending in a dot never passes, on a read or a write (rm-638da86a)", async () => {
		const x = await start();
		const read = await x.call("GET", "/api/openviking/tree/roots", { host: "pi.wai2shine.com." });
		expect([read.status, read.body.error.code]).toEqual([403, "ORIGIN_REFUSED"]);
		const dotted = await x.call("GET", "/api/openviking/tree/roots", { origin: "https://pi.wai2shine.com." });
		expect(dotted.status).toBe(403);
		const write = await x.call("DELETE", `/api/openviking/note?uri=${encodeURIComponent(NOTE)}`, {
			origin: "https://pi.wai2shine.com.",
		});
		expect(write.status).toBe(403);
		expect(x.fake.calls).toEqual([]);
	});

	it("the passkey routes are gone", async () => {
		const x = await start();
		for (const [method, path] of [
			["GET", "/api/openviking/owner/passkeys"],
			["POST", "/api/openviking/owner/passkey/code"],
			["POST", "/api/openviking/owner/write/options"],
		] as const) {
			expect((await x.call(method, path, { origin: PAGE })).status).toBe(404);
		}
	});
});
