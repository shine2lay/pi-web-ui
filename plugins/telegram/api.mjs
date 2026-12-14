// ---------------------------------------------------------------------------
// Telegram Bot API client
// ---------------------------------------------------------------------------

export const API_BASE_DEFAULT = "https://api.telegram.org";
const CALL_TIMEOUT_MS = 10_000;
/** Delays used by the legacy retry policy, and for proven pre-write failures in once mode. */
export const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];
const ONCE_MAX_RETRY_AFTER_S = 30;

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

// Trusted transport signal, not a translation of a fetch error code. Native fetch does not give
// this proof; a connect-capable adapter may only throw it if no part of the request was written.
export class TelegramPreWriteError extends Error {}

// Only the once response parser creates this, after validating Telegram's refusal envelope.
class TelegramNoticeRejection extends Error {
	constructor(retryAfter = 0) {
		super("Telegram refused the notice");
		this.retryAfter = retryAfter;
	}
}

/** call(method, params, {signal, timeoutMs, once}) -> result. Errors never contain the token. */
export function createTelegramApi({ base = API_BASE_DEFAULT, token, fetchImpl = globalThis.fetch }) {
	const secret = String(token ?? "");
	const root = `${String(base).replace(/\/+$/, "")}/bot${secret}/`;
	const scrub = (s) =>
		secret
			? String(s ?? "")
					.split(secret)
					.join("<token>")
			: String(s ?? "");
	async function call(method, params = {}, { signal, timeoutMs = CALL_TIMEOUT_MS, once = false } = {}) {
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
					// A redirect (e.g. 307) could replay the POST inside fetch itself.
					...(once ? { redirect: "error" } : {}),
				});
			} catch (err) {
				if (once) {
					if (err instanceof TelegramPreWriteError) throw new TelegramPreWriteError();
					throw new Error("Telegram send outcome is unknown");
				}
				const why = ctl.signal.aborted && !signal?.aborted ? "timed out" : (err?.message ?? err);
				throw new TelegramError(method, 0, scrub(why));
			}
			let data = null;
			try {
				data = await res.json();
			} catch {
				data = null;
			}
			if (once) {
				if (res.ok && data?.ok === true) return data.result;
				const status = res.status;
				// Bare status codes and timeout replies don't establish a Telegram refusal.
				if (status >= 400 && status < 500 && status !== 408 && data?.ok === false && data.error_code === status) {
					if (status !== 429) throw new TelegramNoticeRejection();
					const delay = data.parameters?.retry_after;
					if (Number.isSafeInteger(delay) && delay > 0) throw new TelegramNoticeRejection(delay);
				}
				throw new Error("Telegram send outcome is unknown");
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

// Same bot, recipient and transport as legacy notices, without legacy retries or HTML fallback.
// Up to four attempts, within the control caller's 150 s wait (4 x 10 s + 3 x 30 s).
export async function sendOwnerNoticeOnce(api, params, wait, log) {
	const uncertain = { ok: false, error: "Telegram send outcome is unknown", maybeSent: true };
	for (let attempt = 0; ; attempt++) {
		let m;
		try {
			m = await api.call("sendMessage", { ...params, parse_mode: "HTML" }, { once: true });
		} catch (err) {
			const refused = err instanceof TelegramNoticeRejection;
			const preWrite = err instanceof TelegramPreWriteError;
			if (!refused && !preWrite) return uncertain;
			// If the server asks for more than the retry budget, stop rather than retry early.
			const delay = preWrite
				? RETRY_DELAYS_MS[attempt]
				: err.retryAfter <= ONCE_MAX_RETRY_AFTER_S
					? err.retryAfter * 1000
					: 0;
			if (attempt >= RETRY_DELAYS_MS.length || !delay)
				return { ok: false, error: preWrite ? "Telegram request was not written" : "Telegram refused the notice" };
			await wait(delay);
			continue;
		}
		const id = m?.message_id;
		if (!Number.isSafeInteger(id) || id <= 0) return uncertain;
		log("info", `telegram: sent notice to the owner as message ${id}`);
		return { ok: true, messageId: id, messageIds: [id] };
	}
}
