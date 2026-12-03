/**
 * Telegram answers (telegram-answers patch).
 *
 * Sends you, on Telegram, everything a chat is waiting on you for: questions with their choices,
 * add-on pop-ups, permission prompts, and queued tasks that need you. Tap a button (or reply to
 * the message to type an answer) and the chat gets the answer exactly as if you had answered in
 * the browser. Whichever place answers first wins; the other one updates.
 *
 * - Reads its own bot's messages by long polling: outgoing connections only, no webhook.
 * - Only the owner's private chat counts (setting "ownerId"); everyone else is ignored.
 * - The bot token lives only in this plugin's encrypted settings; errors never show it.
 *
 * The host uses the default export; the tests use the named exports.
 */

import {
	GONE_IDENTITY_TTL_MS,
	TELEGRAM_DELETE_MAX_AGE_MS,
	askScope,
	isChatCloseGone,
	questionIdentity,
	questionIdentityHash,
	renderSignature,
	stuckTask,
} from "./question-identity.mjs";
import { piWorksClient, ticketChannel, ticketJournal } from "./piworks-tickets.mjs";
import { webOnlyNotice } from "./web-only.mjs";

export {
	GONE_IDENTITY_TTL_MS,
	TELEGRAM_DELETE_MAX_AGE_MS,
	askScope,
	isChatCloseGone,
	questionIdentity,
	questionIdentityHash,
	renderSignature,
	stuckTask,
};

export const PLUGIN_ID = "telegram";
export const API_BASE_DEFAULT = "https://api.telegram.org";
/** Tests (and only tests) point the plugin at a fake Telegram with this. */
export const API_BASE_ENV = "PI_WEB_TELEGRAM_API_BASE";

// Short enough that a connection that died quietly is noticed within half a minute.
const POLL_TIMEOUT_S = 25;
const POLL_FETCH_TIMEOUT_MS = 35_000;
const CALL_TIMEOUT_MS = 10_000;
/** Telegram allows 4096 characters; stay a little under. */
export const TEXT_BUDGET = 3900;
const LABEL_MAX = 60;
const MAX_OPTIONS = 90;
const RESYNC_MS = 60_000;
/** A call Telegram fumbled (a 5xx, a dropped connection, no answer in time) is tried again after these. */
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;

const KIND_ICON = {
	question: "\u2753",
	dialog: "\u{1F4AC}",
	approval: "\u{1F510}",
	stuck: "\u{1F4CC}",
};

// ---------------------------------------------------------------------------
// Small text helpers
// ---------------------------------------------------------------------------

export function escapeHtml(s) {
	return String(s ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

/** Cut to at most `max` characters, ending with "…" when something was cut (never half an emoji). */
export function cut(s, max) {
	const t = String(s ?? "");
	if (t.length <= max) return t;
	let end = Math.max(0, max - 1);
	if (end > 0 && /[\uD800-\uDBFF]/.test(t[end - 1])) end--;
	return `${t.slice(0, end).trimEnd()}\u2026`;
}

/** One line, at most `max` characters. */
const oneLine = (s, max) =>
	cut(
		String(s ?? "")
			.replace(/\s+/g, " ")
			.trim(),
		max,
	);

/** Like cut, at the end of a word when there's one near. */
export function cutWords(s, max) {
	const t = String(s ?? "");
	if (t.length <= max) return t;
	const space = t.lastIndexOf(" ", max - 1);
	return space > max * 0.6 ? `${t.slice(0, space).replace(/[\s,;:.\-\u2013\u2014]+$/, "")}\u2026` : cut(t, max);
}

/** How long Telegram counts our own HTML (tags don't count, entities count as one). */
export function visibleLength(html) {
	return String(html ?? "")
		.replace(/<[^>]*>/g, "")
		.replace(/&(amp|lt|gt|quot);/g, "_").length;
}

function shortPath(p) {
	const home = process.env.HOME;
	const s = String(p ?? "");
	return home && (s === home || s.startsWith(`${home}/`)) ? `~${s.slice(home.length)}` : s;
}

/** The web app link that opens one chat (`?chat=<saved chat file>`), or null. */
export function chatLink(webAppAddress, sessionFile) {
	if (!webAppAddress || !sessionFile) return null;
	try {
		const url = new URL(String(webAppAddress));
		if (url.protocol !== "https:" && url.protocol !== "http:") return null;
		url.searchParams.set("chat", String(sessionFile));
		return url.toString();
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// A chat's text (markdown, and some HTML) as Telegram HTML
// ---------------------------------------------------------------------------

/** Inline code, a command or a JSON blob longer than this goes in a collapsed quote. */
export const QUOTE_OVER = 80;
/** A code block longer than this goes in a collapsed quote too. */
const PRE_MAX_CHARS = 600;
const PRE_MAX_LINES = 12;

// While a text is converted, its formatting is carried by characters from Unicode's private use
// area. Every such character is removed from the text first, so nothing in a text can pass for one.
const PRIVATE = /[\uE000-\uF8FF]/g;
const OPEN = { b: "\uE000", i: "\uE001", u: "\uE002", s: "\uE003" };
const CLOSE = { b: "\uE004", i: "\uE005", u: "\uE006", s: "\uE007" };
const LINK_END = "\uE008";
const MARKS = /[\uE000-\uE008]/g;
const MARK_OF = new Map([
	...Object.entries(OPEN).map(([tag, c]) => [c, { open: tag }]),
	...Object.entries(CLOSE).map(([tag, c]) => [c, { close: tag }]),
	[LINK_END, { close: "a" }],
]);
/** REF + n + REF_END stands for the n-th saved piece: code, a code block, a link, a URL, an escaped character. */
const REF = "\uE00A";
const REF_END = "\uE00B";
const REF_RE = /\uE00A(\d+)\uE00B/g;
const TOKEN_RE = /\uE00A(\d+)\uE00B|[\uE000-\uE008]/g;

const ENTITIES = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: "\u00A0",
	ndash: "\u2013",
	mdash: "\u2014",
	hellip: "\u2026",
	lsquo: "\u2018",
	rsquo: "\u2019",
	ldquo: "\u201C",
	rdquo: "\u201D",
	laquo: "\u00AB",
	raquo: "\u00BB",
	bull: "\u2022",
	middot: "\u00B7",
	times: "\u00D7",
	larr: "\u2190",
	rarr: "\u2192",
	copy: "\u00A9",
	reg: "\u00AE",
	trade: "\u2122",
	deg: "\u00B0",
	euro: "\u20AC",
};

/** &amp;, &#39;, &mdash;\u2026 as the characters they stand for (unknown ones stay as they are). */
export function decodeEntities(s) {
	return String(s ?? "").replace(/&(#[0-9]{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g, (all, e) => {
		if (e[0] !== "#") return ENTITIES[e.toLowerCase()] ?? all;
		const cp = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
		const ok =
			(cp === 9 || cp === 10 || (cp >= 32 && (cp < 0x7f || cp >= 0xa0))) &&
			cp <= 0x10ffff &&
			!(cp >= 0xd800 && cp <= 0xdfff) &&
			!(cp >= 0xe000 && cp <= 0xf8ff);
		return ok ? String.fromCodePoint(cp) : all;
	});
}

/** A link Telegram opens: web, tg: or mailto: (anything else is left out, its text kept). */
function safeHref(href) {
	const h = decodeEntities(href ?? "").trim();
	return h.length <= 2048 && /^(https?:\/\/|tg:\/\/|mailto:)[^\s<>"]+$/i.test(h) ? h : "";
}

const restoreSrc = (s, saved) => String(s).replace(REF_RE, (_, n) => saved[Number(n)]?.src ?? "");
const restorePlain = (s, saved) =>
	String(s)
		.replace(REF_RE, (_, n) => {
			const item = saved[Number(n)];
			return item && item.kind !== "link" ? item.text : "";
		})
		.replace(MARKS, "");

/** ``` and ~~~ blocks, saved whole (a block that never closes runs to the end). */
function saveFences(t, keep) {
	const lines = t.split("\n");
	const out = [];
	for (let i = 0; i < lines.length; i++) {
		const m = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(lines[i]);
		if (!m || (m[1][0] === "`" && m[2].includes("`"))) {
			out.push(lines[i]);
			continue;
		}
		const close = new RegExp(`^ {0,3}${m[1][0]}{${m[1].length},}\\s*$`);
		let j = i + 1;
		while (j < lines.length && !close.test(lines[j])) j++;
		const text = lines.slice(i + 1, j).join("\n");
		out.push(keep({ kind: "pre", text, src: lines.slice(i, j + 1).join("\n") }));
		i = j;
	}
	return out.join("\n");
}

/** `code` on one line (a run of n backticks closes with n backticks). */
function saveCodeSpans(t, keep, saved) {
	return t.replace(/(`+)([^`\n]|[^`\n][^\n]*?[^`\n])\1(?!`)/g, (src, _ticks, body) => {
		const inner = /^ .*\S.* $/.test(body) ? body.slice(1, -1) : body;
		return keep({ kind: "code", text: restoreSrc(inner, saved), src });
	});
}

/** HTML <pre> and <code>: their text, exactly. */
function saveHtmlLiterals(t, keep, saved) {
	const inner = (s) => decodeEntities(restoreSrc(s, saved).replace(/<\/?[a-zA-Z][^<>]*>/g, ""));
	return t
		.replace(
			/<pre\b[^<>]*>([\s\S]*?)<\/pre\s*>/gi,
			(src, body) => `\n${keep({ kind: "pre", text: inner(body).replace(/^\n+|\n+$/g, ""), src })}\n`,
		)
		.replace(/<code\b[^<>]*>([\s\S]*?)<\/code\s*>/gi, (src, body) => keep({ kind: "code", text: inner(body), src }));
}

// The HTML a chat may write. Any other <name> ("<sha>", "<folder>") is just text.
const HTML_TAGS = new Set(
	(
		"a b blockquote br code del div em h1 h2 h3 h4 h5 h6 hr i img li ol p pre s span strong table tbody td th " +
		"thead tr u ul"
	).split(" "),
);
// These could be a placeholder too ("<label>", "<time>"): they count as HTML only with attributes,
// or when the text also closes them.
const MAYBE_HTML_TAGS = new Set(
	(
		"abbr address article aside big body button caption center cite col colgroup dd details dfn dl dt figcaption " +
		"figure font footer form head header html iframe input ins kbd label main mark nav noscript option q samp " +
		"script section select small strike style sub summary sup svg tfoot textarea time title tt var wbr"
	).split(" "),
);
const HTML_TAG = /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:[\s/][^<>]*)?)>/g;

function attrOf(attrs, name) {
	const m = new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, "i").exec(attrs ?? "");
	return m ? (m[1] ?? m[2] ?? m[3] ?? "") : "";
}

/** HTML tags become formatting marks, line breaks and list items; any other tag is dropped, its text kept. */
function htmlToMarks(t, keep) {
	const lists = [];
	const src = t.replace(/<!--[\s\S]*?(?:-->|$)/g, "");
	const closed = new Set([...src.matchAll(/<\/([a-zA-Z][a-zA-Z0-9]*)\s*>/g)].map((m) => m[1].toLowerCase()));
	const opened = new Set([...src.matchAll(/<([a-zA-Z][a-zA-Z0-9]*)[\s/>]/g)].map((m) => m[1].toLowerCase()));
	const isHtml = (name, attrs) =>
		HTML_TAGS.has(name) ||
		(MAYBE_HTML_TAGS.has(name) && (/[^\s/]/.test(attrs) || (opened.has(name) && closed.has(name))));
	const out = src.replace(HTML_TAG, (all, slash, rawName, attrs) => {
		const name = rawName.toLowerCase();
		if (!isHtml(name, attrs)) return all;
		const close = slash === "/";
		switch (name) {
			case "b":
			case "strong":
				return close ? CLOSE.b : OPEN.b;
			case "i":
			case "em":
			case "cite":
			case "dfn":
			case "var":
				return close ? CLOSE.i : OPEN.i;
			case "u":
			case "ins":
				return close ? CLOSE.u : OPEN.u;
			case "s":
			case "strike":
			case "del":
				return close ? CLOSE.s : OPEN.s;
			case "a": {
				if (close) return LINK_END;
				const href = safeHref(attrOf(attrs, "href"));
				return href ? keep({ kind: "link", href, src: "" }) : "";
			}
			case "br":
				return "\n";
			case "p":
				return "\n\n";
			case "h1":
			case "h2":
			case "h3":
			case "h4":
			case "h5":
			case "h6":
				return close ? "\n\n" : "\n\n# ";
			case "ul":
			case "ol":
				if (close) lists.pop();
				else lists.push({ ordered: name === "ol", n: 0 });
				return "\n";
			case "li": {
				if (close) return "";
				const list = lists[lists.length - 1];
				const pad = "  ".repeat(Math.max(0, lists.length - 1));
				return list?.ordered ? `\n${pad}${++list.n}. ` : `\n${pad}- `;
			}
			case "hr":
				return "\n\n---\n\n";
			case "tr":
				return close ? "\n" : "\n|";
			case "td":
			case "th":
				return close ? " |" : " ";
			case "img":
				return attrOf(attrs, "alt");
			case "address":
			case "article":
			case "aside":
			case "blockquote":
			case "body":
			case "caption":
			case "center":
			case "dd":
			case "details":
			case "div":
			case "dl":
			case "dt":
			case "figcaption":
			case "figure":
			case "footer":
			case "head":
			case "header":
			case "html":
			case "main":
			case "nav":
			case "section":
			case "summary":
			case "table":
			case "tbody":
			case "tfoot":
			case "thead":
				return "\n";
			default:
				return "";
		}
	});
	return decodeEntities(out);
}

/** [text](url) links, <url> autolinks and bare URLs (which Telegram links by itself). */
function saveLinks(t, keep, saved) {
	return t
		.replace(
			/(!?)\[([^[\]\n]*)\]\(\s*<?([^\s<>()]*(?:\([^\s<>()]*\)[^\s<>()]*)*)>?(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g,
			(src, bang, text, url) => {
				if (bang) return text; // a picture: its description
				const href = safeHref(restorePlain(url, saved));
				if (!href) return text;
				const shown = text.trim() ? text : keep({ kind: "url", text: href, src: href });
				return `${keep({ kind: "link", href, src: "" })}${shown}${LINK_END}`;
			},
		)
		.replace(/<((?:https?|tg):\/\/[^\s<>]+|mailto:[^\s<>]+)>/gi, (src, url) => keep({ kind: "url", text: url, src }))
		.replace(/\bhttps?:\/\/[^\s<>"'`\uE000-\uF8FF]*[^\s<>"'`.,;:!?)\]}*_~\uE000-\uF8FF]/gi, (src) =>
			keep({ kind: "url", text: src, src }),
		);
}

const LETTER = "\\p{L}\\p{N}_";
const EMPHASIS = [
	[/\*\*(?=[^\s*])([^\n]*?[^\s*])\*\*/gu, "b", false],
	[new RegExp(`(^|[^${LETTER}])__(?=[^\\s_])([^\\n]*?[^\\s_])__(?![${LETTER}])`, "gu"), "b", true],
	[/~~(?=[^\s~])([^\n]*?[^\s~])~~/gu, "s", false],
	[new RegExp(`(^|[^${LETTER}*])\\*(?=[^\\s*])([^\\n]*?[^\\s*])\\*(?![${LETTER}*])`, "gu"), "i", true],
	[new RegExp(`(^|[^${LETTER}])_(?=[^\\s_])([^\\n]*?[^\\s_])_(?![${LETTER}])`, "gu"), "i", true],
];

/** **bold**, __bold__, *italic*, _italic_ and ~~struck~~ as marks (an _ inside a word stays an _). */
function emphasis(s) {
	let t = s;
	for (const [re, tag, lead] of EMPHASIS) {
		t = t.replace(re, (...m) =>
			lead ? `${m[1]}${OPEN[tag]}${m[2]}${CLOSE[tag]}` : `${OPEN[tag]}${m[1]}${CLOSE[tag]}`,
		);
	}
	return t;
}

const plainOf = (s, saved) => restorePlain(emphasis(s), saved);

/** Empty tags go, and a tag closed and opened again right away is one tag. */
function tidy(html) {
	let t = html;
	for (let prev = ""; prev !== t;) {
		prev = t;
		t = t
			.replace(/<(b|i|u|s)><\/\1>/g, "")
			.replace(/<a href="[^"]*"><\/a>/g, "")
			.replace(/<\/(b|i|u|s)><\1>/g, "");
	}
	return t;
}

/**
 * One line of marked-up text as HTML. Tags are opened and closed in order, so they always balance:
 * a tag closed out of turn closes the ones inside it and opens them again; one never closed is
 * closed at the end (and named in `open`, to go on in the next line). No link inside a link, no
 * formatting inside code; inline code longer than `quoteOver` becomes a collapsed quote of its own
 * (`parts`: { html } and { quote }).
 */
function inlineParts(src, saved, { outer = [], quoteOver = Infinity, carry = [] } = {}) {
	const s = emphasis(src);
	const parts = [];
	const stack = [];
	let html = "";
	const active = (tag) => outer.includes(tag) || stack.some((x) => x.tag === tag && !x.skip);
	const start = (x) => {
		html += x.tag === "a" ? `<a href="${escapeHtml(x.href)}">` : `<${x.tag}>`;
	};
	const closeAll = () => {
		for (let j = stack.length - 1; j >= 0; j--) if (!stack[j].skip) html += `</${stack[j].tag}>`;
	};
	const push = (tag, href) => {
		const x = { tag, href, skip: active(tag) };
		stack.push(x);
		if (!x.skip) start(x);
	};
	const pop = (tag) => {
		let k = stack.length - 1;
		while (k >= 0 && stack[k].tag !== tag) k--;
		if (k < 0) return;
		const above = stack.splice(k);
		for (let j = above.length - 1; j >= 0; j--) if (!above[j].skip) html += `</${above[j].tag}>`;
		for (const x of above.slice(1)) push(x.tag, x.href);
	};
	const text = (t) => {
		html += escapeHtml(String(t ?? "").replace(PRIVATE, ""));
	};
	const code = (t) => {
		const c = String(t ?? "");
		if (active("a")) return text(c);
		if (c.length > quoteOver && !outer.includes("blockquote")) {
			closeAll();
			parts.push({ html });
			parts.push({ quote: c });
			html = "";
			for (const x of stack) if (!x.skip) start(x);
			return;
		}
		if (c) html += `<code>${escapeHtml(c)}</code>`;
	};
	for (const tag of carry) push(tag);
	let last = 0;
	for (const m of s.matchAll(TOKEN_RE)) {
		text(s.slice(last, m.index));
		last = m.index + m[0].length;
		if (m[1] !== undefined) {
			const item = saved[Number(m[1])];
			if (!item) continue;
			if (item.kind === "link") push("a", item.href);
			else if (item.kind === "code" || item.kind === "pre") code(item.text);
			else text(item.text);
			continue;
		}
		const mark = MARK_OF.get(m[0]);
		if (mark?.open) push(mark.open);
		else if (mark?.close) pop(mark.close);
	}
	text(s.slice(last));
	const open = stack.filter((x) => !x.skip && x.tag !== "a").map((x) => x.tag);
	closeAll();
	parts.push({ html });
	return { parts: parts.map((p) => (p.quote === undefined ? { html: tidy(p.html) } : p)), open };
}

const quoteBlock = (text) => {
	const t = String(text ?? "").replace(/^\n+|\s+$/g, "");
	return t ? `<blockquote expandable>${escapeHtml(t)}</blockquote>` : "";
};

function preBlock(text) {
	const t = String(text ?? "").replace(/^\n+|\s+$/g, "");
	if (!t) return "";
	return t.length > PRE_MAX_CHARS || t.split("\n").length > PRE_MAX_LINES
		? quoteBlock(t)
		: `<pre>${escapeHtml(t)}</pre>`;
}

/** A command, a path or some JSON: a code block, or a collapsed quote when it's long. */
export function codeBlock(raw, quoteOver = QUOTE_OVER) {
	const t = String(raw ?? "").replace(/^\n+|\s+$/g, "");
	if (!t) return "";
	return t.length > quoteOver || t.includes("\n") ? quoteBlock(t) : `<pre>${escapeHtml(t)}</pre>`;
}

const isPipeRow = (l) => /^\s*\|.*\|\s*$/.test(l ?? "");
const isRow = (l) => (l ?? "").includes("|") && (l ?? "").trim() !== "";
const isRule = (l) => /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(l ?? "") && (l ?? "").includes("|");

/** A markdown table, as lined-up columns in a monospace block. */
function tableBlock(rows, saved) {
	const cellsOf = (r) => {
		let s = r.trim();
		if (s.startsWith("|")) s = s.slice(1);
		if (s.endsWith("|")) s = s.slice(0, -1);
		return s.split("|").map((c) => plainOf(c.trim(), saved).replace(/\s+/g, " "));
	};
	const ruled = isRule(rows[1]);
	const cells = rows.filter((r) => !isRule(r)).map(cellsOf);
	const n = Math.max(1, ...cells.map((r) => r.length));
	const width = Array.from({ length: n }, (_, k) =>
		Math.min(30, Math.max(1, ...cells.map((r) => (r[k] ?? "").length))),
	);
	const lines = cells.map((r) =>
		width
			.map((w, k) => (r[k] ?? "").padEnd(w))
			.join(" | ")
			.trimEnd(),
	);
	if (ruled && lines.length > 1) lines.splice(1, 0, width.map((w) => "-".repeat(w)).join("-+-"));
	return `<pre>${escapeHtml(lines.join("\n"))}</pre>`;
}

function isJson(s) {
	try {
		const v = JSON.parse(s);
		return v !== null && typeof v === "object";
	} catch {
		return false;
	}
}

/** Line by line: code blocks, rules, headings, tables, quotes, JSON, list items, text. */
function renderBlocks(t, saved, { quoteOver, outer }) {
	const lines = t.split("\n");
	const out = [];
	let carry = [];
	const blank = () => {
		if (out.length && out[out.length - 1] !== "") out.push("");
	};
	const emit = (prefix, content, { inner = outer, wrap = (h) => h } = {}) => {
		const r = inlineParts(content, saved, { outer: inner, quoteOver, carry });
		carry = r.open;
		let first = true;
		for (const p of r.parts) {
			if (p.quote !== undefined) {
				const q = quoteBlock(p.quote);
				if (q) out.push(q);
			} else if (p.html.trim()) out.push(wrap((first ? prefix : "") + (first ? p.html : p.html.trimStart()).trimEnd()));
			first = false;
		}
	};
	const level = (indent) => Math.min(3, Math.floor(indent.replace(/\t/g, "  ").length / 2));
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i].replace(/\s+$/, "");
		if (!line.replace(MARKS, "").trim()) {
			if (line) carry = inlineParts(line, saved, { outer, carry }).open;
			else blank();
			continue;
		}
		const ref = /^\s*\uE00A(\d+)\uE00B\s*$/.exec(line);
		if (ref && saved[Number(ref[1])]?.kind === "pre") {
			const b = preBlock(saved[Number(ref[1])].text);
			if (b) out.push(b);
			continue;
		}
		if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}$/.test(line)) {
			out.push("\u2014\u2014\u2014");
			continue;
		}
		let m = /^ {0,3}#{1,6}[ \t]+(.*?)(?:[ \t]+#+)?$/.exec(line);
		if (m) {
			// In bold (unless the whole text will be in bold already).
			emit("", m[1], outer.includes("b") ? {} : { inner: [...outer, "b"], wrap: (h) => `<b>${h}</b>` });
			continue;
		}
		if ((isPipeRow(line) && isPipeRow(lines[i + 1])) || (isRow(line) && isRule(lines[i + 1]))) {
			let j = i;
			while (j + 1 < lines.length && isRow(lines[j + 1])) j++;
			out.push(tableBlock(lines.slice(i, j + 1), saved));
			i = j;
			continue;
		}
		if (/^ {0,3}>/.test(line) && !outer.includes("blockquote")) {
			const quoted = [];
			let j = i;
			for (; j < lines.length && /^ {0,3}>/.test(lines[j]); j++) {
				const content = lines[j].replace(/^(?: {0,3}>[ \t]?)+/, "").replace(/^([-*+])[ \t]+/, "\u2022 ");
				const r = inlineParts(content, saved, { outer: [...outer, "blockquote"], carry });
				carry = r.open;
				quoted.push(r.parts.map((p) => p.html ?? "").join(""));
			}
			const inner = quoted.join("\n").replace(/^\n+|\s+$/g, "");
			if (inner) out.push(`<blockquote>${inner}</blockquote>`);
			i = j - 1;
			continue;
		}
		if (/^\s*[[{]/.test(line)) {
			let j = i;
			while (j + 1 < lines.length && lines[j + 1].trim()) j++;
			const plain = (s) => restoreSrc(s, saved).replace(MARKS, "").trim();
			const whole = plain(lines.slice(i, j + 1).join("\n"));
			const single = plain(line);
			if (whole.length > quoteOver && isJson(whole)) {
				out.push(quoteBlock(whole));
				i = j;
				continue;
			}
			if (single.length > quoteOver && isJson(single)) {
				out.push(quoteBlock(single));
				continue;
			}
		}
		m = /^([ \t]*)([-*+\u2022])[ \t]+(.*)$/.exec(line);
		if (m) {
			const depth = level(m[1]);
			let bullet = depth ? "\u25E6" : "\u2022";
			let content = m[3];
			const box = /^\[([ xX])\][ \t]+/.exec(content);
			if (box) {
				bullet = box[1] === " " ? "\u2610" : "\u2611";
				content = content.slice(box[0].length);
			}
			emit(`${"   ".repeat(depth)}${bullet} `, content);
			continue;
		}
		m = /^([ \t]*)(\d{1,9})[.)][ \t]+(.*)$/.exec(line);
		if (m) {
			emit(`${"   ".repeat(level(m[1]))}${m[2]}. `, m[3]);
			continue;
		}
		emit("", line);
	}
	while (out.length && out[out.length - 1] === "") out.pop();
	while (out.length && out[0] === "") out.shift();
	return out.join("\n");
}

/**
 * A chat's text as Telegram HTML: markdown (**bold**, *italic*, `code`, code blocks, [links](url),
 * lists, headings, quotes, tables) and common HTML (<b>, <em>, <br>, <p>, <ul>/<li>, <h1>\u2026) become
 * Telegram's own tags; any other tag is dropped and its text kept; everything else is escaped.
 * Long code and JSON go in collapsed quotes. The result only ever uses Telegram's tags (b, i, u, s,
 * code, pre, a, blockquote), always balanced and properly nested, whatever the input.
 * `outer`: tags the result will sit inside (not repeated inside it).
 * @param {unknown} src
 * @param {{ quoteOver?: number, outer?: string[] }} [options]
 * @returns {string}
 */
export function toTelegramHtml(src, { quoteOver = QUOTE_OVER, outer = [] } = {}) {
	const saved = [];
	const keep = (item) => `${REF}${saved.push(item) - 1}${REF_END}`;
	let t = String(src ?? "")
		.replace(/\r\n?/g, "\n")
		.replace(PRIVATE, "");
	t = saveFences(t, keep);
	t = t.replace(/\\([\x21-\x2F\x3A-\x40\x5B-\x60\x7B-\x7E])/g, (src, c) => keep({ kind: "char", text: c, src }));
	t = saveCodeSpans(t, keep, saved);
	t = saveHtmlLiterals(t, keep, saved);
	t = htmlToMarks(t, keep);
	t = saveLinks(t, keep, saved);
	return renderBlocks(t, saved, { quoteOver, outer });
}

/** Telegram HTML as plain text (links as "text (address)", or just their text). */
export function htmlToPlain(html, { links = true } = {}) {
	return String(html ?? "")
		.replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, (_, href, inner) => {
			const text = inner.replace(/<[^>]*>/g, "");
			return links && text !== href ? `${text} (${href})` : text;
		})
		.replace(/<[^>]*>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");
}

/** A chat's text as one line of plain text, without its markdown or HTML (for buttons and titles). */
export function plainText(src) {
	return htmlToPlain(toTelegramHtml(src, { quoteOver: Infinity }), { links: false })
		.replace(/\s+/g, " ")
		.trim();
}

// ---------------------------------------------------------------------------
// Telegram Bot API client
// ---------------------------------------------------------------------------

export class TelegramError extends Error {
	constructor(method, code, description, retryAfter = 0) {
		super(`Telegram ${method} failed${code ? ` (${code})` : ""}: ${description}`);
		this.name = "TelegramError";
		this.method = method;
		this.code = code;
		this.description = description;
		this.retryAfter = retryAfter;
	}
}

/** call(method, params, {signal, timeoutMs}) -> result. Errors never contain the token. */
export function createTelegramApi({ base = API_BASE_DEFAULT, token, fetchImpl = globalThis.fetch }) {
	const secret = String(token ?? "");
	const root = `${String(base).replace(/\/+$/, "")}/bot${secret}/`;
	const scrub = (s) =>
		secret
			? String(s ?? "")
					.split(secret)
					.join("<token>")
			: String(s ?? "");
	async function call(method, params = {}, { signal, timeoutMs = CALL_TIMEOUT_MS } = {}) {
		const ctl = new AbortController();
		const timer = setTimeout(() => ctl.abort(), timeoutMs);
		const onAbort = () => ctl.abort();
		if (signal) {
			if (signal.aborted) ctl.abort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		try {
			let res;
			try {
				res = await fetchImpl(root + method, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify(params),
					signal: ctl.signal,
				});
			} catch (err) {
				const why = ctl.signal.aborted && !signal?.aborted ? "timed out" : (err?.message ?? err);
				throw new TelegramError(method, 0, scrub(why));
			}
			let data = null;
			try {
				data = await res.json();
			} catch {
				data = null;
			}
			if (!data || data.ok !== true) {
				const code = Number(data?.error_code ?? res.status) || 0;
				throw new TelegramError(
					method,
					code,
					scrub(data?.description ?? `HTTP ${res.status}`),
					Number(data?.parameters?.retry_after) || 0,
				);
			}
			return data.result;
		} finally {
			clearTimeout(timer);
			signal?.removeEventListener?.("abort", onAbort);
		}
	}
	return { call };
}

// ---------------------------------------------------------------------------
// Which part of a question to show (mirrors the browser's question dialog)
// ---------------------------------------------------------------------------

function answerValues(a) {
	if (!a) return [];
	return [...(Array.isArray(a.selected) ? a.selected : []), ...(a.text ? [a.text] : [])].map(String);
}

/** A field shows when it depends on nothing, or on an earlier answer that matches. */
export function visibleField(ask, index, answers) {
	const f = ask?.fields?.[index];
	if (!f) return false;
	const dep = f.dependsOn;
	if (!dep || !dep.questionId) return true;
	const picked = answerValues(answers?.[dep.questionId]);
	if (!picked.length) return false;
	if (dep.value === undefined || dep.value === null) return true;
	const want = (Array.isArray(dep.value) ? dep.value : [dep.value]).map(String);
	return picked.some((v) => want.includes(v));
}

/** The choices of a field (they can depend on an earlier answer). */
export function fieldOptions(ask, index, answers) {
	const f = ask?.fields?.[index];
	if (!f) return [];
	if (f.optionsMap && f.dependsOn?.questionId) {
		for (const v of answerValues(answers?.[f.dependsOn.questionId])) {
			const list = f.optionsMap[v];
			if (Array.isArray(list) && list.length) return list.slice(0, MAX_OPTIONS);
		}
	}
	return (Array.isArray(f.options) ? f.options : []).slice(0, MAX_OPTIONS);
}

/** The first field that shows and has no answer yet, or -1 when all are answered. */
export function nextStep(ask, answers) {
	const fields = ask?.fields ?? [];
	for (let i = 0; i < fields.length; i++) {
		if (visibleField(ask, i, answers) && !answers?.[fields[i].id]) return i;
	}
	return -1;
}

/** The answers to send, in field order (only fields that show). */
export function collectAnswers(ask, answers) {
	const out = [];
	(ask?.fields ?? []).forEach((f, i) => {
		const a = answers?.[f.id];
		if (!a || !visibleField(ask, i, answers)) return;
		out.push({ id: f.id, selected: [...(a.selected ?? [])], ...(a.text ? { text: a.text } : {}) });
	});
	return out;
}

function describeAnswer(ask, index, answers) {
	const f = ask.fields[index];
	const a = answers?.[f.id];
	if (!a) return "";
	const opts = fieldOptions(ask, index, answers);
	const labels = (a.selected ?? []).map((v) => plainText(opts.find((o) => o.value === v)?.label ?? v) || v);
	if (a.text) labels.push(`\u201C${a.text}\u201D`);
	return labels.join(", ");
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** About how many characters one line of a Telegram message holds on a phone. */
const PHONE_LINE = 36;

/**
 * The top of every message: icon, what it is, and which chat it's from, on one line when that fits
 * on a phone (else the chat goes on the next line, so the head doesn't break in the middle of a
 * name). A queued task that needs you says "Task #N needs you", with the task's title under it.
 */
export function renderHead(ask) {
	const icon = KIND_ICON[ask?.kind] ?? KIND_ICON.question;
	const task = ask?.kind === "stuck" ? stuckTask(ask) : null;
	if (task?.id) {
		const title = oneLine(plainText(task.title), 200);
		return `${icon} <b>Task #${task.id} needs you</b>${title ? `\n<i>${escapeHtml(title)}</i>` : ""}`;
	}
	const title = oneLine(plainText(ask?.title), 200) || "A chat needs you";
	const head = `${icon} <b>${escapeHtml(title)}</b>`;
	const chat = oneLine(plainText(ask?.conversationTitle), 100);
	if (!chat) return head;
	if ([...`${icon} ${title} \u00B7 from ${chat}`].length <= PHONE_LINE)
		return `${head} \u00B7 <i>from ${escapeHtml(chat)}</i>`;
	return `${head}\n<i>from ${escapeHtml(cutWords(chat, PHONE_LINE - 5))}</i>`;
}

/** The bottom line: the chat's folder, and a link that opens the chat. */
export function renderFooter(ask, link) {
	const folder = ask?.cwd ? `<i>\u{1F4C1} ${escapeHtml(cut(shortPath(ask.cwd), 150))}</i>` : "";
	const open = link ? `<a href="${escapeHtml(link)}">Open the chat</a>` : "";
	return [folder, open].filter(Boolean).join(" \u00B7 ");
}

function lineOf(titleHtml, whatHtml, link) {
	const title = `<b>${titleHtml}</b>`;
	const head = link ? `<a href="${escapeHtml(link)}">${title}</a>` : title;
	return whatHtml ? `${head} \u00B7 <i>${whatHtml}</i>` : head;
}

/**
 * What an ask was, in one line, for its final words: its title (a link to the chat) and its chat;
 * for a queued task, "Task #N" and the task's title.
 */
export function renderLine(ask, link) {
	const task = ask?.kind === "stuck" ? stuckTask(ask) : null;
	if (task?.id) return lineOf(`Task #${task.id}`, escapeHtml(oneLine(plainText(task.title), 100)), link);
	const title = oneLine(plainText(ask?.title), 120) || "A question";
	return lineOf(escapeHtml(title), escapeHtml(oneLine(plainText(ask?.conversationTitle), 100)), link);
}

/** The same line for a message sent before this layout, from the head that was kept with it. */
export function lineFromOldHead(head, link) {
	const lines = String(head ?? "").split("\n");
	const title = /<b>([\s\S]*?)<\/b>/.exec(lines[0] ?? "")?.[1] ?? "";
	const task = /^Task #(\d+) needs you: ([\s\S]*)$/.exec(title);
	if (task) return lineOf(`Task #${task[1]}`, task[2], link);
	const chat = lines.find((l) => l.startsWith("Chat: "))?.slice(6) ?? "";
	return lineOf(title || "A question", chat, link);
}

/** The line over a question's choices, and the one over the footer. */
const CHOICES_LINE = `\u2500\u2500 CHOICES ${"\u2500".repeat(8)}`;
const RULE = "\u2500".repeat(18);
/** How many choices the text lists at most (the buttons hold them all). */
const LISTED_MAX = 12;

/** A choice's name, for its button and its line in the text. */
const choiceName = (o) => cut(plainText(o.label) || String(o.value ?? ""), LABEL_MAX) || "\u2026";

/**
 * Whether the text lists a part's choices, numbered to match their buttons: when any of them has
 * a description to read. Choices that are only a name show on their buttons alone.
 */
function listsChoices(opts) {
	return opts.some((o) => o.description);
}

/** The buttons for the current part of a question (numbered when the text lists the choices). */
export function renderButtons(ask, st) {
	const i = st?.step ?? 0;
	const f = ask?.fields?.[i];
	if (!f || st?.sending) return { inline_keyboard: [] };
	const opts = fieldOptions(ask, i, st.answers);
	const ticks = st.ticks ?? [];
	const numbered = listsChoices(opts);
	const rows = opts.map((o, n) => {
		const label = numbered ? `${n + 1} \u00B7 ${choiceName(o)}` : choiceName(o);
		const text = f.multi ? `${ticks.includes(o.value) ? "\u2611" : "\u2610"} ${label}` : label;
		return [{ text, callback_data: `${st.ref}:${i}:o${n}` }];
	});
	if (f.multi && opts.length) rows.push([{ text: "\u2705 Done", callback_data: `${st.ref}:${i}:d` }]);
	if (f.allowText) rows.push([{ text: "\u270F\uFE0F Type an answer", callback_data: `${st.ref}:${i}:t` }]);
	return { inline_keyboard: rows };
}

const CUT_NOTE = "(cut: open the chat for the rest)";
const TOO_LONG = "(too long for Telegram: open the chat to read it)";

/** Cut to at most `max` characters, at the end of a line when there's one near. */
function cutAtLine(s, max) {
	const nl = s.lastIndexOf("\n", max);
	return nl > max * 0.8 ? s.slice(0, nl).trimEnd() : cut(s, max);
}

/** A field's question, without the ask's title said again (an approval's "Allow bash? <reason>"). */
function questionOf(ask, f) {
	const text = String(f?.text ?? "").trim();
	const title = String(ask?.title ?? "").trim();
	if (!text || text === title) return "";
	if (ask?.kind === "approval" && title && text.startsWith(title)) return text.slice(title.length).trim();
	return text;
}

/** Short words that end in a full stop without ending the sentence. */
const ABBREVIATION = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|incl|cf|Mr|Mrs|Ms|Dr|St|No|Nr|Fig)\.$/i;
const LEAD_MAX = 200;

/**
 * Whether a paragraph cut in two at `end` shows the same as it did whole: the cut doesn't break a
 * piece of formatting (bold, a code span, a link) or turn the rest into something else (a list).
 */
function cutsClean(para, end) {
	const norm = (s) => s.replace(/\s+/g, " ").trim();
	const lead = toTelegramHtml(para.slice(0, end));
	const rest = toTelegramHtml(para.slice(end).trim());
	return norm(`${lead} ${rest}`) === norm(toTelegramHtml(para));
}

/**
 * The part of a question you must read, to show in bold: up to its first question mark, else its
 * first sentence, else its first line (all within the first line). { lead, sep, rest }: sep is how
 * the rest followed it ("\n\n" a new paragraph, "\n" the same one). lead is "" when there's none to
 * pick out: the text starts with a list, a quote, a heading, a table or code, holds HTML, the part
 * is too long, or cutting there would break a piece of formatting.
 */
export function leadOf(src) {
	const text = String(src ?? "")
		.replace(/\r\n?/g, "\n")
		.trim();
	const none = { lead: "", sep: "", rest: text };
	const line = text.split("\n", 1)[0] ?? "";
	if (!line || /^(?:```|~~~|>|#{1,6}\s|[-*+]\s|\d+[.)]\s|\|)/.test(line) || /<\/?[a-zA-Z][^>]*>/.test(line))
		return none;
	let question = 0;
	let sentence = 0;
	let code = false;
	let depth = 0;
	for (let i = 0; i < line.length && !question; i++) {
		const c = line[i];
		if (c === "`") code = !code;
		if (code) continue;
		if (c === "(" || c === "[") depth++;
		else if ((c === ")" || c === "]") && depth > 0) depth--;
		if (depth > 0 || !"?!.".includes(c)) continue;
		// Closing marks right after the end go with it: "**Why?**", "\u201CYes?\u201D".
		let j = i + 1;
		while (j < line.length && /[*_~"'\u201D\u2019]/.test(line[j])) j++;
		if (j < line.length && !/\s/.test(line[j])) continue; // "3.5", "notes.md", "?x=1"
		if (c === ".") {
			const next = line.slice(j).trimStart()[0] ?? "";
			if (next && !/[\p{Lu}\p{N}`*_["'\u201C(]/u.test(next)) continue; // "e.g. the", "see p. 4"
			if (ABBREVIATION.test(line.slice(0, i + 1)) || /(?:^|\s)\p{Lu}\.$/u.test(line.slice(0, i + 1))) continue;
		}
		if (c === "?") question = j;
		else sentence ||= j;
	}
	const end = question || sentence || line.length;
	const lead = line.slice(0, end).trim();
	if (!lead || [...lead].length > LEAD_MAX || !cutsClean(text.split(/\n[ \t]*\n/, 1)[0], end)) return none;
	const after = text.slice(end);
	return { lead, sep: /^[ \t]*\n[ \t]*\n/.test(after) ? "\n\n" : "\n", rest: after.trim() };
}

/** In italics, unless it holds a quote or a code block. */
const italic = (html) => (!html || /<(blockquote|pre)\b/.test(html) ? html : `<i>${html}</i>`);
/** In bold, unless it holds a quote or a code block. */
const bold = (html) => (!html || /<(blockquote|pre)\b/.test(html) ? html : `<b>${html}</b>`);

/** A question as Telegram HTML, with the part you must read in bold. */
function questionHtml(question, max = 1000) {
	const { lead, sep, rest } = leadOf(question);
	if (!lead) return question ? toTelegramHtml(cut(question, max)) : "";
	const restHtml = rest ? toTelegramHtml(cut(rest, Math.max(100, max - lead.length))) : "";
	return [bold(toTelegramHtml(lead, { outer: ["b"] })), restHtml].filter(Boolean).join(sep);
}

/** owner-card-brief (Ops #682): how many lines a card's brief has at most, and how long each may be. */
const BRIEF_LINES_MAX = 10;
const BRIEF_LABEL_MAX = 40;
const BRIEF_TEXT_MAX = 2000;

/**
 * owner-card-brief (Ops #682): a card's plain brief as Telegram HTML, a bold label on each line. Always
 * whole: the server keeps it short, and nothing here cuts it. A broken shape is left out rather than shown half.
 * Any kind of card that has one (grant-card-brief, Ops #683: continuation-grant cards too); only the server makes it.
 */
export function renderBrief(ask) {
	const lines = Array.isArray(ask?.brief) ? ask.brief : [];
	if (!lines.length || lines.length > BRIEF_LINES_MAX) return "";
	const out = [];
	for (const line of lines) {
		const label = typeof line?.label === "string" ? line.label.replace(/\s+/g, " ").trim() : "";
		const text = typeof line?.text === "string" ? line.text.replace(/\s+/g, " ").trim() : "";
		if (!label || !text || label.length > BRIEF_LABEL_MAX || text.length > BRIEF_TEXT_MAX) return "";
		out.push(`<b>${escapeHtml(label)}:</b> ${escapeHtml(text)}`);
	}
	return out.join("\n");
}

/** owner-question routing (Ops #685): how long each route line may be. */
const ROUTE_TEXT_MAX = 600;

/**
 * owner-question routing (Ops #685): which way an ask came, as Telegram HTML: its line in italics ("You were
 * chatting here", "Came through COO"), then COO's note and recommendation when it let the ask through. Empty
 * for an ask with no route (the switch off) or a direct one without a line. A held ask never comes here.
 */
export function renderRoute(ask) {
	const route = ask?.route;
	if (!route || typeof route !== "object") return "";
	const text = (v) => (typeof v === "string" ? cut(v.replace(/\s+/g, " ").trim(), ROUTE_TEXT_MAX) : "");
	const line = text(route.label) || (route.to === "coo" && route.releasedBy ? "Came through COO" : "");
	if (!line) return "";
	const out = [`<i>${escapeHtml(line)}</i>`];
	if (route.to === "coo") {
		const note = text(route.note);
		const recommendation = text(route.recommendation);
		if (note) out.push(`<b>COO:</b> ${escapeHtml(note)}`);
		if (recommendation) out.push(`<b>COO recommends:</b> ${escapeHtml(recommendation)}`);
	}
	return out.join("\n");
}

/**
 * The whole message for a waiting question: { text, reply_markup }. A one-line head, then which way it came
 * (owner-question routing), the card's plain brief when it has one (whole), the body, the question and its detail
 * with a blank line between them; when a choice has a description, a "CHOICES" line and every choice numbered like
 * its button, each with its description under it; then a line, and a footer with the folder and a link to the chat.
 * st = { ref, step, answers, ticks, sending, link }. extra = { warning, note }.
 */
export function renderAsk(ask, st, extra = {}) {
	const answers = st?.answers ?? {};
	const step = st?.step ?? 0;
	const f = ask?.fields?.[step];
	const head = renderHead(ask);
	const approval = ask?.kind === "approval";
	const several = (ask?.fields?.length ?? 0) > 1;

	const done = [];
	(ask?.fields ?? []).forEach((field, i) => {
		if (!answers[field.id] || !visibleField(ask, i, answers)) return;
		const q = oneLine(plainText(field.header || field.text || field.id), 80);
		done.push(`\u2714\uFE0F ${escapeHtml(q)}: ${escapeHtml(cut(describeAnswer(ask, i, answers), 150))}`);
	});

	const parts = [];
	if (f && !st?.sending) {
		const text = questionHtml(questionOf(ask, f));
		if (several) {
			// Several questions: each shows its header (a single one has it as the title already), as a
			// label: the question under it is the part in bold.
			const shown = ask.fields.map((_, i) => i).filter((i) => visibleField(ask, i, answers));
			const pos = shown.indexOf(step) + 1;
			const count = pos > 0 && shown.length > 1 ? ` (${pos}/${shown.length})` : "";
			const header = `<i>${escapeHtml(oneLine(plainText(f.header), 100) || "Question")}${count}</i>`;
			parts.push(text ? `${header}\n${text}` : header);
		} else if (text) parts.push(text);
		if (f.detail) parts.push(italic(toTelegramHtml(cut(f.detail, 500), { outer: ["i"] })));
		const opts = fieldOptions(ask, step, answers);
		if (listsChoices(opts)) {
			const items = opts.slice(0, LISTED_MAX).map((o, n) => {
				const label = `<b>${n + 1} \u00B7 ${escapeHtml(choiceName(o))}</b>`;
				const description = toTelegramHtml(cut(o.description ?? "", 200));
				return description ? `${label}\n${description}` : label;
			});
			const more = opts.length - LISTED_MAX;
			if (more > 0) items.push(`<i>and ${more} more on the buttons</i>`);
			parts.push(`${CHOICES_LINE}\n${items.join("\n\n")}`);
		}
		if (f.multi && opts.length) parts.push("<i>Tick all that fit, then tap Done.</i>");
		else if (f.allowText && !opts.length) parts.push("<i>Reply to this message with your answer.</i>");
	}

	const tail = [];
	if (extra.warning) tail.push(`\u26A0\uFE0F ${escapeHtml(cut(extra.warning, 300))}`);
	if (st?.sending) tail.push(`<i>${escapeHtml(extra.note || "Sending your answer\u2026")}</i>`);
	const footer = renderFooter(ask, st?.link);
	// The footer sits under a line, right after the last part.
	const end = footer ? `\n${RULE}\n${footer}` : "";

	const route = renderRoute(ask);
	const brief = renderBrief(ask);
	const body = (raw) => (!raw ? "" : approval ? codeBlock(raw) : toTelegramHtml(raw));
	const build = (bodyRaw, note = "") =>
		[head, route, brief, body(bodyRaw), note ? `<i>${escapeHtml(note)}</i>` : "", done.join("\n"), ...parts, ...tail]
			.filter(Boolean)
			.join("\n\n") + end;

	let bodyRaw = ask?.body ? String(ask.body) : "";
	let text = build(bodyRaw);
	if (bodyRaw && visibleLength(text) > TEXT_BUDGET) {
		// Too long: cut the body to the room left (formatting changes a text's length, so the cut
		// goes by how long it shows, and is tried again a little shorter when it's still too long).
		const room = TEXT_BUDGET - visibleLength(build("", CUT_NOTE)) - 2;
		for (let n = 1; bodyRaw && visibleLength(text) > TEXT_BUDGET && n <= 8; n++) {
			const shown = visibleLength(body(bodyRaw)) || 1;
			const keep = Math.min(bodyRaw.length - 1, Math.floor((bodyRaw.length * room * (1 - 0.03 * n)) / shown));
			bodyRaw = room > 200 && keep > 200 ? cutAtLine(bodyRaw, keep) : "";
			text = build(bodyRaw, bodyRaw ? CUT_NOTE : TOO_LONG);
		}
	}
	if (visibleLength(text) > TEXT_BUDGET) {
		// Still too long (a huge question): the short form, and when even that is too long (formatting
		// can make a text longer: a table's columns), the question as it was written.
		const question = f ? questionOf(ask, f) || f.header || "" : "";
		const short = (q) =>
			[head, brief, q, `<i>${escapeHtml(CUT_NOTE)}</i>`, ...tail].filter(Boolean).join("\n\n") + end;
		text = short(questionHtml(question, 1500));
		if (visibleLength(text) > TEXT_BUDGET) text = short(escapeHtml(cut(question, 1500)));
	}
	return { text, reply_markup: renderButtons(ask, st) };
}

/** The final words once it's answered: one line (the buttons go). `line` comes from renderLine. */
export function renderAnswered(line, summary, from) {
	const where = from === PLUGIN_ID ? "on Telegram" : from === "browser" || !from ? "in the browser" : `by ${from}`;
	return `\u2705 ${line}: ${escapeHtml(oneLine(summary || "done", 300))} <i>(${escapeHtml(where)})</i>`;
}

/** The final words once it's no longer waiting: one line (the buttons go). */
export function renderGone(line, reason) {
	return `\u23F9 ${line}: no longer waiting (${escapeHtml(oneLine(reason || "it went away", 200))})`;
}

// ---------------------------------------------------------------------------
// Only the owner, only in a private chat
// ---------------------------------------------------------------------------

export function isOwnerMessage(msg, ownerId) {
	const owner = String(ownerId ?? "");
	return (
		/^\d+$/.test(owner) &&
		String(msg?.from?.id ?? "") === owner &&
		msg?.chat?.type === "private" &&
		String(msg?.chat?.id ?? "") === owner
	);
}

export function isOwnerCallback(cq, ownerId) {
	const owner = String(ownerId ?? "");
	return (
		/^\d+$/.test(owner) &&
		String(cq?.from?.id ?? "") === owner &&
		isOwnerMessage({ ...cq?.message, from: cq?.from }, owner)
	);
}

// ---------------------------------------------------------------------------
// The bridge between host.asks and the bot
// ---------------------------------------------------------------------------

const keyOf = (ask) => `${ask.id}@${ask.createdAt}`;
/** A no-op for optional callbacks (takes any arguments, so callers' signatures check). */
const ignore = (..._args) => {};
const notModified = (err) => /not modified/i.test(String(err?.description ?? err?.message ?? ""));
/** Telegram couldn't read a text's formatting. */
const cantParse = (err) => err?.code === 400 && /can't parse entities/i.test(String(err?.description ?? ""));
/** Worth another try: Telegram asked us to slow down (429), had a hiccup (5xx), or the connection
 *  failed or got no answer in time (code 0). */
const retryable = (err) => err?.code === 429 || err?.code === 0 || (err?.code >= 500 && err?.code <= 599);

/** The ref our buttons carry ("<ref>:<part>:<action>"), read off a message Telegram shows us. */
function refOfButtons(message) {
	for (const row of message?.reply_markup?.inline_keyboard ?? []) {
		for (const b of row ?? []) {
			const m = /^(\d+):/.exec(String(b?.callback_data ?? ""));
			if (m) return m[1];
		}
	}
	return null;
}

/**
 * Telegram calls that try again when Telegram asks us to slow down, has a hiccup or doesn't answer
 * (call), and an HTML text that goes as plain text when Telegram can't read its formatting
 * (callHtml). Shared by the question bridge and the chat (telegram-coo).
 */
export function telegramCalls({ api, wait, log = ignore, closed = () => false }) {
	async function call(method, params) {
		for (let attempt = 0; ; attempt++) {
			try {
				return await api.call(method, params);
			} catch (err) {
				if (!retryable(err) || attempt >= RETRY_DELAYS_MS.length || closed()) throw err;
				await wait(err.code === 429 ? Math.min(60, Math.max(1, err.retryAfter || 1)) * 1000 : RETRY_DELAYS_MS[attempt]);
			}
		}
	}

	/** A call with an HTML text. When Telegram can't read its formatting, the same text goes as plain text. */
	async function callHtml(method, params) {
		try {
			return await call(method, { ...params, parse_mode: "HTML" });
		} catch (err) {
			if (!cantParse(err)) throw err;
			log(
				"warn",
				`telegram: Telegram couldn't read a message's formatting (${cut(err.description, 160)}); sent as plain text`,
			);
			return call(method, { ...params, text: cut(htmlToPlain(params.text), 4000) });
		}
	}

	return { call, callHtml };
}

/**
 * Keeps one Telegram message per waiting ask. Everything that talks to Telegram runs one at a
 * time, in order, so an edit never overtakes the message it edits.
 *
 * A message is sent with its ref in every button, and the ref is kept when a send fails: when
 * Telegram got a send whose answer was lost, and the next try sends it again, both copies carry
 * the same ref and a tap on either one counts. Refs start from the clock (seconds), so they never
 * repeat even if the storage is lost; a tap on an old message can't hit a newer question.
 *
 * storage keys: "sent" (key -> message state), "nextRef" (button ids).
 *
 * chat (telegram-coo, see createChat): when it's on, the owner's other messages go to a role.
 */
export function createBridge({
	api,
	asks,
	storage,
	ownerId,
	webAppAddress = "",
	selfId = PLUGIN_ID,
	log = ignore,
	sleep,
	chat = null,
	now = Date.now,
}) {
	const owner = String(ownerId);
	const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
	const entries = new Map(Object.entries(storage.get("sent", {}) ?? {}));
	const gone = new Map(Object.entries(storage.get("gone", {}) ?? {}));
	let nextRef = Number(storage.get("nextRef", 0)) || Math.floor(Date.now() / 1000);
	const pendingSends = new Set();
	let chain = Promise.resolve();
	let closed = false;

	const save = () => storage.set("sent", Object.fromEntries(entries));
	const saveGone = () => storage.set("gone", Object.fromEntries(gone));
	const byRef = (ref) => {
		for (const e of entries.values()) if (String(e.ref) === String(ref)) return e;
		return null;
	};
	const liveAsk = (e) =>
		asks.list().find((a) => a.id === e.askId && a.createdAt === e.createdAt) ??
		(e.identity ? asks.list().find((a) => questionIdentity(a) === e.identity) : null);

	function pruneGone() {
		const cutoff = now() - GONE_IDENTITY_TTL_MS;
		let changed = false;
		for (const [id, g] of gone) {
			if (!(Number(g?.goneAt) > cutoff)) {
				gone.delete(id);
				changed = true;
			}
		}
		if (changed) saveGone();
	}

	function rememberGone(e, fallbackAsk = null) {
		pruneGone();
		const id = e.identity || (fallbackAsk ? questionIdentity(fallbackAsk) : "");
		if (!id || !e.messageId) return;
		gone.set(id, {
			messageId: e.messageId,
			copies: [...(e.copies ?? [])],
			line: lineOfEntry(e),
			link: e.link ?? null,
			sentAt: Number(e.sentAt) || Number(e.createdAt) || now(),
			goneAt: now(),
		});
		saveGone();
	}

	function takeGone(id) {
		pruneGone();
		const g = gone.get(id) ?? null;
		if (g) {
			gone.delete(id);
			saveGone();
		}
		return g;
	}

	function forgetGone(id) {
		if (id && gone.delete(id)) saveGone();
	}

	function findEntryByIdentity(ask) {
		const id = questionIdentity(ask);
		for (const e of entries.values()) {
			if (e.identity && e.identity === id) return e;
		}
		const link = chatLink(webAppAddress, ask.sessionFile);
		const line = renderLine(ask, link);
		for (const e of entries.values()) {
			if (!e.identity && e.line === line && (e.link ?? null) === link) return e;
		}
		return null;
	}

	function enqueue(job) {
		const run = chain
			.then(() => (closed ? undefined : job()))
			.catch((err) => {
				log("warn", `telegram: ${err?.message ?? err}`);
			});
		chain = run;
		return run;
	}

	const { call, callHtml } = telegramCalls({ api, wait, log, closed: () => closed });

	const send = (text, extra = {}) =>
		callHtml("sendMessage", {
			chat_id: owner,
			text,
			link_preview_options: { is_disabled: true },
			...extra,
		});

	/** Every message that shows e: the one we sent, and copies found since (see noteCopy). */
	const messagesOf = (e) => [e.messageId, ...(e.copies ?? [])].filter((id) => Number(id) > 0);

	/** A tap or reply came from message msgId, which carries e's ref: it shows e too. */
	function noteCopy(e, msgId) {
		if (!msgId || messagesOf(e).includes(msgId)) return;
		// A send whose answer was lost did arrive: when no later try got through, that's the message.
		if (!e.messageId) e.messageId = msgId;
		else e.copies = [...(e.copies ?? []), msgId];
		save();
	}

	/** One edit on every message that shows e. A copy that can't be edited (deleted) doesn't matter. */
	async function editAll(e, method, params, via = call) {
		let failed = null;
		for (const id of messagesOf(e)) {
			try {
				await via(method, { chat_id: owner, message_id: id, ...params });
			} catch (err) {
				if (!notModified(err) && id === e.messageId) failed ??= err;
			}
		}
		if (failed) throw failed;
	}

	const edit = (e, text, reply_markup = { inline_keyboard: [] }) =>
		editAll(e, "editMessageText", { text, link_preview_options: { is_disabled: true }, reply_markup }, callHtml);

	/** What e was, in one line, for its final words (a message sent before this layout kept only its head). */
	const lineOfEntry = (e) => e.line || lineFromOldHead(e.head, e.link);

	async function removePrompts(e, onlyField) {
		for (const [pid, fi] of Object.entries(e.prompts ?? {})) {
			if (onlyField !== undefined && fi !== onlyField) continue;
			delete e.prompts[pid];
			await call("deleteMessage", { chat_id: owner, message_id: Number(pid) }).catch(ignore);
		}
	}

	/** Forget a message, and edit it to its final words. */
	async function finish(e, text) {
		if (entries.get(e.key) === e) {
			entries.delete(e.key);
			save();
		}
		await edit(e, text).catch((err) => log("warn", `telegram: ${err?.message ?? err}`));
		await removePrompts(e);
	}

	async function rerender(e, ask, extra) {
		const { text, reply_markup } = renderAsk(ask, e, extra);
		e.renderHash = renderSignature({ text, reply_markup });
		save();
		await edit(e, text, reply_markup);
	}

	async function adoptEntry(e, live) {
		const newKey = keyOf(live);
		const id = questionIdentity(live);
		const idHash = questionIdentityHash(id);
		const rekeyed =
			e.key !== newKey ||
			e.askId !== live.id ||
			e.createdAt !== live.createdAt ||
			!e.identity ||
			Boolean(e.closedAt);
		if (e.key !== newKey) {
			entries.delete(e.key);
			e.key = newKey;
			entries.set(newKey, e);
		}
		e.askId = live.id;
		e.createdAt = live.createdAt;
		e.identity = id;
		const taskId = live.kind === "stuck" ? stuckTask(live).id : 0;
		if (taskId > 0) e.taskScope = `${askScope(live)}#${taskId}`;
		delete e.closedAt;
		const link = chatLink(webAppAddress, live.sessionFile);
		e.link = link;
		e.line = renderLine(live, link);
		e.step = Math.max(0, nextStep(live, e.answers));
		const { text, reply_markup } = renderAsk(live, e);
		const nextRender = renderSignature({ text, reply_markup });
		const prevRender = e.renderHash;
		e.renderHash = nextRender;
		save();
		if (e.messageId && prevRender && prevRender !== nextRender) {
			await edit(e, text, reply_markup);
		}
		if (rekeyed && e.messageId) {
			log(
				"info",
				`telegram: kept ${live.kind === "approval" ? "permission prompt" : "question"} ${live.id} on message ${e.messageId} (id=${idHash}, kept)`,
			);
		}
	}

	async function replaceGoneMessage(prevGone, e) {
		const oldIds = [prevGone.messageId, ...(prevGone.copies ?? [])].filter((m) => Number(m) > 0);
		const ageMs = Math.max(0, now() - (Number(prevGone.sentAt) || Number(prevGone.goneAt) || 0));
		const canDelete = ageMs < TELEGRAM_DELETE_MAX_AGE_MS;
		for (const msgId of oldIds) {
			if (msgId === e.messageId) continue;
			let deleted = false;
			if (canDelete) {
				try {
					await call("deleteMessage", { chat_id: owner, message_id: msgId });
					deleted = true;
				} catch {
					deleted = false;
				}
			}
			if (!deleted) {
				const pointer = e.messageId ? `asked again in message #${e.messageId}` : "asked again below";
				await callHtml("editMessageText", {
					chat_id: owner,
					message_id: msgId,
					text: renderGone(prevGone.line || lineOfEntry(e), pointer),
					link_preview_options: { is_disabled: true },
					reply_markup: { inline_keyboard: [] },
				}).catch(ignore);
			}
		}
	}

	/** Send ask's message, unless it has one. The entry is kept before sending, so a failed send
	 *  keeps its ref: the next try (the next resync) sends the same buttons. */
	function sendAsk(ask) {
		const key = keyOf(ask);
		if (entries.get(key)?.messageId || pendingSends.has(key)) return;
		pendingSends.add(key);
		enqueue(async () => {
			try {
				pruneGone();
				const targetId = questionIdentity(ask);
				const live =
					asks.list().find((a) => keyOf(a) === key) ??
					asks.list().find((a) => questionIdentity(a) === targetId);
				if (!live) return;
				const liveKey = keyOf(live);
				let e = entries.get(liveKey) ?? findEntryByIdentity(live);
				if (e?.messageId) {
					await adoptEntry(e, live);
					return;
				}
				const id = questionIdentity(live);
				const idHash = questionIdentityHash(id);
				if (live.kind === "stuck") {
					const taskId = stuckTask(live).id;
					const scope = askScope(live);
					if (taskId > 0) {
						for (const other of [...entries.values()]) {
							if (other.closedAt && other.identity !== id && other.taskScope === `${scope}#${taskId}`) {
								rememberGone(other);
								await finish(other, renderGone(lineOfEntry(other), "the question changed"));
							}
						}
					}
				}
				if (!e) {
					const link = chatLink(webAppAddress, live.sessionFile);
					const taskId = live.kind === "stuck" ? stuckTask(live).id : 0;
					e = {
						key: liveKey,
						ref: nextRef++,
						askId: live.id,
						createdAt: live.createdAt,
						identity: id,
						...(taskId > 0 ? { taskScope: `${askScope(live)}#${taskId}` } : {}),
						messageId: 0,
						step: 0,
						answers: {},
						ticks: [],
						prompts: {},
						sending: false,
						link,
						line: renderLine(live, link),
					};
					storage.set("nextRef", nextRef);
					e.step = Math.max(0, nextStep(live, e.answers));
					entries.set(liveKey, e);
					save();
				} else if (e.key !== liveKey || !e.identity) {
					entries.delete(e.key);
					e.key = liveKey;
					e.askId = live.id;
					e.createdAt = live.createdAt;
					e.identity = id;
					entries.set(liveKey, e);
					save();
				}
				const prevGone = gone.get(id) ?? null;
				const silentRepeat = Boolean(prevGone);
				const { text, reply_markup } = renderAsk(live, e);
				const msg = await send(text, {
					reply_markup,
					...(silentRepeat ? { disable_notification: true } : {}),
				});
				e.messageId = Number(msg?.message_id) || 0;
				e.sentAt = now();
				e.renderHash = renderSignature({ text, reply_markup });
				save();
				if (prevGone) {
					takeGone(id);
					await replaceGoneMessage(prevGone, e);
				}
				log(
					"info",
					`telegram: sent ${live.kind === "approval" ? "permission prompt" : "question"} ${live.id} as message ${e.messageId} (id=${idHash}, ${silentRepeat ? "silent repeat" : "new"})`,
				);
			} finally {
				pendingSends.delete(key);
			}
		});
	}

	function onAskEvent(ev) {
		if (closed || !ev?.ask) return;
		if (ev.type === "appeared") {
			sendAsk(ev.ask);
			return;
		}
		const key = keyOf(ev.ask);
		enqueue(async () => {
			const id = questionIdentity(ev.ask);
			const e = entries.get(key) ?? findEntryByIdentity(ev.ask);
			if (ev.type === "answered") {
				forgetGone(id);
				if (e?.identity) forgetGone(e.identity);
				if (!e) return;
				const line = renderLine(ev.ask, e.link);
				await finish(e, renderAnswered(line, ev.summary, ev.from));
				return;
			}
			if (!e) return;
			const stillLive = asks.list().find((a) => questionIdentity(a) === (e.identity || id));
			if (stillLive) {
				await adoptEntry(e, stillLive);
				return;
			}
			if (isChatCloseGone(ev.ask, ev.reason)) {
				e.identity ||= id;
				e.closedAt = now();
				save();
				return;
			}
			e.identity ||= id;
			if (!e.sending && e.messageId) rememberGone(e, ev.ask);
			const line = renderLine(ev.ask, e.link);
			await finish(e, renderGone(line, ev.reason));
		});
	}

	/** All fields answered: answer the chat. */
	async function submit(e, ask) {
		e.sending = true;
		save();
		await rerender(e, ask).catch(ignore);
		let res;
		try {
			res = await asks.answer(ask.id, collectAnswers(ask, e.answers));
		} catch (err) {
			res = { ok: false, error: String(err?.message ?? err) };
		}
		if (res?.ok) {
			log("info", `telegram: answered ${ask.id} from Telegram`);
			// The "answered" event writes the final words (it may already be queued).
			return;
		}
		if (/no longer waiting/i.test(String(res?.error ?? ""))) {
			await finish(e, renderGone(lineOfEntry(e), "it was answered or went away"));
			return;
		}
		e.sending = false;
		e.answers = {};
		e.ticks = [];
		e.step = Math.max(0, nextStep(ask, e.answers));
		save();
		await rerender(e, ask, { warning: `${res?.error || "That didn't work"}. Please answer again.` });
	}

	async function advance(e, ask) {
		const next = nextStep(ask, e.answers);
		if (next < 0) return submit(e, ask);
		e.step = next;
		e.ticks = [];
		save();
		await rerender(e, ask);
	}

	async function onCallback(cq) {
		const reply = (text) =>
			call("answerCallbackQuery", { callback_query_id: cq.id, ...(text ? { text: cut(text, 190) } : {}) }).catch(
				ignore,
			);
		const m = /^(\d+):(\d+):(o\d+|d|t)$/.exec(String(cq.data ?? ""));
		const msgId = Number(cq.message?.message_id) || 0;
		const e = m ? byRef(m[1]) : null;
		if (!e) {
			await reply("No longer waiting.");
			if (msgId) {
				await call("editMessageReplyMarkup", {
					chat_id: owner,
					message_id: msgId,
					reply_markup: { inline_keyboard: [] },
				}).catch(ignore);
			}
			return;
		}
		// Another message with this ref (a copy Telegram got twice) counts like the one we know.
		noteCopy(e, msgId);
		const ask = liveAsk(e);
		if (!ask) {
			await reply("No longer waiting.");
			await finish(e, renderGone(lineOfEntry(e), "it went away"));
			return;
		}
		if (e.sending) {
			await reply("Your answer is on its way.");
			return;
		}
		const fi = Number(m[2]);
		const field = ask.fields[fi];
		if (fi !== e.step || !field) {
			await reply("That part is already answered.");
			return;
		}
		const act = m[3];
		if (act === "t") {
			if (!field.allowText) {
				await reply("This one needs a button.");
				return;
			}
			await reply();
			// Just the part you must read (the whole question is right above), on a line of its own.
			const question = questionOf(ask, field) || String(field.text ?? "");
			const about =
				plainText(leadOf(question).lead || question) ||
				plainText(field.header) ||
				plainText(ask.title) ||
				"the question above";
			const p = await send(`Type your answer to:\n<b>${escapeHtml(cut(about, 200))}</b>`, {
				reply_parameters: { message_id: e.messageId, allow_sending_without_reply: true },
				reply_markup: { force_reply: true, input_field_placeholder: "Your answer" },
			});
			if (p?.message_id) {
				e.prompts[p.message_id] = fi;
				save();
			}
			return;
		}
		if (act === "d") {
			if (!field.multi) {
				await reply();
				return;
			}
			if (!e.ticks.length) {
				await reply("Tick at least one choice first.");
				return;
			}
			e.answers[field.id] = { selected: [...e.ticks] };
			e.ticks = [];
			await reply();
			await removePrompts(e, fi);
			await advance(e, ask);
			return;
		}
		const opt = fieldOptions(ask, fi, e.answers)[Number(act.slice(1))];
		if (!opt) {
			await reply("That choice changed; look again.");
			await rerender(e, ask);
			return;
		}
		if (field.multi) {
			e.ticks = e.ticks.includes(opt.value) ? e.ticks.filter((v) => v !== opt.value) : [...e.ticks, opt.value];
			save();
			await reply();
			await editAll(e, "editMessageReplyMarkup", { reply_markup: renderButtons(ask, e) });
			return;
		}
		e.answers[field.id] = { selected: [opt.value] };
		await reply(`Chosen: ${opt.label || opt.value}`);
		await removePrompts(e, fi);
		await advance(e, ask);
	}

	async function typedAnswer(e, fi, text, say) {
		const ask = liveAsk(e);
		if (!ask) {
			await say("That question is no longer waiting.");
			await finish(e, renderGone(lineOfEntry(e), "it went away"));
			return;
		}
		if (e.sending) {
			await say("Your answer is already on its way.");
			return;
		}
		const field = ask.fields[fi];
		if (fi !== e.step || !field) {
			await say("That part is already answered.");
			return;
		}
		if (!field.allowText) {
			await say("This one needs a button: tap one of the choices on the question.");
			return;
		}
		if (!text) {
			await say("Please answer with text.");
			return;
		}
		e.answers[field.id] = { selected: field.multi ? [...e.ticks] : [], text };
		e.ticks = [];
		save();
		await removePrompts(e, fi);
		await advance(e, ask);
	}

	/** Questions waiting for a typed answer to their current part (each once). */
	function openPrompts() {
		const open = new Set();
		for (const e of entries.values()) {
			for (const fi of Object.values(e.prompts ?? {})) if (Number(fi) === e.step && !e.sending) open.add(e);
		}
		return [...open];
	}

	async function onMessage(msg) {
		const text = typeof msg.text === "string" ? msg.text.trim() : "";
		const say = (t) =>
			send(escapeHtml(t), {
				reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
			}).catch(ignore);
		// telegram-coo: the role that gets the owner's other messages (null: chatting is off).
		const talk = chat?.on ? chat : null;
		/** To the role: text only. Never awaited here: a busy chat may take a while, and questions go on meanwhile. */
		const toRole = async () => {
			if (!text) return say(ONLY_TEXT);
			talk.fromOwner(msg, text);
		};
		if (/^\/start(\s|@|$)/.test(text)) {
			const n = asks.list().length;
			await say(
				(talk
					? `Hi! Write here to talk to ${talk.name}: your message goes to its chat, and its answer comes back here.${
							talk.briefAt ? ` Every morning at ${talk.briefAt} (Pacific time) it sends you a short brief.` : ""
						}\n\npi also sends you its questions and permission prompts here. Tap a button to answer, or reply to a question's message to type an answer.`
					: "Hi! pi sends you its questions and permission prompts here. Tap a button to answer, or reply to a question's message to type an answer.") +
					(n ? `\n\nWaiting now: ${n}.` : ""),
			);
			resync("it went away");
			return;
		}
		const replyTo = Number(msg.reply_to_message?.message_id) || 0;
		if (replyTo) {
			for (const e of entries.values()) {
				const fi = e.prompts?.[replyTo];
				if (fi !== undefined) return typedAnswer(e, Number(fi), text, say);
				if (messagesOf(e).includes(replyTo)) return typedAnswer(e, e.step, text, say);
			}
			// A copy we haven't met yet: its buttons carry the question's ref.
			const copyOf = byRef(refOfButtons(msg.reply_to_message));
			if (copyOf) {
				noteCopy(copyOf, replyTo);
				return typedAnswer(copyOf, copyOf.step, text, say);
			}
			// A "Type your answer" prompt we don't know (one sent twice when an answer got lost):
			// when just one question waits for a typed answer, it's that one.
			const to = msg.reply_to_message;
			if (to?.from?.is_bot && String(to.text ?? "").startsWith("Type your answer to:")) {
				const open = openPrompts();
				if (open.length === 1) {
					// Remember it, so it's cleared away with the prompt we know.
					open[0].prompts = { ...open[0].prompts, [replyTo]: open[0].step };
					save();
					return typedAnswer(open[0], open[0].step, text, say);
				}
			}
			// telegram-coo: a reply to one of the role's messages, or to a message that isn't the bot's
			// (his own), goes to the role.
			if (talk && (talk.owns(replyTo) || !to?.from?.is_bot)) return toRole();
			await say("That question is no longer waiting.");
			return;
		}
		const open = openPrompts();
		if (open.length === 1 && text) return typedAnswer(open[0], open[0].step, text, say);
		// telegram-coo: with no question waiting for a typed answer, the message is for the role.
		if (talk && !open.length) return toRole();
		await say("To answer a question, tap one of its buttons, or reply to its message to type an answer.");
	}

	function handleUpdate(update) {
		if (closed) return Promise.resolve();
		const cq = update?.callback_query;
		if (cq) {
			if (!isOwnerCallback(cq, owner)) return Promise.resolve();
			log("info", `telegram: the owner tapped ${cut(cq.data, 40)} on message ${cq.message?.message_id ?? "?"}`);
			return enqueue(() => onCallback(cq));
		}
		const msg = update?.message;
		if (msg) {
			if (!isOwnerMessage(msg, owner)) return Promise.resolve();
			const to = Number(msg.reply_to_message?.message_id) || 0;
			// Never the text itself: it can be anything.
			log("info", `telegram: a message from the owner${to ? ` replying to message ${to}` : ""}`);
			return enqueue(() => onMessage(msg));
		}
		return Promise.resolve();
	}

	/** Old messages whose ask is gone get their final words; waiting asks without a message get one. */
	function resync(reason = "it went away") {
		return enqueue(async () => {
			pruneGone();
			const live = asks.list();
			for (const a of live) {
				const existing = entries.get(keyOf(a)) ?? findEntryByIdentity(a);
				if (existing) await adoptEntry(existing, a);
			}
			const liveKeys = new Set(live.map(keyOf));
			for (const e of [...entries.values()]) {
				if (liveKeys.has(e.key)) continue;
				if (!e.sending && e.messageId && String(e.askId ?? "").startsWith("stuck-")) {
					if (!e.closedAt) {
						e.closedAt = now();
						save();
					}
					if (now() - e.closedAt < GONE_IDENTITY_TTL_MS) continue;
				}
				if (e.closedAt && now() - e.closedAt < GONE_IDENTITY_TTL_MS) continue;
				if (!e.sending && e.identity && e.messageId) rememberGone(e);
				else if (e.sending && e.identity) forgetGone(e.identity);
				await finish(
					e,
					e.sending
						? renderAnswered(lineOfEntry(e), "your answer was sent", selfId)
						: renderGone(lineOfEntry(e), reason),
				);
			}
			for (const a of live) if (!entries.get(keyOf(a))?.messageId) sendAsk(a);
		});
	}

	return {
		onAskEvent,
		handleUpdate,
		resync,
		/** Resolves when everything queued so far has run (tests). */
		idle: () => chain,
		close() {
			closed = true;
		},
		/** For tests. */
		entries,
	};
}

// ---------------------------------------------------------------------------
// Long polling
// ---------------------------------------------------------------------------

export function createPoller({
	api,
	storage,
	offsetKey = "offset",
	onUpdate,
	captureTicketReply = (_update) => false,
	onStatus = ignore,
	onFatal = ignore,
	log = ignore,
}) {
	const ctl = new AbortController();
	let started = false;
	const sleep = (ms) =>
		new Promise((resolve) => {
			if (ctl.signal.aborted) return resolve();
			const t = setTimeout(resolve, ms);
			ctl.signal.addEventListener(
				"abort",
				() => {
					clearTimeout(t);
					resolve();
				},
				{ once: true },
			);
		});

	async function loop() {
		let offset = Number(storage.get(offsetKey, 0)) || 0;
		let backoff = BACKOFF_MIN_MS;
		while (!ctl.signal.aborted) {
			try {
				const updates = await api.call(
					"getUpdates",
					{ offset, timeout: POLL_TIMEOUT_S, allowed_updates: ["message", "callback_query"] },
					{ signal: ctl.signal, timeoutMs: POLL_FETCH_TIMEOUT_MS },
				);
				if (ctl.signal.aborted) break;
				backoff = BACKOFF_MIN_MS;
				onStatus("listening");
				for (const u of Array.isArray(updates) ? updates : []) {
					const captured = captureTicketReply?.(u);
					const id = Number(u?.update_id);
					if (Number.isFinite(id) && id >= offset) {
						offset = id + 1;
						storage.set(offsetKey, offset);
					}
					try {
						if (!captured) await onUpdate(u);
					} catch (err) {
						log("warn", `telegram: an update failed: ${err?.message ?? err}`);
					}
				}
			} catch (err) {
				if (ctl.signal.aborted) break;
				const code = err?.code;
				if (code === 401 || code === 404) {
					onStatus("the bot token was refused: check it in the settings");
					onFatal(err);
					break;
				}
				if (code === 409) {
					onStatus("another program is reading this bot's messages");
					await sleep(BACKOFF_MAX_MS);
					continue;
				}
				if (code === 429) {
					await sleep(Math.max(1, err.retryAfter || 5) * 1000);
					continue;
				}
				onStatus(`can't reach Telegram, retrying (${cut(err?.description ?? err?.message ?? err, 120)})`);
				log("warn", `telegram: ${err?.message ?? err}`);
				await sleep(backoff);
				backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
			}
		}
	}

	return {
		start() {
			if (started) return;
			started = true;
			void loop();
		},
		stop() {
			ctl.abort();
		},
	};
}

// ---------------------------------------------------------------------------
// Reconnect notices (reconnect-trace, Ops #157): the owner asked to be told each time a page shows
// "Reconnecting". The host hands over fixed metadata (server/conn-events.ts, at most one per 10
// minutes); the line is built here from those fields only: no free text, and only to the owner.
// ---------------------------------------------------------------------------

/** What each cause is called in the line. */
export const CONN_REASONS = {
	close: "the connection closed",
	silence: "no frames from the server",
	silence_explained: "no frames (page hidden, offline or just back)",
	probe: "no answer after the page came back",
	connect_timeout: "a connection attempt hung",
	doubt: "a slow answer from the server",
	unknown: "cause not recorded",
};
const CONN_ID_RE = /^cn-[a-f0-9]{8,32}$/;
const CONN_MAX_MS = 7 * 86_400_000;
/** How many sent notice ids are remembered (a replay of one of them isn't sent again). */
export const CONN_SENT_KEEP = 50;

const connMs = (v, nullable) =>
	nullable && v === null ? null : typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= CONN_MAX_MS ? v : undefined;

/** The notice, field by field; anything malformed or extra: null (not sent). */
export function checkConnNotice(n) {
	if (!n || typeof n !== "object" || Array.isArray(n)) return null;
	const keys = ["id", "kind", "at", "durMs", "reason", "closeCode", "maxLoopMs", "hidden", "more", "restart"];
	if (Object.keys(n).some((k) => !keys.includes(k))) return null;
	if (typeof n.id !== "string" || !CONN_ID_RE.test(n.id)) return null;
	if (n.kind !== "event" && n.kind !== "summary") return null;
	if (typeof n.at !== "number" || !Number.isFinite(n.at) || n.at <= 0) return null;
	if (!Object.hasOwn(CONN_REASONS, n.reason)) return null;
	const durMs = connMs(n.durMs, false);
	const maxLoopMs = connMs(n.maxLoopMs, true);
	if (durMs === undefined || maxLoopMs === undefined || typeof n.hidden !== "boolean") return null;
	if (typeof n.restart !== "boolean") return null;
	if (n.closeCode !== null && !(Number.isInteger(n.closeCode) && n.closeCode >= 1000 && n.closeCode <= 4999))
		return null;
	let more = null;
	if (n.more !== null) {
		const m = n.more;
		if (!m || typeof m !== "object" || Object.keys(m).some((k) => !["count", "totalMs", "worstLoopMs", "since"].includes(k)))
			return null;
		const totalMs = connMs(m.totalMs, false);
		const worstLoopMs = connMs(m.worstLoopMs, true);
		if (!Number.isInteger(m.count) || m.count < 0 || m.count > 100_000) return null;
		if (totalMs === undefined || worstLoopMs === undefined) return null;
		if (typeof m.since !== "number" || !Number.isFinite(m.since) || m.since <= 0) return null;
		more = { count: m.count, totalMs, worstLoopMs, since: m.since };
	}
	if (n.kind === "summary" && !more) return null;
	return {
		id: n.id,
		kind: n.kind,
		at: n.at,
		durMs,
		reason: n.reason,
		closeCode: n.closeCode,
		maxLoopMs,
		hidden: n.hidden,
		more,
		restart: n.restart,
	};
}

/** "7.2 s", "3 min". */
export function connSpan(ms) {
	return ms >= 120_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 1000).toFixed(1)} s`;
}

/** "19:42:10" in the owner's time zone. */
export function connClock(ms, tz = BRIEF_ZONE) {
	return new Intl.DateTimeFormat("en-US", {
		timeZone: tz,
		hour: "2-digit",
		minute: "2-digit",
		second: "2-digit",
		hourCycle: "h23",
	}).format(new Date(ms));
}

/** The one line (HTML) for a checked notice. */
export function renderConnNotice(n, tz = BRIEF_ZONE) {
	const cause = `${CONN_REASONS[n.reason]}${n.closeCode !== null ? ` (code ${n.closeCode})` : ""}`;
	const stall = (v) =>
		n.restart ? "the app restarted meanwhile" : v === null ? "server stall not measured" : `server stalled up to ${connSpan(v)}`;
	if (n.kind === "summary") {
		const m = n.more;
		return escapeHtml(
			`\u{1F50C} Reconnecting showed ${m.count} more time${m.count === 1 ? "" : "s"} since ${connClock(m.since, tz)} ` +
				`(${connSpan(m.totalMs)} in all) \u00B7 mostly: ${CONN_REASONS[n.reason]} \u00B7 ${stall(m.worstLoopMs)}`,
		);
	}
	let line =
		`\u{1F50C} Reconnecting at ${connClock(n.at, tz)} for ${connSpan(n.durMs)} \u00B7 ${cause} \u00B7 ${stall(n.maxLoopMs)}` +
		(n.hidden ? " \u00B7 page was in the background" : "");
	if (n.more && n.more.count > 0)
		line +=
			`\n+${n.more.count} more since ${connClock(n.more.since, tz)} (${connSpan(n.more.totalMs)} in all, ` +
			`${n.more.worstLoopMs === null ? "stall not measured" : `worst stall ${connSpan(n.more.worstLoopMs)}`})`;
	return escapeHtml(line);
}

/**
 * The handler for host.connNotices.on: check, skip one already sent (storage "connSent"), send one
 * line to the owner's private chat, and say whether it went. Never throws.
 * @param {{ api: any, ownerId: any, storage: any, log?: (level: string, message: string) => void }} deps
 */
export function createConnNotifier({ api, ownerId, storage, log = (_level, _message) => {} }) {
	return async (raw) => {
		const n = checkConnNotice(raw);
		if (!n) {
			log("warn", "telegram: a reconnect notice with malformed fields was refused");
			return false;
		}
		if (!/^\d+$/.test(String(ownerId ?? ""))) return false;
		const sent = Array.isArray(storage.get("connSent")) ? storage.get("connSent") : [];
		if (sent.includes(n.id)) return true;
		try {
			await api.call("sendMessage", {
				chat_id: ownerId,
				text: renderConnNotice(n),
				parse_mode: "HTML",
				link_preview_options: { is_disabled: true },
			});
		} catch (err) {
			log("warn", `telegram: a reconnect notice wasn't sent (${cut(String(err?.description ?? err?.message ?? err), 160)})`);
			return false;
		}
		storage.set("connSent", [...sent, n.id].slice(-CONN_SENT_KEEP));
		return true;
	};
}

// ---------------------------------------------------------------------------
// Chatting with a role (telegram-coo): the owner's messages go to a role's home chat (the COO's),
// its answers come back here, and each morning it sends a short brief.
// ---------------------------------------------------------------------------

/** What a photo, voice note or file gets. */
export const ONLY_TEXT = "Only text messages for now.";
/** The morning brief's time is in this time zone. */
export const BRIEF_ZONE = "America/Los_Angeles";
/** No answer this long after asking for the brief -> one line saying there's none today. */
export const BRIEF_WAIT_MS = 45 * 60_000;
/** A brief missed at its time (pi was down) is still asked for until noon, or an hour after a later time. */
const BRIEF_LATEST_MIN = 12 * 60;
const BRIEF_TICK_MS = 10_000;
/** At most this many messages per answer; then "the rest is in the chat". */
export const REPLY_PARTS_MAX = 3;
const TYPING_EVERY_MS = 4_500;
const TYPING_MAX_MS = 10 * 60_000;
/** How many of the role's messages a reply is still recognised by. */
const CHAT_IDS_MAX = 300;
/** An answer is waited for this long; then its message is forgotten. */
const PENDING_MAX_MS = 24 * 60 * 60_000;
/** The owner's messages the role took are remembered this long (and at most ASKED_MAX of them): the
 *  answer to a question it asked another role for him comes back under his message. */
const ASKED_MAX_MS = 7 * 24 * 60 * 60_000;
const ASKED_MAX = 300;
/** Tests: a forced start time (ISO); the clock runs on from there. */
export const NOW_ENV = "PI_WEB_TELEGRAM_NOW";

/** Normal pre-send decision. Visibility alone never authorises Telegram delivery. */
export function replyMayGoToTelegram(r, { brief = false, knownOwner = false } = {}) {
	if (r?.cause === "plugin") return brief;
	if (r?.ownerChannel === "browser" || ("ownerChannel" in (r ?? {}) && r.ownerChannel !== "telegram")) return false;
	if (!knownOwner) return false; // no recipient/thread from an accepted Telegram input
	if (r?.cause === "telegram") return true;
	return r?.cause === "role" && r.forOwner === true;
}

/** The role's name in a sentence: "the COO" for a short id, else "the <id> role". */
export function roleName(id) {
	const s = String(id ?? "").trim();
	return s.length <= 3 ? `the ${s.toUpperCase()}` : `the ${s} role`;
}
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** "HH:MM" -> minutes after midnight; empty -> null (off); anything else -> NaN. */
export function parseClock(s) {
	const t = String(s ?? "").trim();
	if (!t) return null;
	const m = /^(\d{1,2}):(\d{2})$/.exec(t);
	if (!m) return Number.NaN;
	const h = Number(m[1]);
	const min = Number(m[2]);
	return h < 24 && min < 60 ? h * 60 + min : Number.NaN;
}

/** The date ("YYYY-MM-DD") and the minutes after midnight at a moment, in a time zone. */
export function zoneClock(ms, tz = BRIEF_ZONE) {
	const parts = new Intl.DateTimeFormat("en-CA", {
		timeZone: tz,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	}).formatToParts(new Date(ms));
	const p = (t) => parts.find((x) => x.type === t)?.value ?? "";
	return { date: `${p("year")}-${p("month")}-${p("day")}`, minutes: Number(p("hour")) * 60 + Number(p("minute")) };
}

/** The clock: real time, or a forced start (tests, NOW_ENV) that runs on from there. */
export function clockFrom(forced, realNow = Date.now) {
	const at = forced ? Date.parse(String(forced)) : Number.NaN;
	if (!Number.isFinite(at)) return realNow;
	const t0 = realNow();
	return () => at + (realNow() - t0);
}

/** What the morning brief asks the role for. */
export function briefRequest(date) {
	return [
		`Morning brief for the owner, ${date}. He reads it on his phone (Telegram), so keep it under about 300 words.`,
		"Use roles_overview to see every role's state, then write:",
		"1. The overall direction, in one or two sentences.",
		"2. Anything that needs the owner, first.",
		"3. One line for each role that did something since yesterday's brief.",
		"4. The quiet roles together, in one line.",
		`Start with "Morning brief, ${date}".`,
	].join("\n");
}

const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;

/** A markdown text in blocks: split at blank lines, a fenced code block kept whole. */
function blocksOf(src) {
	const out = [];
	let cur = [];
	let fence = "";
	for (const line of String(src ?? "")
		.replace(/\r\n?/g, "\n")
		.split("\n")) {
		if (fence) {
			cur.push(line);
			const m = /^\s*(`{3,}|~{3,})\s*$/.exec(line);
			if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = "";
			continue;
		}
		const open = FENCE_OPEN.exec(line);
		if (open) {
			fence = open[1];
			cur.push(line);
			continue;
		}
		if (!line.trim()) {
			if (cur.length) out.push(cur.join("\n"));
			cur = [];
			continue;
		}
		cur.push(line);
	}
	if (cur.length) out.push(cur.join("\n"));
	return out;
}

/**
 * An answer as Telegram messages: the plugin's own markdown formatting, split between blocks so
 * each message fits, at most maxParts of them; more = there was more than fits.
 */
export function splitReply(src, { budget = TEXT_BUDGET, maxParts = REPLY_PARTS_MAX } = {}) {
	const fits = (s) => visibleLength(toTelegramHtml(s)) <= budget;
	const pieces = [];
	for (const block of blocksOf(src)) {
		if (fits(block)) {
			pieces.push(block);
			continue;
		}
		// Too long for one message: by lines (a code block keeps its fences in each piece).
		const lines = block.split("\n");
		const open = FENCE_OPEN.exec(lines[0] ?? "");
		const fenced = open && lines.length > 1 && /^\s*(`{3,}|~{3,})\s*$/.test(lines[lines.length - 1]);
		const inner = fenced ? lines.slice(1, -1) : lines;
		const wrap = fenced ? (s) => `${lines[0]}\n${s}\n${lines[lines.length - 1]}` : (s) => s;
		let cur = "";
		for (const line of inner) {
			const next = cur ? `${cur}\n${line}` : line;
			if (fits(wrap(next))) {
				cur = next;
				continue;
			}
			if (cur) pieces.push(wrap(cur));
			cur = "";
			if (fits(wrap(line))) {
				cur = line;
				continue;
			}
			// One line longer than a message: in slices.
			let rest = line;
			while (rest) {
				let n = Math.min(rest.length, budget);
				while (n > 1 && !fits(wrap(rest.slice(0, n)))) n = Math.floor(n * 0.8);
				pieces.push(wrap(rest.slice(0, n)));
				rest = rest.slice(n);
			}
		}
		if (cur) pieces.push(wrap(cur));
	}
	const parts = [];
	let cur = "";
	for (const p of pieces) {
		const next = cur ? `${cur}\n\n${p}` : p;
		if (cur && !fits(next)) {
			parts.push(cur);
			cur = p;
		} else cur = next;
	}
	if (cur) parts.push(cur);
	return { parts: parts.slice(0, maxParts).map((p) => toTelegramHtml(p)), more: parts.length > maxParts };
}

/** What the chat keeps between restarts (storage key "chat"). */
export function loadChatStore(storage) {
	const s = storage?.get?.("chat", null) ?? {};
	return {
		// The role's messages here: a reply to one goes to the role.
		ids: Array.isArray(s.ids) ? s.ids.map(Number).filter((n) => n > 0) : [],
		// The owner's messages not yet taken by the role's chat: message id -> when.
		waiting: s.waiting && typeof s.waiting === "object" ? { ...s.waiting } : {},
		// Taken, answer not back yet: send id -> { to: the owner's message id, at }.
		pending: s.pending && typeof s.pending === "object" ? { ...s.pending } : {},
		// Taken (kept after the answer, ASKED_MAX_MS): send id -> { to, at }, so an answer to a question the
		// role asked another role for him (forOwner) comes back under his message.
		asked: s.asked && typeof s.asked === "object" ? { ...s.asked } : {},
		// The role's home chat, from its replies (for the link to it).
		file: typeof s.file === "string" ? s.file : "",
	};
}

/**
 * The chat with a role. fromOwner: the owner's text goes to the role's home chat as his message,
 * with "\u{1F4F1} " in front ("typing\u2026" shows meanwhile; a busy chat gets it after its turn, and
 * he's told). onReply: the role's last message of a turn that a Telegram message or the morning brief
 * started comes back, under his message when it answers one, in at most 3 messages. A turn another
 * role's message started stays in the chat, unless it is that role's reply to a question the role
 * asked for him (forOwner): then it comes back the same way, under his message, with a line saying
 * who answered.
 * tick: asks for the morning brief at its time, or says why there's none.
 *
 * Its own Telegram messages go one at a time, apart from the question bridge's, so a long wait for
 * a busy chat never holds a question up. Message text never goes in the log.
 *
 * storage keys: "chat" (see loadChatStore), "brief" ({date, askedAt, ids, state, alerted}).
 */
export function createChat({
	api,
	roles,
	storage,
	ownerId,
	routeTo = "",
	briefAt = "",
	webAppAddress = "",
	log = ignore,
	now = Date.now,
	sleep,
	store = loadChatStore(storage),
	setTimer = (fn, ms) => {
		const t = setInterval(fn, ms);
		t.unref?.();
		return t;
	},
	clearTimer = (t) => clearInterval(t),
}) {
	const owner = String(ownerId);
	const role = String(routeTo ?? "").trim();
	const on = Boolean(role);
	const name = roleName(role);
	const Name = capital(name);
	const briefMin = on ? parseClock(briefAt) : null;
	const briefOn = typeof briefMin === "number" && !Number.isNaN(briefMin);
	const wait = sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
	let closed = false;
	const { callHtml } = telegramCalls({ api, wait, log, closed: () => closed });

	const save = () => {
		const old = now() - PENDING_MAX_MS;
		for (const [k, p] of Object.entries(store.pending)) if (!(Number(p?.at) > old)) delete store.pending[k];
		for (const [k, at] of Object.entries(store.waiting)) if (!(Number(at) > old)) delete store.waiting[k];
		const oldAsk = now() - ASKED_MAX_MS;
		for (const [k, a] of Object.entries(store.asked)) if (!(Number(a?.at) > oldAsk)) delete store.asked[k];
		const asks = Object.keys(store.asked);
		for (const k of asks.slice(0, Math.max(0, asks.length - ASKED_MAX))) delete store.asked[k];
		if (store.ids.length > CHAT_IDS_MAX) store.ids.splice(0, store.ids.length - CHAT_IDS_MAX);
		storage.set("chat", store);
	};

	let chain = Promise.resolve();
	function enqueue(job) {
		const run = chain
			.then(() => (closed ? undefined : job()))
			.catch((err) => {
				log("warn", `telegram: ${err?.message ?? err}`);
			});
		chain = run;
		return run;
	}

	const under = (to) => (to ? { reply_parameters: { message_id: to, allow_sending_without_reply: true } } : {});
	async function sendHtml(html, to = 0) {
		const m = await callHtml("sendMessage", {
			chat_id: owner,
			text: html,
			link_preview_options: { is_disabled: true },
			...under(to),
		});
		const id = Number(m?.message_id) || 0;
		if (id) {
			store.ids.push(id);
			save();
		}
		return m;
	}
	/** One plain line from us (not the role), in order with the rest. */
	const line = (text, to = 0, linkHtml = "") => enqueue(() => sendHtml(`${escapeHtml(text)}${linkHtml}`, to));
	/** owner-contacts (Roles D3): tell the app whether a reply to these send ids reached his Telegram. */
	const noteSent = (ids, ok) => {
		try {
			if (ids.length) roles?.noteSent?.(ids.map(String), ok);
		} catch {
			// display only: never in the way of a reply
		}
	};
	const openLink = () => {
		const link = chatLink(webAppAddress, store.file);
		return link ? ` <a href="${escapeHtml(link)}">Open the chat</a>` : "";
	};

	// "typing\u2026" while the role works on one of his messages (Telegram shows it for 5 seconds).
	const typing = new Map();
	let typingTimer = null;
	function typingTick() {
		const t = now();
		for (const [to, since] of typing) if (t - since > TYPING_MAX_MS) typing.delete(to);
		if (!typing.size || closed) {
			if (typingTimer) clearTimer(typingTimer);
			typingTimer = null;
			return;
		}
		Promise.resolve()
			.then(() => api.call("sendChatAction", { chat_id: owner, action: "typing" }))
			.catch(ignore);
	}
	function startTyping(to) {
		typing.set(to, now());
		if (!typingTimer) typingTimer = setTimer(typingTick, TYPING_EVERY_MS);
		typingTick();
	}
	function stopTyping(to) {
		typing.delete(to);
		if (!typing.size && typingTimer) {
			clearTimer(typingTimer);
			typingTimer = null;
		}
	}

	// A very fast turn can finish before roles.send resolves with its id. Hold its reply until
	// that receipt is bound to the owner's Telegram message (or to the brief).
	let sendsInFlight = 0;
	const earlyReplies = [];
	function finishSend() {
		sendsInFlight--;
		for (const r of earlyReplies.splice(0)) onReply(r);
	}

	function fromOwner(msg, text) {
		if (closed || !on) return;
		const to = Number(msg?.message_id) || 0;
		if (to) {
			store.waiting[to] = now();
			save();
		}
		startTyping(to);
		log("info", `telegram: the owner's message ${to} goes to ${role} (${text.length} characters)`);
		let told = false;
		sendsInFlight++;
		const failed = (why) => {
			delete store.waiting[to];
			save();
			stopTyping(to);
			log("warn", `telegram: message ${to} didn't reach ${role}: ${why}`);
			line(`Couldn't send it to ${name}: ${why}.`, to);
		};
		Promise.resolve()
			.then(() =>
				roles.send(role, `\u{1F4F1} ${text}`, {
					via: "telegram",
					onQueued: () => {
						if (told || closed) return;
						told = true;
						log("info", `telegram: ${role} is busy; message ${to} goes in after its turn`);
						line(`${Name} is busy right now: your message goes in right after its current turn.`, to);
					},
				}),
			)
			.then(
				(res) => {
					if (!res?.ok) return failed(oneLine(res?.error || "it didn't go through", 200));
					delete store.waiting[to];
					store.pending[res.id] = { to, at: now() };
					if (to) store.asked[res.id] = { to, at: now() };
					save();
				},
				(err) => failed(oneLine(err?.message || "it didn't go through", 200)),
			)
			.finally(finishSend);
	}

	// The morning brief.
	const briefState = () => storage.get("brief", null) ?? {};
	const setBrief = (patch) => storage.set("brief", { ...briefState(), ...patch });
	const briefWaitMin = Math.round(BRIEF_WAIT_MS / 60_000);
	const noBrief = (why) => {
		log("warn", `telegram: no morning brief today: ${why}`);
		line(`No morning brief today: ${why}.`);
	};

	async function askBrief(date) {
		setBrief({ date, askedAt: now(), ids: [], state: "asking", alerted: false });
		log("info", `telegram: asking ${role} for the morning brief (${date})`);
		sendsInFlight++;
		try {
			let res;
			try {
				res = await roles.send(role, briefRequest(date), { via: "plugin" });
			} catch (err) {
				res = { ok: false, error: err?.message || String(err) };
			}
			const b = briefState();
			if (b.date !== date || closed) return;
			if (res?.ok) {
				setBrief({ ids: [...(b.ids ?? []), res.id], state: b.state === "asking" ? "asked" : b.state });
				return;
			}
			if (b.state === "asking") {
				setBrief({ state: "failed", alerted: true });
				noBrief(oneLine(res?.error || "it didn't go through", 200));
			}
		} finally {
			finishSend();
		}
	}

	function tick() {
		if (closed || !briefOn) return;
		const t = now();
		const { date, minutes } = zoneClock(t);
		const b = briefState();
		if (b.date !== date) {
			if (minutes >= briefMin && minutes < Math.max(BRIEF_LATEST_MIN, briefMin + 60)) void askBrief(date);
			return;
		}
		if ((b.state === "asking" || b.state === "asked") && !b.alerted && t - (Number(b.askedAt) || t) >= BRIEF_WAIT_MS) {
			setBrief({ state: "missed", alerted: true });
			noBrief(
				b.state === "asking"
					? `${name}'s chat stayed busy for ${briefWaitMin} minutes`
					: `${name} hasn't answered in ${briefWaitMin} minutes`,
			);
		}
	}

	function onReply(r) {
		if (closed || !on || r?.role !== role) return;
		const ids = Array.isArray(r.ids) ? r.ids.map(String) : [];
		if (typeof r.file === "string" && r.file && r.file !== store.file) {
			store.file = r.file;
			save();
		}
		const b = briefState();
		const brief = ids.some((id) => (b.ids ?? []).includes(id));
		if (
			sendsInFlight &&
			ids.length &&
			!brief &&
			!ids.some((id) => store.pending[id]) &&
			(r.cause === "telegram" || r.cause === "plugin")
		) {
			earlyReplies.push(r);
			if (earlyReplies.length > CHAT_IDS_MAX) earlyReplies.shift();
			return;
		}
		const text = String(r.text ?? "");
		if (brief) setBrief({ state: r.error || !text.trim() ? "failed" : "done", alerted: true });
		// A turn another role's message started stays in the chat, never here (owner, 2026-10-06: "No I dont
		// want to read agent to agent messages at all"), unless it is that role's reply to a question the
		// role asked for him (forOwner; owner, 2026-10-06: "Yes, answers to my questions").
		const forOwner = r.cause === "role" && r.forOwner === true;
		const ownerIds = forOwner ? (Array.isArray(r.ownerIds) ? r.ownerIds : []) : ids;
		const knownOwner = ownerIds.some((id) => {
			const a = store.asked[String(id)] ?? store.pending[String(id)];
			return a && Number(a.to) > 0 && Number(a.at) > now() - ASKED_MAX_MS;
		});
		if (!replyMayGoToTelegram(r, { brief, knownOwner })) {
			if (r.cause === "role") log("info", `telegram: ${role} answered another role's message (not sent, ${text.length} characters)`);
			return;
		}
		if (r.cause === "role" && !forOwner) {
			log("info", `telegram: ${role} answered another role's message (not sent, ${text.length} characters)`);
			return;
		}
		// A plugin's turn only when it's our brief (another plugin's sends get their own answers); the
		// turns started in the browser, or by the app itself, stay in the chat.
		// replyMayGoToTelegram above checked channel provenance and our own accepted-send receipts.
		let to = 0;
		for (const id of ids) {
			const p = store.pending[id];
			if (!p) continue;
			if (!to) to = Number(p.to) || 0;
			stopTyping(Number(p.to) || 0);
			delete store.pending[id];
		}
		// forOwner: under the owner's message the question was asked for, when it's still known.
		if (forOwner && !to) {
			const oldAsk = now() - ASKED_MAX_MS;
			for (const id of Array.isArray(r.ownerIds) ? r.ownerIds.map(String) : []) {
				const a = store.asked[id] ?? store.pending[id];
				if (a && Number(a.to) && Number(a.at) > oldAsk) {
					to = Number(a.to);
					break;
				}
			}
		}
		save();
		const roles = Array.isArray(r.answeredBy) ? r.answeredBy.map(String).filter(Boolean) : [];
		const who = roles.length ? roles.map(roleName).join(" and ") : "another role";
		log(
			"info",
			`telegram: ${role} answered (${brief ? "the morning brief" : forOwner ? `for the owner, after ${roles.join("+") || "a role"}` : r.cause}, ${text.length} characters${r.error ? ", failed" : ""})`,
		);
		if (r.error) {
			const why = oneLine(r.error, 300);
			if (brief) return noBrief(`${name}'s turn failed (${why})`);
			if (forOwner) return line(`${Name} couldn't finish after ${who} answered: ${why}.`, to, openLink());
			return line(`${Name} couldn't finish: ${why}.`, to, openLink());
		}
		if (!text.trim()) {
			if (brief) return noBrief(`${name} finished without writing a brief`);
			if (forOwner) return line(`${Name} finished without writing an answer after ${who} answered.`, to, openLink());
			return line(`${Name} finished without writing an answer.`, to, openLink());
		}
		// forOwner: one short line in front saying who answered.
		const lead = forOwner ? `<i>${escapeHtml(`${Name}, after ${who} answered:`)}</i>\n\n` : "";
		// owner-contacts: set once every part went out (a failed send leaves it false).
		let sent = false;
		enqueue(async () => {
			const { parts, more: splitMore } = splitReply(text, lead ? { budget: TEXT_BUDGET - lead.length } : {});
			const more = splitMore || r.cut;
			for (let i = 0; i < parts.length; i++) {
				const link = more && i === parts.length - 1 ? chatLink(webAppAddress, store.file) : null;
				const rest =
					more && i === parts.length - 1
						? `\n\n<i>The rest is in the chat${link ? `: <a href="${escapeHtml(link)}">open it</a>` : "."}</i>`
						: "";
				await sendHtml((i === 0 ? lead : "") + parts[i] + rest, i === 0 ? to : 0);
			}
			sent = true;
		});
		// owner-contacts: the queue runs in order, so this runs after the send above, failed or not.
		enqueue(async () => noteSent(ownerIds, sent));
	}

	let briefTimer = null;
	return {
		on,
		name,
		briefAt: briefOn ? String(briefAt).trim() : "",
		/** One of the role's messages here (a reply to it goes to the role). */
		owns: (messageId) => store.ids.includes(Number(messageId)),
		fromOwner,
		onReply,
		tick,
		/** Starts the brief's clock. restarted: pi started, so messages left on their way are lost: say so. */
		start({ restarted = false } = {}) {
			if (!on) return;
			if (restarted) {
				const lost = Object.keys(store.waiting).map(Number).filter(Boolean);
				const cutOff = [...new Set(Object.values(store.pending).map((p) => Number(p?.to) || 0))].filter(Boolean);
				store.waiting = {};
				store.pending = {};
				save();
				for (const to of lost) line(`pi restarted before your message reached ${name}: please send it again.`, to);
				for (const to of cutOff)
					line(
						`pi restarted while ${name} was on your message: its answer will be in the chat, not here.`,
						to,
						openLink(),
					);
			}
			if (briefOn && !briefTimer) briefTimer = setTimer(tick, BRIEF_TICK_MS);
			tick();
		},
		/** Resolves when everything queued so far has gone out (tests). */
		idle: () => chain,
		close() {
			closed = true;
			earlyReplies.length = 0;
			if (briefTimer) clearTimer(briefTimer);
			briefTimer = null;
			if (typingTimer) clearTimer(typingTimer);
			typingTimer = null;
			typing.clear();
		},
		/** For tests. */
		store,
	};
}

// ---------------------------------------------------------------------------
// Owner notices: the telegram_send tool and the "telegram:send" plugin-bus topic (Ops #627)
// ---------------------------------------------------------------------------

/** The agent tool's name and the plugin-bus topic other plugins send on. */
export const SEND_TOOL = "telegram_send";
export const SEND_TOPIC = "telegram:send";

/**
 * The link under a notice: an http(s) address as it is, or a path starting with "/" on the web
 * app's address. { href } when it works, { error } when it can't, {} when there is none.
 */
export function noticeHref(url, webAppAddress) {
	const u = String(url ?? "").trim();
	if (!u) return {};
	if (u.startsWith("/") && !u.startsWith("//")) {
		const base = String(webAppAddress ?? "").trim();
		if (!base) return { error: `can't link ${cut(u, 100)}: no web app address is set in the Telegram settings` };
		try {
			const full = new URL(u, base);
			if (full.protocol !== "https:" && full.protocol !== "http:") throw new Error("not web");
			return { href: full.toString() };
		} catch {
			return { error: `can't link ${cut(u, 100)}: the web app address in the Telegram settings isn't a web address` };
		}
	}
	const href = /^https?:\/\//i.test(u) ? safeHref(u) : "";
	return href ? { href } : { error: `url must start with http://, https:// or /; got ${cut(u, 100)}` };
}

/**
 * Sends the owner one notice: an optional italic sender line, the text (markdown, in as many
 * messages as it needs, at most REPLY_PARTS_MAX) and an optional link at the end. Only ever to
 * ownerId. Never throws: { ok: true, messageId, messageIds } or { ok: false, error }.
 */
export async function sendOwnerNotice({ api, ownerId, webAppAddress = "", log = ignore, wait }, req) {
	const text = typeof req?.text === "string" ? req.text.trim() : "";
	if (!text) return { ok: false, error: "text is required" };
	if (!api || !/^\d+$/.test(String(ownerId ?? "")))
		return { ok: false, error: "Telegram isn't set up (bot token and owner id)" };
	const link = noticeHref(req?.url, webAppAddress);
	if (link.error) return { ok: false, error: link.error };
	const from = oneLine(plainText(typeof req?.from === "string" ? req.from : ""), 100);
	const head = from ? `<i>${escapeHtml(from)}:</i>\n\n` : "";
	const label = oneLine(plainText(typeof req?.linkLabel === "string" ? req.linkLabel : ""), 100) || "Open";
	const foot = link.href ? `\n\n<a href="${escapeHtml(link.href)}">${escapeHtml(label)}</a>` : "";
	const budget = TEXT_BUDGET - visibleLength(head) - visibleLength(foot) - 40;
	const { parts, more } = splitReply(text, { budget: Math.max(500, budget) });
	if (!parts.length) return { ok: false, error: "text is required" };
	const { callHtml } = telegramCalls({ api, wait: wait ?? ((ms) => new Promise((r) => setTimeout(r, ms))), log });
	const messageIds = [];
	try {
		for (let i = 0; i < parts.length; i++) {
			const last = i === parts.length - 1;
			const html = `${i === 0 ? head : ""}${parts[i]}${last && more ? "\n\n<i>(cut: too long for Telegram)</i>" : ""}${last ? foot : ""}`;
			const m = await callHtml("sendMessage", {
				chat_id: ownerId,
				text: html,
				link_preview_options: { is_disabled: true },
			});
			messageIds.push(m?.message_id ?? null);
		}
	} catch (err) {
		const why = cut(String(err?.message ?? err), 300);
		log("warn", `telegram: a notice to the owner failed: ${why}`);
		return { ok: false, error: `Telegram refused it: ${why}`, ...(messageIds.length ? { messageIds } : {}) };
	}
	log(
		"info",
		`telegram: sent notice from ${from || "unknown"} (${text.length} characters) as message ${messageIds.join(", ")}`,
	);
	return { ok: true, messageId: messageIds[0], messageIds };
}

/** The telegram_send tool's parameters (JSON Schema). */
const SEND_TOOL_PARAMETERS = {
	type: "object",
	properties: {
		text: { type: "string", description: "The message for the owner (markdown or plain text)." },
		url: {
			type: "string",
			description: "Optional link at the end: http(s) address, or a path starting with / on the web app.",
		},
		linkLabel: { type: "string", description: 'The link\'s label (default "Open").' },
		from: { type: "string", description: "Optional sender name, shown in italics above the text." },
	},
	required: ["text"],
	additionalProperties: false,
};

// ---------------------------------------------------------------------------
// The plugin
// ---------------------------------------------------------------------------

/** The settings' defaults (as in manifest.json), for a host that doesn't fill them in. */
const DEFAULT_ROUTE_TO = "coo";
const DEFAULT_BRIEF_AT = "06:30";

export default {
	activate(host) {
		let current = null;
		// telegram-coo: what the chat keeps between restarts; shared by the chats a settings change makes.
		let chatStore = loadChatStore(host.storage);
		let firstStart = true;
		const now = clockFrom(process.env[NOW_ENV]);
		const task = host.registerBackgroundTask({
			id: "telegram-bot",
			label: "\u{1F4E8} Telegram",
			status: "starting",
			stop: () => {
				stopAll();
				setStatus("stopped (save the settings to start again)");
			},
		});
		let lastStatus = "";
		/** telegram-coo: where messages go and the brief's time, after the bot's own status. */
		let statusNote = "";
		function setStatus(st) {
			const status = `${st}${statusNote}`;
			if (status === lastStatus) return;
			lastStatus = status;
			try {
				task.update({ status });
			} catch {
				/* ignore */
			}
		}
		const log = (level, ...args) => {
			try {
				host.log(level, ...args);
			} catch {
				/* ignore */
			}
		};

		function stopAll() {
			const c = current;
			current = null;
			if (!c) return;
			try {
				c.offAsks?.();
			} catch {
				/* ignore */
			}
			try {
				c.offReplies?.();
			} catch {
				/* ignore */
			}
			try {
				c.offConn?.();
			} catch {
				/* ignore */
			}
			clearInterval(c.timer);
			clearInterval(c.ticketTimer);
			c.tickets?.close();
			c.poller?.stop();
			c.bridge?.close();
			c.chat?.close();
		}

		function start() {
			stopAll();
			const restarted = firstStart;
			firstStart = false;
			let s = {};
			try {
				s = host.getSettings?.() ?? {};
			} catch {
				s = {};
			}
			statusNote = "";
			if (s.enabled === false) {
				setStatus("off");
				return;
			}
			const token = String(s.botToken ?? "").trim();
			const ownerId = String(s.ownerId ?? "").trim();
			if (!token || !/^\d+$/.test(ownerId)) {
				const missing = [!token && "the bot token", !/^\d+$/.test(ownerId) && "your Telegram id"].filter(Boolean);
				setStatus(`not set up: add ${missing.join(" and ")} in the settings`);
				return;
			}
			// A new bot starts over: its update numbers and messages have nothing to do with the old one's.
			const botId = token.split(":")[0];
			if (host.storage.get("bot") !== botId) {
				host.storage.set("bot", botId);
				host.storage.delete("offset");
				host.storage.delete("sent");
				host.storage.delete("gone");
				host.storage.delete("chat");
				chatStore = loadChatStore(host.storage);
			}
			const api = createTelegramApi({ base: process.env[API_BASE_ENV] || API_BASE_DEFAULT, token });
			const webAppAddress = String(s.webAppAddress ?? "").trim();
			// telegram-coo: the owner's messages go to a role (empty setting, or a host without roles: off).
			const routeTo = host.roles?.send ? String(s.routeTo ?? DEFAULT_ROUTE_TO).trim() : "";
			const briefAt = String(s.briefAt ?? DEFAULT_BRIEF_AT).trim();
			const chat = createChat({
				api,
				roles: host.roles,
				storage: host.storage,
				ownerId,
				routeTo,
				briefAt,
				webAppAddress,
				log,
				now,
				store: chatStore,
			});
			if (chat.on) {
				const briefNote = chat.briefAt
					? ` \u00B7 brief at ${chat.briefAt}`
					: briefAt
						? " \u00B7 no brief: its time isn't HH:MM"
						: "";
				statusNote = ` \u00B7 messages go to ${routeTo}${briefNote}`;
			}
			const bridge = createBridge({
				api,
				asks: host.asks,
				storage: host.storage,
				ownerId,
				webAppAddress,
				log,
				chat,
				now,
			});
			const c = { bridge, chat, notice: { api, ownerId, webAppAddress, log } };
			current = c;
			if (chat.on) c.offReplies = host.roles.onReply((r) => chat.onReply(r));
			// While we listen, a chat with no browser open waits for an answer instead of refusing.
			c.offAsks = host.asks.on((ev) => bridge.onAskEvent(ev));
			// reconnect-trace: the "Reconnecting" episodes the owner asked to hear about (Ops #157).
			c.offConn = host.connNotices?.on?.(createConnNotifier({ api, ownerId, storage: host.storage, log })) ?? null;
			const ticketCall = piWorksClient(process.env.PIWORKS_TG_BRIDGE_KEY_FILE);
			if (ticketCall) {
				c.tickets = ticketChannel({ call: ticketCall, api, storage: ticketJournal(process.env.PIWORKS_TG_BRIDGE_KEY_FILE), bot: botId, owner: ownerId, isOwner: isOwnerMessage, escapeHtml });
				c.ticketTimer = setInterval(() => {void c.tickets.tick().catch(() => log('warn','piWorks ticket bridge unavailable'));}, 15000);
				c.ticketTimer.unref?.();
			}
			c.poller = createPoller({
				captureTicketReply: (update) => c.tickets?.capture(update),
				api,
				storage: host.storage,
				onUpdate: (u) => bridge.handleUpdate(u),
				onStatus: (st) => {
					if (current === c) setStatus(st);
				},
				onFatal: () => {
					// The token is refused: stop listening, so chats don't wait on a bot that can't reach you.
					if (current !== c) return;
					try {
						c.offAsks?.();
					} catch {
						/* ignore */
					}
					c.offAsks = null;
					clearInterval(c.timer);
				},
				log,
			});
			c.poller.start();
			chat.start({ restarted });
			void bridge.resync("pi restarted");
			c.timer = setInterval(() => void bridge.resync("it went away"), RESYNC_MS);
			c.timer.unref?.();
			setStatus("connecting");
		}

		/** Ops #627: a notice to the owner, through the bot as it is set up now (never the token). */
		const notify = async (req) => {
			const n = current?.notice;
			if (!n) {
				let s = {};
				try {
					s = host.getSettings?.() ?? {};
				} catch {
					s = {};
				}
				return {
					ok: false,
					error:
						s.enabled === false
							? "Telegram is off in its settings"
							: "Telegram isn't set up (bot token and owner id)",
				};
			}
			return sendOwnerNotice(n, req);
		};
		const offTool =
			host.registerAgentTool?.({
				name: SEND_TOOL,
				label: "Telegram",
				description:
					"Send the owner a message on Telegram (only to him, through the pi bot), with an optional link and sender name.",
				promptSnippet: "telegram_send: send the owner a Telegram message (text, optional url/linkLabel/from)",
				parameters: SEND_TOOL_PARAMETERS,
				async execute(_id, params, _signal, _onUpdate, context) {
					const r = webOnlyNotice(context) ?? (await notify(params ?? {})); // another owner's chat: not sent (Ops #973)
					const text = r.ok
						? `Sent to the owner on Telegram (message ${r.messageIds.join(", ")}).`
						: `Not sent: ${r.error}`;
					return { content: [{ type: "text", text }], details: r, ...(r.ok || r.routed_to ? {} : { isError: true }) };
				},
			}) ?? null;
		// Other plugins: host.events.emit("telegram:send", { text, url?, linkLabel?, from? }).
		const offBus =
			host.events?.on?.(SEND_TOPIC, (ev) => {
				if (ev?.topic && ev.topic !== SEND_TOPIC) return;
				const p = ev?.payload && typeof ev.payload === "object" ? ev.payload : {};
				const from = typeof p.from === "string" && p.from.trim() ? p.from : ev?.from;
				void notify({ text: p.text, url: p.url, linkLabel: p.linkLabel, from }).then((r) => {
					if (!r.ok) log("warn", `telegram: "${SEND_TOPIC}" from ${ev?.from ?? "?"} not sent: ${r.error}`);
				});
			}) ?? null;

		start();
		const offSettings = host.onSettingsChanged?.(() => start());
		return () => {
			for (const off of [offSettings, offTool, offBus]) {
				try {
					off?.();
				} catch {
					/* ignore */
				}
			}
			stopAll();
			try {
				task.unregister();
			} catch {
				/* ignore */
			}
		};
	},
};
