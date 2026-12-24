/**
 * roles-watch: pushes the Roles page's overview to the windows that watch it (the page gets everything, the top
 * bar only the count). It looks again on a timer and on pokes, and sends only what changed. Split out of
 * roles-overview.ts (Backend #15), which still exports these names.
 */

import type { ServerMessage, UiRolesOverview } from "./protocol.js";

// ---------------------------------------------------------------------------
// Pushing it: to the windows that watch (the page: everything; the top bar: the count)
// ---------------------------------------------------------------------------

export interface RolesWatchOptions {
	/** How often to look again while a Roles page is open / while only top bars watch. */
	fullMs?: number;
	countMs?: number;
	/** Unchanged: a page still hears "checked at" this often. */
	heartbeatMs?: number;
	/** Several changes close together make one look. */
	debounceMs?: number;
	log?: (line: string) => void;
}

/** A kept copy older than this (no window watched for a while, Ops #1842) isn't what a new watch waits on: it is shown
 *  with its time, the top bar's count waits for a new one, and the look starts at once. */
export const ROLES_COPY_YOUNG_MS = 60_000;

/** owner-requester (Ops #1051): what one window's viewer `V` is shown of an overview (the page and its count). */
export type RolesView<V> = (overview: UiRolesOverview, viewer: V) => UiRolesOverview;

/**
 * One window's watch. A full watcher's first overview may be the last one built (sent at once on watch); the window
 * counts its data as current only once a later check reaches it (pages-live, Ops #244), so the first look that
 * finishes after the watch confirms it even when nothing changed, instead of leaving it to the heartbeat.
 */
interface RolesWatcher<V> {
	full: boolean;
	/** Whose window it is (owner-requester, Ops #1051). */
	viewer: V;
	/** The count of asks it was last sent (count-only watchers hear only a change). */
	asks: number | null;
	send: (msg: ServerMessage) => void;
	/** checkedAt of the first overview this window got; null until it got one. */
	firstAt: number | null;
	/** A newer check reached it after its first overview. */
	confirmed: boolean;
}

/** The windows watching the roles, keyed by their socket: looks again on a timer and on pokes. */
export class RolesWatch<K, V = undefined> {
	private readonly watchers = new Map<K, RolesWatcher<V>>();
	private timer: ReturnType<typeof setTimeout> | null = null;
	private running: Promise<void> | null = null;
	private again = false;
	private last: { overview: UiRolesOverview; json: string; checkedAt: number; heard: number } | null = null;
	private lastError: string | null = null;
	private stopped = false;
	private readonly o: Required<Omit<RolesWatchOptions, "log">> & Pick<RolesWatchOptions, "log">;

	constructor(
		private readonly read: () => Promise<UiRolesOverview>,
		opts: RolesWatchOptions = {},
		private readonly view: RolesView<V> = (overview) => overview,
	) {
		this.o = {
			fullMs: opts.fullMs ?? 3_000,
			countMs: opts.countMs ?? 10_000,
			heartbeatMs: opts.heartbeatMs ?? 30_000,
			debounceMs: opts.debounceMs ?? 300,
			log: opts.log,
		};
	}

	/** This window wants everything (full) or just the count; it gets what is known at once. */
	watch(key: K, full: boolean, send: (msg: ServerMessage) => void, ...viewer: V extends undefined ? [] : [V]): void {
		const watcher: RolesWatcher<V> = {
			full,
			send,
			viewer: viewer[0] as V,
			asks: null,
			firstAt: null,
			confirmed: false,
		};
		this.watchers.set(key, watcher);
		const last = this.last;
		const young = !!last && Date.now() - last.checkedAt < ROLES_COPY_YOUNG_MS;
		if (last) {
			if (full) this.sendOverview(watcher, last.overview, last.checkedAt);
			else if (young) this.sendCount(watcher, last.overview, true);
			if (full) watcher.firstAt = last.checkedAt;
		}
		this.schedule(young ? this.o.debounceMs : 0);
	}

	/** The count of asks `w`'s viewer is shown of `overview`. */
	private asksFor(w: RolesWatcher<V>, overview: UiRolesOverview): number {
		return this.view(overview, w.viewer).asks.length;
	}

	private sendOverview(w: RolesWatcher<V>, overview: UiRolesOverview, checkedAt: number): void {
		const shown = this.view(overview, w.viewer);
		w.asks = shown.asks.length;
		w.send({ type: "roles", overview: shown, asks: w.asks, checkedAt });
	}

	/** A top bar's count, when it changed for its viewer (or `always`). */
	private sendCount(w: RolesWatcher<V>, overview: UiRolesOverview, always = false): void {
		const asks = this.asksFor(w, overview);
		if (!always && w.asks === asks) return;
		w.asks = asks;
		w.send({ type: "roles", asks });
	}

	drop(key: K): void {
		this.watchers.delete(key);
		if (!this.watchers.size && this.timer) {
			clearTimeout(this.timer);
			this.timer = null;
		}
	}

	/** Something changed (role messages, a chat's state): look again soon. */
	poke(): void {
		if (this.watchers.size) this.schedule(this.o.debounceMs);
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		this.watchers.clear();
	}

	get watching(): number {
		return this.watchers.size;
	}

	/** Windows with the Roles page itself open (not only the top bars): usage-accounting builds W5 for them. */
	get fullWatching(): number {
		let n = 0;
		for (const w of this.watchers.values()) if (w.full) n++;
		return n;
	}

	private schedule(ms: number): void {
		if (this.stopped || !this.watchers.size) return;
		if (this.running) {
			this.again = true;
			return;
		}
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.look();
		}, ms);
		this.timer.unref?.();
	}

	/**
	 * pages-fresh (Ops #245): the background refresher's round. Looks now, whether or not a window watches, and
	 * keeps the overview as the copy a new watch is answered with (with its time), sent only where it changed,
	 * like any look. While a look is under way it waits for that one instead; a copy younger than
	 * `skipYoungerMs` (a watching window's look made it) is taken as it is. Returns the overview it has, or null
	 * when the look failed.
	 */
	async refresh(skipYoungerMs = 0): Promise<UiRolesOverview | null> {
		if (this.stopped) return null;
		const last = this.last;
		if (!this.running && last && this.lastError === null && Date.now() - last.checkedAt < skipYoungerMs)
			return last.overview;
		await (this.running ?? this.look(true));
		return this.lastError === null ? (this.last?.overview ?? null) : null;
	}

	/** Looks once (tests call it directly); `always` (pages-fresh): even with no window watching. */
	look(always = false): Promise<void> {
		if (this.running) {
			this.again = true;
			return this.running;
		}
		this.running = (async () => {
			try {
				let first = true;
				do {
					this.again = false;
					await this.lookOnce(first && always);
					first = false;
				} while (this.again && !this.stopped && this.watchers.size);
			} finally {
				this.running = null;
				const full = [...this.watchers.values()].some((w) => w.full);
				this.schedule(full ? this.o.fullMs : this.o.countMs);
			}
		})();
		return this.running;
	}

	private async lookOnce(always = false): Promise<void> {
		if (!always && !this.watchers.size) return;
		let overview: UiRolesOverview;
		try {
			overview = await this.read();
		} catch (err) {
			const error = (err as Error)?.message || String(err);
			if (error !== this.lastError) this.o.log?.(`[roles] couldn't make the overview: ${error}`);
			this.lastError = error;
			for (const w of this.watchers.values()) if (w.full) w.send({ type: "roles", asks: w.asks ?? 0, error });
			return;
		}
		this.lastError = null;
		const { at: _at, ...rest } = overview;
		const json = JSON.stringify(rest);
		const prev = this.last;
		const now = overview.at;
		if (prev && prev.json === json) {
			prev.checkedAt = now;
			const beat = now - prev.heard >= this.o.heartbeatMs;
			if (beat) prev.heard = now;
			for (const w of this.watchers.values()) {
				if (!w.full) {
					if (w.asks === null) this.sendCount(w, prev.overview); // it waited for this look
					continue;
				}
				const confirms = !w.confirmed && w.firstAt !== null && now > w.firstAt;
				if (!beat && !confirms) continue;
				w.send({ type: "roles", asks: w.asks ?? this.asksFor(w, prev.overview), checkedAt: now });
				if (confirms) w.confirmed = true;
			}
			return;
		}
		this.last = { overview, json, checkedAt: now, heard: now };
		for (const w of this.watchers.values()) {
			if (w.full) {
				this.sendOverview(w, overview, now);
				if (w.firstAt === null) w.firstAt = now;
				else if (now > w.firstAt) w.confirmed = true;
			} else this.sendCount(w, overview);
		}
	}
}
