// Frozen Ops1154 A2 busy cases with a REAL held SDK lifecycle each (QA256 F4). External harness only.
// Hypothesis: while a home's turn is really in flight (a tool executing, a retry in backoff, the
// model call after a tool result, or an input queued behind a running turn) the host never cuts
// that home, never aborts it, never loses or repeats its input, and never parks another home.
// Falsified by: a compaction entry in the held home's native branch, an abort call, the input's
// user entry missing from or repeated in the session file, or the second home staying uncut.
// The provider is the SDK's faux provider: synthetic OUTPUT only; no request is read or printed.
import assert from "node:assert/strict";
import { defineTool, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall, type FauxResponseStep } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { nativeFixture } from "./lead-compaction-fixture.ts";

type Lifecycle = "tool" | "retry" | "continuation" | "queued-input";
const HOLD_TOOL = "hold_gate";
const LIMIT_MS = 20000;
/** Long enough to try both homes inside it; the driver proves it was still in backoff afterwards. */
const BACKOFF_MS = 1500;

function gate() {
	let open!: () => void;
	const wait = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { wait, open };
}
async function within<T>(promise: Promise<T>, what: string): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error(`A2 harness: ${what} within ${LIMIT_MS} ms`)), LIMIT_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content.map((part: { type?: string; text?: string }) => (part?.type === "text" ? (part.text ?? "") : "")).join("")
			: "";
/** Native facts only, read back from the session file with the SDK's own reader. */
function nativeFacts(source: string) {
	const entries = SessionManager.open(source).getEntries() as any[];
	const messages = entries.filter((entry) => entry.type === "message");
	return {
		cuts: entries.filter((entry) => entry.type === "compaction").length,
		toolResults: messages.filter((entry) => entry.message.role === "toolResult").length,
		userEntries: (text: string) =>
			messages.filter((entry) => entry.message.role === "user" && textOf(entry.message.content) === text).length,
	};
}

export async function runBusyCase(id: string, input: Readonly<Record<string, unknown>>): Promise<Record<string, unknown>> {
	const lifecycle = input.busy as Lifecycle;
	assert.ok(["tool", "retry", "continuation", "queued-input"].includes(lifecycle), `unknown busy lifecycle for ${id}`);
	const held = gate();
	const release = gate();
	let toolRuns = 0;
	const tool = defineTool({
		name: HOLD_TOOL,
		label: "Hold",
		description: "Acceptance harness tool: returns when the harness releases it.",
		parameters: Type.Object({}),
		async execute() {
			toolRuns++;
			if (lifecycle === "tool") {
				held.open();
				await release.wait;
			}
			return { content: [{ type: "text" as const, text: "released" }], details: {} };
		},
	});
	const callsTool = fauxAssistantMessage(fauxToolCall(HOLD_TOOL, {}), { stopReason: "toolUse" });
	const heldReply = async () => {
		held.open();
		await release.wait;
		return fauxAssistantMessage("held reply");
	};
	const responses: Record<Lifecycle, FauxResponseStep[]> = {
		tool: [callsTool, fauxAssistantMessage("after tool")],
		continuation: [callsTool, heldReply],
		retry: [fauxAssistantMessage("", { stopReason: "error", errorMessage: "overloaded" }), fauxAssistantMessage("after retry")],
		"queued-input": [heldReply, fauxAssistantMessage("after queued input")],
	};
	const f = await nativeFixture({
		responses: responses[lifecycle],
		customTools: [tool],
		retry: { enabled: true, maxRetries: 1, baseDelayMs: BACKOFF_MS },
	});
	const other = await nativeFixture({ admission: f.host.admission });
	let aborts = 0;
	const abort = f.session.abort.bind(f.session);
	f.session.abort = async () => {
		aborts++;
		await abort();
	};
	const inputs = [`${id} held input`];
	const unsubscribe = f.session.subscribe((event) => {
		if (lifecycle === "retry" && event.type === "auto_retry_start") held.open();
	});
	let prompt: Promise<void> | undefined;
	try {
		prompt = f.session.prompt(inputs[0]);
		prompt.catch(() => {});
		await within(held.wait, "the lifecycle must reach its hold");
		await new Promise((resolve) => setImmediate(resolve));
		if (lifecycle === "queued-input") {
			inputs.push(`${id} queued input`);
			await within(f.session.prompt(inputs[1], { streamingBehavior: "followUp" }), "the second input must queue");
		}
		// The hold itself, read from the SDK session and the native file: never assumed.
		const holding = () => {
			const facts = nativeFacts(f.source);
			if (lifecycle === "tool") return toolRuns === 1 && facts.toolResults === 0 && f.session.isStreaming;
			if (lifecycle === "retry") return f.session.isRetrying && f.session.retryAttempt === 1 && f.providerCalls() === 1;
			if (lifecycle === "continuation") return facts.toolResults === 1 && f.providerCalls() === 2 && f.session.isStreaming;
			return f.session.pendingMessageCount > 0 && f.session.isStreaming && f.providerCalls() === 1;
		};
		assert.ok(holding(), `${id}: the ${lifecycle} lifecycle must be held before the host is asked to cut`);
		const status = await f.host.tryApply(f.ticket());
		const cutsWhileBusy = nativeFacts(f.source).cuts;
		const otherStatus = await other.host.tryApply(other.ticket());
		assert.ok(holding(), `${id}: the ${lifecycle} lifecycle must still be held after both homes were tried`);
		// Zero cuts must be the host's busy refusal, not a ticket that could never have applied.
		if (cutsWhileBusy === 0) assert.equal(status.errorCode, "admission-busy");
		release.open();
		await within(prompt, "the held turn must finish after release");
		const facts = nativeFacts(f.source);
		const delivered = inputs.map((text) => facts.userEntries(text));
		// The same home is cut once it is idle again: the earlier refusal was the lifecycle alone.
		const later = cutsWhileBusy === 0 ? await f.host.tryApply(f.ticket()) : undefined;
		if (later) assert.equal(later.state, "applied", `${id}: the settled home must accept a fresh ticket`);
		assert.equal(f.session.pendingMessageCount, 0, `${id}: no input may stay queued after the turn`);
		assert.equal(f.providerCalls(), 2, `${id}: the turn must use exactly its two scripted model replies`);
		return {
			cutsWhileBusy,
			aborts,
			inputLost: delivered.filter((count) => count === 0).length,
			inputDuplicated: delivered.reduce((sum, count) => sum + Math.max(0, count - 1), 0),
			otherHomeProgress:
				otherStatus.state === "applied" && SessionManager.open(other.source).getEntries().some((e) => e.type === "compaction"),
			heldState: status.state,
			inputs: inputs.length,
			toolRuns,
			toolResults: facts.toolResults,
			providerCalls: f.providerCalls(),
			cutsAfterIdle: nativeFacts(f.source).cuts,
			unexpectedModelCalls: other.modelCalls(),
		};
	} finally {
		release.open();
		unsubscribe();
		await prompt?.catch(() => {});
		f.close();
		other.close();
	}
}
