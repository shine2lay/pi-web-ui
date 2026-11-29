/* not-you-notices E2E (Ops; no tokens: the seeded chat has no live turn).
 *
 * The owner, 2026-11-28 (Ops home): "all the queue messages that does not come from should not show "You"
 * or look like my message `[Scheduled task OV follow-up`" and "this plugin terminal-bash-done also should
 * be collapsed, i dont care for it".
 *
 * A seeded chat holds: the owner's own message, a scheduled wake-up, a queue task's plan (it stays open),
 * a queue card (folded by queue-fold), a "(System: …)" notice sent as a user message and a
 * terminal-bash-done note. The quiet switches are turned off so the scheduled wake-up shows in full.
 * Checks:
 *  1. The owner's message reads "You" in the owner's bubble (msg-user).
 *  2. The app's messages read their source ("Scheduled task", "Queue", "System") and use the plain note
 *     look (msg-machine, no msg-user bubble).
 *  3. The terminal-bash-done note is one closed row; clicking it opens it.
 *  4. No line of the seeded transcript changed, and the page logged no error.
 * Screenshots (@2x, dark) with NOTICE_SHOT=<dir> NOTICE_TAG=<before|after>: <tag>-1440.png, <tag>-390.png.
 * Usage: npm run build && node tests/not-you-notices-test.mjs
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium } from "playwright-core";
import { CHROME_PATH } from "./lib/chrome.mjs";
import { ownServer } from "./lib/own-server.mjs";

const SHOTS = process.env.NOTICE_SHOT || "";
const TAG = process.env.NOTICE_TAG || "shot";

let failures = 0;
function check(name, ok, detail = "") {
	console.log(`${ok ? "PASS" : "FAIL"} ${name}${!ok && detail ? ` (${detail})` : ""}`);
	if (!ok) failures += 1;
}
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
async function waitFor(fn, timeout = 15_000, step = 100) {
	const started = Date.now();
	while (Date.now() - started < timeout) {
		try {
			const v = await fn();
			if (v) return v;
		} catch {
			/* not yet */
		}
		await sleep(step);
	}
	return null;
}

// ---- the seeded chat -------------------------------------------------------------------------------------
const NOW = Date.now() - 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
let seq = 0;
let clock = NOW;
const eid = () => `e${(++seq).toString(16).padStart(7, "0")}`;
const tick = () => (clock += 1000);
const msg = (message) => {
	const ts = tick();
	return { type: "message", id: eid(), timestamp: iso(ts), message: { ...message, timestamp: ts } };
};
const user = (text) => msg({ role: "user", content: [{ type: "text", text }] });
const assistant = (text) =>
	msg({
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "mock",
		model: "mock-model",
		usage,
		stopReason: "stop",
	});
const custom = (customType, text) => {
	const ts = tick();
	return {
		type: "custom_message",
		customType,
		content: [{ type: "text", text }],
		display: true,
		id: eid(),
		timestamp: iso(ts),
	};
};

const OWNER = "OWNER-TEXT: please keep an eye on the deploy log today.";
const SCHEDULED = "[Scheduled task OV follow-up] SCHEDULED-TEXT: check the OpenViking queue and report.";
const PLAN =
	"[Queue] Task #1: Tidy the notes\n\nThe user planned this task with you and approved the plan.\n\nQUEUE-PLAN-TEXT: tidy the notes folder.";
const CARD = "[Queue] Task #2 (Fix the link) is on hold: QUEUE-CARD-TEXT waiting on ops.";
const SYSTEM =
	"(System: the command you ran in the background in terminal t1 has finished (exit code 0): SYSTEM-TEXT npm test)";
const TERMINAL =
	"(System: the command you ran in the background in terminal t2 has finished (exit code 0): npm run build\nLast output:\nTERMINAL-DONE-OUTPUT built in 3s)";

let chatFile = "";
function seed({ agentDir, workdir }) {
	const sessionsDir = join(agentDir, "sessions", `--${workdir.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`);
	mkdirSync(sessionsDir, { recursive: true });
	const sid = "01a0f096-0000-7000-8000-0000000a1111";
	chatFile = join(sessionsDir, `2026-11-28T10-00-00-000Z_${sid}.jsonl`);
	const lines = [
		user(OWNER),
		assistant("OWNER-ANSWER: will do."),
		user(SCHEDULED),
		assistant("SCHEDULED-ANSWER: nothing waiting."),
		user(PLAN),
		assistant("PLAN-ANSWER: starting task #1."),
		user(CARD),
		assistant("CARD-ANSWER: noted."),
		user(SYSTEM),
		assistant("SYSTEM-ANSWER: tests passed."),
		// As the app writes it: after the turn ended, starting no turn of its own.
		custom("terminal-bash-done", TERMINAL),
	];
	let parent = null;
	const chained = lines.map((l) => {
		const out = { ...l, parentId: parent };
		parent = l.id;
		return out;
	});
	const head = { type: "session", version: 3, id: sid, timestamp: iso(NOW - 1000), cwd: workdir };
	writeFileSync(chatFile, `${[head, ...chained].map((l) => JSON.stringify(l)).join("\n")}\n`);
}

const srv = await ownServer({
	name: "not-you-notices",
	verbose: !!process.env.NOTICE_DEBUG,
	mock: async ({ sideRequest }) => (sideRequest ? "Chat" : "LIVE-REPLY"),
	prepare: seed,
});
const before = sha(chatFile);
const beforeText = readFileSync(chatFile, "utf8");

// ---- the browser -----------------------------------------------------------------------------------------
const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
const pageErrors = [];
async function openPage({ width, height, phone = false }) {
	const context = await browser.newContext({
		viewport: { width, height },
		deviceScaleFactor: 2,
		isMobile: phone,
		hasTouch: phone,
		locale: "en-US",
	});
	await context.addInitScript(() => {
		localStorage.setItem("pi-web-ui:lang", "en");
		localStorage.removeItem("pi-web-ui:theme");
		const Orig = window.WebSocket;
		window.WebSocket = class extends Orig {
			constructor(...a) {
				super(...a);
				window.__ws = this;
			}
		};
	});
	const page = await context.newPage();
	page.on("pageerror", (e) => pageErrors.push(String(e)));
	page.on("console", (m) => {
		if (m.type() === "error" && !/favicon|Failed to load resource/i.test(m.text())) pageErrors.push(m.text());
	});
	await page.goto(`${srv.http}/?chat=${encodeURIComponent(chatFile)}`);
	await page.waitForSelector(".messages .msg", { timeout: 30_000 });
	await page.evaluate(() => document.fonts?.ready);
	return { context, page };
}
/** Every full message and folded row in the list, top to bottom: its classes, header label and text. */
const rows = (page) =>
	page.evaluate(() =>
		[...document.querySelectorAll(".messages .msg[data-msg-id], .messages .msg-collapsed[data-msg-id]")].map((e) => ({
			cls: e.className,
			label: (e.querySelector(".msg-role, .msg-collapsed-role")?.textContent ?? "").trim(),
			text: e.textContent ?? "",
		})),
	);
const rowWith = (list, marker) => list.find((r) => r.text.includes(marker));

for (const [tag, opts] of [
	// Tall enough that one screenshot holds the whole seeded chat.
	["1440", { width: 1440, height: 1700 }],
	["390", { width: 390, height: 2400, phone: true }],
]) {
	const { context, page } = await openPage(opts);
	// The quiet switches off: the scheduled wake-up shows in full, not as a quiet row.
	await page.evaluate(() =>
		window.__ws.send(
			JSON.stringify({
				type: "set_settings",
				quietQueueWakes: false,
				quietStallPokes: false,
				quietScheduledWakes: false,
			}),
		),
	);
	const list = await waitFor(async () => {
		const l = await rows(page);
		return rowWith(l, "SCHEDULED-TEXT") && rowWith(l, "SYSTEM-TEXT") ? l : null;
	});
	check(`${tag}: the seeded messages show`, !!list);
	const owner = rowWith(list ?? [], "OWNER-TEXT");
	check(
		`${tag}: the owner's message reads You in the owner's bubble`,
		owner?.label === "You" && /\bmsg-user\b/.test(owner.cls) && !/msg-machine/.test(owner.cls),
		JSON.stringify(owner && { cls: owner.cls, label: owner.label }),
	);
	for (const [marker, label] of [
		["SCHEDULED-TEXT", "Scheduled task"],
		["QUEUE-PLAN-TEXT", "Queue"],
		["SYSTEM-TEXT", "System"],
	]) {
		const r = rowWith(list ?? [], marker);
		check(
			`${tag}: ${marker} reads "${label}" as a plain note, not You`,
			r?.label === label && /\bmsg-machine\b/.test(r.cls) && !/\bmsg-user\b/.test(r.cls),
			JSON.stringify(r && { cls: r.cls, label: r.label }),
		);
	}
	const card = rowWith(list ?? [], "QUEUE-CARD-TEXT");
	check(`${tag}: the queue card stays one folded Queue row`, !!card && /msg-collapsed/.test(card.cls), card?.cls);
	const done = await page.$(".messages .msg-collapsed[data-terminal-done]");
	const shownText = (await page.textContent(".messages")) ?? "";
	check(`${tag}: the terminal-bash-done note is one closed row`, !!done && !shownText.includes("TERMINAL-DONE-OUTPUT"));
	if (SHOTS) {
		mkdirSync(SHOTS, { recursive: true });
		await page.evaluate(() => {
			const el = [...document.querySelectorAll(".messages .msg")].find((e) => e.textContent?.includes("OWNER-TEXT"));
			el?.scrollIntoView({ block: "start" });
		});
		await sleep(400);
		await page.screenshot({ path: join(SHOTS, `${TAG}-${tag}.png`) });
	}
	if (done) {
		await done.click();
		const opened = await waitFor(async () =>
			((await page.textContent(".messages")) ?? "").includes("TERMINAL-DONE-OUTPUT"),
		);
		check(`${tag}: clicking the terminal-bash-done row opens it`, !!opened);
	}
	await context.close();
}

await browser.close();
{
	const now = readFileSync(chatFile, "utf8");
	const added = now.startsWith(beforeText) ? now.slice(beforeText.length).split("\n").filter(Boolean) : null;
	const odd = added?.filter((l) => !/^\{"type":"(thinking_level_change|model_change)"/.test(l)) ?? ["changed"];
	check("no line of the seeded transcript changed", sha(chatFile) === before || odd.length === 0, odd[0]);
}
check("the page logged no error", pageErrors.length === 0, pageErrors.slice(0, 3).join(" | "));
await srv.stop();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
