// @vitest-environment jsdom
/**
 * Memory explorer, Ops #1236 (Shine 2026-12-02: "Why do we need owner keys in local environments remove all of them",
 * "Remove the locks already put in place"): the Memory tab opens straight to the notes with no sign-in, and a change
 * is saved with no passkey prompt and no Passkeys button. Server faked.
 */

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemoryExplorerPage } from "../../web/src/components/MemoryExplorerPage.js";
import { byRole, click, flush, maybeByRole, oneByRole, text, typeInto } from "./memory-explorer/explorer-dom.js";

const SHARED = "viking://user/default/memories";
const NOTE = `${SHARED}/preferences/ui_ux_design.md`;
const AT = "2026-11-14T01:21:00.000Z";
const KINDS = { rule: 1, case: 0, fact: 0, event: 0, document: 0, other: 0 };

const READS: Record<string, unknown> = {
	"GET /overview": {
		health_state: "healthy",
		observer: { checked_at: AT, last_commit_at: AT, last_reachable_at: AT },
	},
	"GET /tree/roots": {
		checked_at: AT,
		health_state: "healthy",
		notes_total: 1,
		unread_count: 0,
		roots_partial: false,
		roots: [{ uri: SHARED, group: "shared", role: null, read: true, notes: 1, folders: 1, kinds: KINDS }],
		recent: [{ uri: NOTE, root: SHARED, kind: "rule", size: 120, mod_time: AT, locked: false }],
	},
	"GET /audit": { panel_updated_at: AT, health_state: "healthy", stale_badge: null, events: [] },
	"GET /note": {
		uri: NOTE,
		root: SHARED,
		kind: "rule",
		is_folder: false,
		size: 120,
		mod_time: AT,
		level: "full",
		text: "Body 16 px or more.",
		text_reason: null,
		text_of: NOTE,
		last_write: null,
	},
};

/** The server after #1236: reads and writes answer with no owner check. */
function fakeServer() {
	const state = { saved: null as string | null };
	const sent: string[] = [];
	const fetch = vi.fn(async (input: string, init: RequestInit = {}) => {
		const path = input.replace(/^.*\/api\/openviking/, "").replace(/\?.*$/, "");
		const key = `${init.method ?? "GET"} ${path}`;
		sent.push(key);
		const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
		if (key === "PUT /note") {
			state.saved = JSON.parse(init.body as string).content;
			return answer(200, {
				operation_id: "op-1",
				uri: NOTE,
				changed: true,
				mod_time: AT,
				undo_until: AT,
				before_sha256: "a",
				after_sha256: "b",
				audit_recorded: true,
			});
		}
		return key in READS ? answer(200, READS[key]) : answer(404, { error: { code: "NOT_FOUND" } });
	});
	return { fetch, sent, state };
}

let mounted: { container: HTMLElement; root: Root } | null = null;
afterEach(() => {
	if (mounted) {
		const { root, container } = mounted;
		act(() => root.unmount());
		container.remove();
	}
	mounted = null;
	sessionStorage.clear();
});

async function mountPage(server: ReturnType<typeof fakeServer>): Promise<HTMLElement> {
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	mounted = { container, root };
	await act(async () => root.render(createElement(MemoryExplorerPage, { active: true, fetch: server.fetch })));
	await flush();
	return container;
}

const dialog = () => byRole(document.body, "dialog")[0] ?? null;
const noteButton = (page: HTMLElement) =>
	byRole(page, "button").find((b) => b.getAttribute("data-note") === NOTE) as HTMLElement;

describe("Memory opens and changes with no lock (Ops #1236)", () => {
	it("shows the notes straight away: no sign-in, no Passkeys button, no owner call", async () => {
		const server = fakeServer();
		const page = await mountPage(server);
		expect(dialog()).toBeNull();
		expect(noteButton(page)).toBeTruthy();
		expect(text(page)).not.toMatch(/Sign in|sign in|Sign out|passkey/i);
		expect(maybeByRole(page, "button", "Passkeys")).toBeNull();
		await click(noteButton(page));
		expect(text(page)).toContain("Body 16 px or more.");
		expect(server.sent.some((k) => k.includes("/owner/"))).toBe(false);
	});

	it("Save writes the edit after the named confirm, with no passkey prompt", async () => {
		const server = fakeServer();
		const page = await mountPage(server);
		await click(noteButton(page));
		await click(oneByRole(page, "button", "Edit"));
		await typeInto(oneByRole(page, "textbox", /^Full text of /) as HTMLTextAreaElement, "Body 18 px.");
		await click(oneByRole(page, "button", "Save changes"));
		await click(oneByRole(dialog() as HTMLElement, "button", "Save"));
		await flush();
		expect(server.state.saved).toBe("Body 18 px.");
		expect(dialog()).toBeNull();
		expect(server.sent.filter((k) => k.includes("/owner/"))).toEqual([]);
	});
});
