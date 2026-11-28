/** Owner-approved temporary feature withdrawal. Never completes or retries an inbox effect. */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { samePath } from "./identities.js";
import { InboxLedger } from "./inbox-ledger.js";
import { readHomeMessages } from "./inbox-home-reader.js";
import type { InboxRuntimePorts } from "./inbox-runtime.js";
import { roleMessagesHourlyExempt } from "./role-message-limits.js";
import type { RoleMessageSender, RoleMessageSendInput } from "./role-messages.js";

export type HomeInboxMode = "priority" | "temporary_native_baseline";
export const INSTALLED_HOME_INBOX_MODE: HomeInboxMode = "temporary_native_baseline";
const HOUR_MS = 60 * 60 * 1000;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** Read-only pin authority survives disabled execution. Missing/torn history fails pruning closed. */
export function nativeBaselinePins(ledgerFile: string): ReadonlySet<string> {
	if (!existsSync(ledgerFile)) throw new Error("E_RPI_UNKNOWN: ledger unavailable for retention");
	return new Set(
		new InboxLedger(ledgerFile)
			.read()
			.map((line) => line.key)
			.filter((key) => key.startsWith("rm:"))
			.map((key) => key.slice(3)),
	);
}

export class NativeInboxBaseline {
	private cutoff: { digest: string; at: number; writer: string } | undefined;
	constructor(
		private readonly ports: InboxRuntimePorts,
		private readonly homes: () => readonly { id: string; homeChat?: string | null }[],
	) {}

	start(): void {
		if (this.cutoff) return;
		nativeBaselinePins(this.ports.ledgerFile);
		readHomeMessages(this.ports.roleMessagesFile); // unknown source cannot authorize the cutover
		const writer = this.ports.guard.nativeWriterToken();
		if (!writer || !this.ports.messages.nativeSourceCurrent())
			throw new Error("Native baseline writer/source unavailable");
		this.cutoff = { digest: hash(new InboxLedger(this.ports.ledgerFile).read()), at: this.ports.now(), writer };
	}

	/** Called synchronously by native send at its actual effect boundary, not only by the tool wrapper. */
	refusal(sender: RoleMessageSender, input: RoleMessageSendInput): string | undefined {
		try {
			if (!this.cutoff) return "Temporary native baseline unavailable: cutover not ready";
			if (this.ports.guard.nativeWriterToken() !== this.cutoff.writer || !this.ports.messages.nativeSourceCurrent())
				return "Temporary native baseline held: writer/source continuity unavailable";
			if (!this.ports.guard.nativeActorCurrent(sender))
				return "Temporary native baseline held: current actor unavailable";
			const lines = new InboxLedger(this.ports.ledgerFile).read();
			if (!existsSync(this.ports.ledgerFile) || hash(lines) !== this.cutoff.digest)
				return "Temporary native baseline held: inbox ledger changed after cutover";
			const guard = sender.guard;
			const home = this.homes().find((h) => h.id === sender.role)?.homeChat;
			if (!guard || !home || guard.isHome !== samePath(sender.file, home))
				return "Temporary native baseline held: current actor binding unavailable";
			if (input.kind === "reply" && !guard.isHome)
				return "Temporary native baseline held: reply requires current HOME actor";
			if (!Number.isSafeInteger(sender.handling) || sender.handling < 0 || typeof guard.lastUserText !== "string")
				return "Temporary native baseline held: handling depth unavailable";
			const causal = this.ports.messages.causalityOf(sender.file, guard.lastUserText);
			if (causal.kind === "unknown" || (causal.kind === "none" && sender.handling !== 0))
				return "Temporary native baseline held: causality unknown";
			if (causal.kind === "record" && sender.handling !== causal.record.chain)
				return "Temporary native baseline held: handling depth contradicts source";
			if (input.kind === "reply") {
				const original = typeof input.replyTo === "string" ? this.ports.messages.byId(input.replyTo) : undefined;
				if (!original || original.peer || original.to.role !== sender.role || input.to !== original.from.role)
					return "Temporary native baseline held: original ownership/target unavailable";
				if (lines.some((line) => line.key === `rm:${original.id}` && line.op === "effect_intent"))
					return "Temporary native baseline held: historical inbox effect remains query-only";
			}
			// Native retention keeps every capped-role last-hour row. Until this writer has observed a
			// whole policy window, missing pre-cutover accounting is NOT assumed to be zero.
			const elapsed = this.ports.now() - this.cutoff.at;
			if (elapsed < 0 || (!roleMessagesHourlyExempt(sender.role) && elapsed < HOUR_MS))
				return "Temporary native baseline held: rolling accounting window not yet complete";
			return undefined;
		} catch {
			return "Temporary native baseline held: canonical cutover evidence unavailable";
		}
	}
}
