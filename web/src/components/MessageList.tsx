import {
	Fragment,
	useCallback,
	useEffect,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { flushSync } from "react-dom";

import type { CSSProperties, ReactNode } from "react";
import { FiArrowDown } from "react-icons/fi";
import type { PromptAttachment, ToolStatus, UiExchangeDigest, UiMessage, UiState } from "../types";
import { Message, asText, type EditAdmission } from "./Message";
import { Markdown } from "./Markdown";

import { collectQuestionAttachments } from "../question-attachments";
import { isFoldCard, type FoldedView } from "../message-window";

import { parseSkillBlock } from "../skill-block";
import { CollapsedMessage } from "./CollapsedMessage";
import { ExchangeFoldRow } from "./ExchangeFoldRow";
import { hasVisibleText, planExchangeFolds, textOnly, type ExchangeFold, type FoldLead } from "../exchange-fold";
import { LazyMount } from "./LazyMount";
import {
	applyPlan,
	contentFingerprint,
	estimateMessageHeight,
	getPlaceholderHeight,
	pickAlways,
	planWindow,
	syncInitialHidden,
	visibleTextLength,
	type HeightEntry,
	type WinRect,
} from "../lazy-window";
import { planQnWindow, QN_WINDOW } from "../qn-window";
import { SearchBar } from "./SearchBar";
import { classifyScroll } from "./scroll-classify";
import { renderSlotToolbar } from "../slot-toolbar";
import { useT } from "../i18n";
import { isExportableMessage, setExportMessageCatalog, useExportImage } from "../export-image-state";
import { SaveImageDialog } from "./SaveImageDialog";
import { attachmentsLandedIds, type PendingSend, runStartingFor } from "../pending-sends";
import {
	ownerOnly,
	planChatQuiet,
	quietTurnSummary,
	quietUnder,
	type QuietRun,
	type QuietSwitches,
} from "../quiet-turns";
import { isRoleMessageOpen, NoticeTurnRow, RoleMessageRow, useRoleMessageOpenVersion } from "./RoleMessageRow";
import { roleMessageViewOf } from "../role-message-text";
import { defaultFoldLine } from "../default-fold";
import {
	earlierPageGeneration,
	hasEarlierMessages,
	scrollAfterPrepend,
	subscribeEarlierPageCancellation,
	type HistoryFields,
} from "../history-paging";
import { SelectionQuoteButton } from "./SelectionQuoteButton";
import { SuggestionChips } from "./SuggestionChips";
import type { ActionSuggestion } from "../action-suggestions";

/** Stable shared empty map — passing this (instead of a fresh Map) lets
 *  React.memo skip messages that have no live tool output to show. */
const EMPTY_LIVE = new Map<string, { toolName: string; text: string }>();

/**
 * Messages beyond the most recent KEEP_RECENT are rendered as cheap collapsed
 * summary rows (no Markdown / thinking / tool output) until clicked. Only kicks
 * in once the chat grows past COLLAPSE_MIN, so short conversations are untouched.
 */
const KEEP_RECENT = 15;
const COLLAPSE_MIN = 30;
/** Grace window after a programmatic scroll during which onScroll ignores
 *  negative scrollTop jumps from our own snap() re-asserts.
 *
 *  PRIMARY discriminator for layout shifts vs user intent is now the
 *  scrollHeight delta: user wheel-up never changes content height, while a
 *  layout collapse (tool card finalize, message trim, placeholder swap)
 *  always does. The grace window remains as a backstop for
 *  jump-while-growing races (scrollToBottom snap() firing during appends),
 *  and is re-stamped by the layout-shift re-assert.
 *
 *  Effective protection window is ~850ms, not 250ms: each snap() re-stamps
 *  progUntilRef to fireTime+250ms, and snaps keep firing through the 600ms
 *  re-assert timer, so the grace runs until ~600+250 = ~850ms. */
const PROGRAMMATIC_SCROLL_GRACE_MS = 250;

/** Fork (sealed-tests): a scroll event this soon after the user's own upward input (wheel up,
 *  finger drag down, PageUp/ArrowUp/Home) is the user leaving the bottom (classifyScroll userInput).
 *  A busy page delivers the wheel's scroll event late, so the window is generous. */
const USER_SCROLL_INTENT_MS = 500;

/** 惰性窗口化缓冲带：视口上下各多保留 1200px 的真实内容再开始收起。 */
const LAZY_MARGIN = 1200;
/** 底部常驻区高度预算（px）：贴底滚动 / 流式输出区域零占位延迟，
 *  但按累计高度截断——单条巨型消息不允许把常驻区撑成半个文档。 */
const ALWAYS_BUDGET = 960;

/** 压缩进行中的常驻进度条：toast 会自动消失，而摘要 LLM 调用可能持续
 *  数十秒——这里跟随快照 compaction 字段常驻显示，并用 startedAt 滴答
 *  累计耗时，让用户知道压缩正在进行而不是卡死。 */
/** 排队/插队消息：和用户消息同结构（msg-user 气泡 + Markdown），仅多一个
 *  状态 tag + 右上角移除键，待服务端真正下发后变为正式用户消息。 */
function QueuedMessage({
	kind,
	text,
	index,
	onRemoveQueued,
	onRecallQueued,
}: {
	kind: "steer" | "followUp";
	text: string;
	/** Position in queue.steering / queue.followUp — the ✕ removes THIS bubble. */
	index: number;
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
	/** 撤回：把这条排队/插队消息从队列里取回，文字放回输入框（可编辑后重发）。 */
	onRecallQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
}) {
	const t = useT();
	return (
		<div className="msg msg-user msg-queued" data-role="user">
			<div className="msg-meta">
				<span className="msg-role">{t("role.user")}</span>
				<span className={`queued-tag ${kind === "steer" ? "steer" : "follow"}`}>
					{kind === "steer" ? t("queueSteerTag") : t("queueFollowTag")}
				</span>
				<div className="msg-queued-actions">
					{onRecallQueued && (
						<button
							type="button"
							className="msg-queued-recall"
							title={t("queueRecallTip")}
							aria-label={t("queueRecallTip")}
							onClick={() => onRecallQueued(kind, text, index)}
						>
							↩
						</button>
					)}
					{onRemoveQueued && (
						<button
							type="button"
							className="msg-queued-remove"
							title={t("queueRemoveTip")}
							aria-label={t("queueRemoveTip")}
							onClick={() => onRemoveQueued(kind, text, index)}
						>
							✕
						</button>
					)}
				</div>
			</div>
			<div className="msg-body">
				<div className="msg-text">
					<Markdown text={text} hardBreaks />
				</div>
			</div>
		</div>
	);
}

/** optimistic-send: a message this window sent that the server hasn't confirmed yet (see
 *  web/src/pending-sends.ts). The same bubble as the user's own message, so the server's copy takes
 *  its place without a jump, but faded and with "Sending…" where the time goes. While the AI works
 *  it looks like a queued message (that is where the server puts it). "Not sent": the reason, Retry,
 *  and ×, which takes it out and puts the text back in the input box. */
function PendingMessage({
	pending,
	queued,
	starting,
	attachmentsShown,
	onRetry,
	onRemove,
}: {
	pending: PendingSend;
	queued: boolean;
	/** The last copy on its way to an idle chat, "working" after it: it carries the caret the server's
	 *  copy shows at the start of the run (Message: streaming && isLast), so both are the same height. */
	starting: boolean;
	/** The chat already shows this send's pictures and files as cards: don't show them twice. */
	attachmentsShown: boolean;
	onRetry?: (id: string) => void;
	onRemove?: (id: string) => void;
}) {
	const t = useT();
	const failed = pending.status === "failed";
	const text = pending.text;
	// One line: same layout as the real bubble, whose copy key sits inline (an invisible slot keeps
	// the height equal, so the swap doesn't move anything).
	const oneLiner = !text.includes("\n");
	const atts = attachmentsShown ? [] : (pending.attachments ?? []);
	return (
		<div
			className={`msg msg-user msg-pending${queued ? " msg-queued" : ""}${failed ? " msg-pending-failed" : ""}`}
			data-role="user"
			data-pending-id={pending.id}
			data-pending-status={pending.status}
		>
			<div className="msg-meta">
				<span className="msg-role">{t("role.user")}</span>
				{failed ? (
					<span className="pending-tag failed" title={pending.reason}>
						{t(pending.uncertain ? "deliveryUnknownTag" : "notSentTag")}
					</span>
				) : (
					<span className="pending-tag sending">{t("sendingTag")}</span>
				)}
				{failed && (
					<div className="msg-queued-actions">
						{onRetry && (
							<button
								type="button"
								className="msg-pending-retry"
								title={t(pending.uncertain ? "checkSendStatusTip" : "retrySendTip")}
								onClick={() => onRetry(pending.id)}
							>
								{t(pending.uncertain ? "checkSendStatus" : "retrySend")}
							</button>
						)}
						{onRemove && (
							<button
								type="button"
								className="msg-queued-remove msg-pending-remove"
								title={t("removeUnsentTip")}
								aria-label={t("removeUnsentTip")}
								onClick={() => onRemove(pending.id)}
							>
								✕
							</button>
						)}
					</div>
				)}
			</div>
			<div className="msg-body">
				{atts.length > 0 && (
					<div className="msg-pending-atts">
						{atts.map((a, i) =>
							a.imageData ? (
								<img
									key={i}
									className="msg-pending-img"
									src={`data:${a.mimeType ?? "image/png"};base64,${a.imageData}`}
									alt={a.name ?? ""}
								/>
							) : (
								<span key={i} className="msg-pending-file">
									{a.name || a.path.split("/").pop() || a.path}
								</span>
							),
						)}
					</div>
				)}
				{text && (
					<div className={`msg-text${oneLiner ? " single" : ""}`}>
						{oneLiner ? (
							<>
								<div className="msg-text-main">
									<Markdown text={text} hardBreaks />
								</div>
								<span className="msg-text-copy msg-pending-copy-slot" aria-hidden="true" />
							</>
						) : (
							<Markdown text={text} hardBreaks />
						)}
					</div>
				)}
				{starting && <span className="stream-cursor" />}
			</div>
			{failed && pending.reason && <div className="msg-pending-reason">{pending.reason}</div>}
		</div>
	);
}

/** optimistic-send: "working" after a message that is still on its way (the server runs the add-ons'
 *  "before the AI starts" steps first). No start time: the real row counts from the real message. */
function pendingWorkingFold(id: string): ExchangeFold {
	return {
		key: `pending:${id}`,
		hidden: [],
		answers: [],
		turns: 0,
		thinking: 0,
		toolCalls: 0,
		live: true,
		status: "working",
	};
}
const noFoldToggle = () => {};
const EMPTY_PENDING: readonly PendingSend[] = [];

function CompactionBanner({ compaction }: { compaction: NonNullable<UiState["compaction"]> }) {
	const t = useT();
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, []);
	const elapsed = Math.max(0, Math.floor((Date.now() - compaction.startedAt) / 1000));
	const reason =
		compaction.reason === "manual"
			? t("compactingReasonManual")
			: compaction.reason === "overflow"
				? t("compactingReasonOverflow")
				: t("compactingReasonThreshold");
	return (
		<div className="compact-notice" role="status">
			<span className="compact-pulse" />
			<span className="compact-text">
				{t("compactingContext")} · {elapsed}s
			</span>
			<span className="compact-reason">{reason}</span>
		</div>
	);
}

/** rewind-to-here：回退进行中（换分支 + 给跳过部分写摘要，可能几十秒）。同压缩条的样子。 */
function RewindBanner({ startedAt }: { startedAt: number }) {
	const t = useT();
	const [, setTick] = useState(0);
	useEffect(() => {
		const timer = setInterval(() => setTick((n) => n + 1), 1000);
		return () => clearInterval(timer);
	}, []);
	const elapsed = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
	return (
		<div className="compact-notice rewind-notice" role="status">
			<span className="compact-pulse" />
			<span className="compact-text">
				{t("rewindingNow")} · {elapsed}s
			</span>
		</div>
	);
}

/** 字节 → 「42 MB」（与服务端 rewind.ts 的 formatMb 同口径）。 */
function formatMb(bytes: number): string {
	const mb = bytes / (1024 * 1024);
	return `${mb >= 10 ? mb.toFixed(0) : mb.toFixed(1)} MB`;
}

/**
 * rewind-to-here：「对话太大，发不出去」卡片（UiState.tooBig）。大白话说清多大、几张图、上限多少，
 * 按钮回到保留部分 ≤ 24 MB 的最新一条（服务端挑），原始报错收在「详情」里。
 */
function TooBigCard({ tooBig, onFit }: { tooBig: NonNullable<UiState["tooBig"]>; onFit?: () => void }) {
	const t = useT();
	const s = tooBig.suggest;
	return (
		<div className="too-big-card" role="alert">
			<div className="too-big-title">{t("tooBigTitle")}</div>
			<p className="too-big-size">
				{tooBig.kind === "tokens"
					? t("tooBigTokens", {
							size: formatMb(tooBig.bytes),
							images: tooBig.images,
							window: tooBig.contextWindow ? tooBig.contextWindow.toLocaleString() : "?",
						})
					: t("tooBigBytes", {
							size: formatMb(tooBig.bytes),
							images: tooBig.images,
							limit: formatMb(tooBig.limitBytes),
						})}
			</p>
			{s ? (
				<>
					<p className="too-big-suggest">
						{t("tooBigSuggest", {
							snippet: s.text || "…",
							count: s.dropCount,
							size: formatMb(s.keepBytes),
							images: s.keepImages,
						})}
					</p>
					<div className="too-big-actions">
						<button type="button" className="chip primary too-big-go" disabled={!onFit} onClick={() => onFit?.()}>
							{t("tooBigGoBack")}
						</button>
						<span className="too-big-hint">{t("tooBigPickHint")}</span>
					</div>
				</>
			) : (
				<p className="too-big-suggest">{t("tooBigNoSuggest")}</p>
			)}
			<details className="msg-error-details">
				<summary>{t("tooBigDetails")}</summary>
				<pre>{tooBig.errorText}</pre>
			</details>
		</div>
	);
}

function hasToolCall(m: UiMessage): boolean {
	return m.content.some((b) => b.type === "toolCall");
}

/** exchange-fold：折叠行插在它锚定的那条消息前面（flatMap 摊平成一层，消息仍按 id 协调，不重挂）。 */
function withRow(row: ReactNode, el: ReactNode): ReactNode[] {
	return row ? [row, el] : [el];
}

const NO_QUIET_SWITCHES: QuietSwitches = {};

/** quiet-turns: a user message's text (the row's preview, the role-message header). */
function plainTextOf(m: UiMessage): string {
	let out = "";
	for (const b of m.content) if (b.type === "text" && typeof b.text === "string") out += b.text;
	return out;
}

/** quiet-turns: how a message in a closed quiet turn is drawn. "row": the turn's one row (its first
 *  message); "keep": only its calls for the owner; "hide": not at all. `lead`: a row goes first (the turn
 *  began before the loaded messages and no earlier piece shows its row). */
interface QuietPlace {
	role: "row" | "keep" | "hide";
	run: QuietRun;
	key: string;
	lead?: boolean;
}

interface MessageListProps {
	/** 消息工具条条目（message.actions 槽位：内置 + 插件的最终结果）。 */
	uiMessageActions?: import("../ui-slots").UiSlotEntry[];
	/** 消息右键菜单条目（contextmenu.message 槽位）。 */
	uiContextMessage?: import("../ui-slots").UiSlotEntry[];
	/** 工具卡的工具名右键菜单条目（contextmenu.toolcall 槽位）。 */
	uiContextToolCall?: import("../ui-slots").UiSlotEntry[];
	/** 空对话占位区条目（chat.empty 槽位：插件条目 + identities 的宿主身份选择，无条目时不渲染）。 */
	uiChatEmpty?: import("../ui-slots").UiSlotEntry[];
	/** identities: draws the host entries of chat.empty that have their own UI (the identity picker);
	 *  see renderSlotToolbar's renderHostEntry. */
	renderHostSlotEntry?: (entry: import("../ui-slots").UiSlotEntry) => import("react").ReactNode | undefined;
	/** 条目的动作分发（view 切视图 / action 交给插件）。 */
	onUiAction?: (item: import("../ui-slots").UiSlotEntry) => void;
	state: UiState;
	liveOutputs: ReadonlyMap<string, { toolName: string; text: string }>;
	toolStatuses: ReadonlyMap<string, ToolStatus>;
	/** Legacy source compatibility only; Message never treats this as admission. */
	onEdit?: (messageId: string, text: string, attachments?: PromptAttachment[]) => void;
	/** App-owned exact original-target/attachment admission, forwarded unchanged. */
	onEditAdmit?: EditAdmission;
	/** Genuine parent-provided conversation/session generation. No fabricated default. */
	editContextKey?: string;
	/** Kill the running bash command from its tool card (agent run continues). */
	onKillBash?: () => void;
	/** Manually retry the last failed model call (forwarded to the red error
	 *  on the last message; sends the server `retry_last` message). */
	onRetry?: () => void;
	/** Remove one queued prompt (the ✕ on a pending bubble). `index` = bubble position. */
	onRemoveQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
	/** 撤回一条排队/插队消息（取回队列 + 文字回到输入框）。 */
	onRecallQueued?: (kind: "steer" | "followUp", text: string, index: number) => void;
	/** rewind-to-here：消息的「回到这里」（确认后发 rewind_to { messageId }）。 */
	onRewind?: (messageId: string) => void;
	/** rewind-to-here：「对话太大」卡片的按钮（rewind_to { fit }）。 */
	onRewindFit?: () => void;
	/** 思考文本是否换行（设置面板开关；false = 不换行横向滚动）。 */
	thinkingWrap?: boolean;
	/** 工具调用是否默认展开（设置面板开关；false = 默认折叠）。 */
	toolsWrap?: boolean;
	/** 工具结果图片直接显示（设置面板开关；false = 不渲染缩略图）。 */
	toolImages?: boolean;
	/** 全局搜索「会话」结果的跳转请求：目标会话 path + 命中消息锚点。
	 *  消息载入后定位到对应消息并滚动高亮，完成后回调 onJumpDone。 */
	jumpTarget?: { path: string; role: string; timestamp: number } | null;
	onJumpDone?: () => void;
	/** 向前取一截历史消息（chat-window-pagination）。beforeIndex = 当前窗口起点，
	 *  count 缺省为服务端的一屏。缺省（不传）= 不分页，按钮不出现。 */
	onLoadOlder?: (beforeIndex: number, count?: number) => void;
	/** 往前再取几轮摘要（exchange-digest）。beforeIndex = 最老一份摘要的下标（没有时 = 窗口起点）；
	 *  fromIndex = 一直取到这一轮（点导轨上很老的提问）。缺省 = 不取，按钮不出现。 */
	onLoadExchanges?: (beforeIndex: number, count?: number, fromIndex?: number) => void;
	/** acp-fold: the messages before the chat's newest fold the window holds ("Show older messages"). */
	folded?: FoldedView | null;
	/** acp-fold: fetch messages before the newest fold, before beforeIndex (the newest when left out).
	 *  Left out = no button. */
	onLoadFolded?: (beforeIndex?: number) => void;
	/** optimistic-send: this chat's messages the server hasn't confirmed yet, oldest first (drawn at the end). */
	pendingSends?: readonly PendingSend[];
	/** optimistic-send: Retry on a "Not sent" message. */
	onRetrySend?: (id: string) => void;
	/** optimistic-send: × on a "Not sent" message (takes it out; the text goes back to the input box). */
	onRemoveSend?: (id: string) => void;
	/** quiet-turns: the owner's switches for the kinds he decides on (Settings; absent = off). */
	quietSwitches?: QuietSwitches;
}

export function MessageList({
	state,
	quietSwitches,
	pendingSends = EMPTY_PENDING,
	onRetrySend,
	onRemoveSend,
	liveOutputs,
	toolStatuses,
	onEdit,
	onEditAdmit,
	editContextKey,
	onKillBash,
	onRetry,
	onRemoveQueued,
	onRecallQueued,
	onRewind,
	onRewindFit,
	thinkingWrap,
	toolsWrap,
	toolImages,
	jumpTarget,
	onJumpDone,
	onLoadOlder,
	onLoadExchanges,
	folded,
	onLoadFolded,
	uiMessageActions,
	uiContextMessage,
	uiContextToolCall,
	uiChatEmpty,
	renderHostSlotEntry,
	onUiAction,
}: MessageListProps) {
	const t = useT();
	const exportImage = useExportImage();
	// Real displayed IDs add cleanup fencing; they do NOT supply the missing
	// parent generation or authorize App to use the currently active session.
	const messageEditContextKey = editContextKey?.trim()
		? JSON.stringify([state.conversationId, state.sessionId, editContextKey])
		: undefined;
	const scrollRef = useRef<HTMLDivElement>(null);
	const pagingGeneration = useSyncExternalStore(
		subscribeEarlierPageCancellation,
		earlierPageGeneration,
		earlierPageGeneration,
	);
	const earlierRef = useRef<{
		generation: number;
		conversationId: string;
		sessionId: string;
		start: number;
		height: number;
		top: number;
		anchor: HTMLElement | null;
		y: number;
	} | null>(null);
	const loadEarlier = useCallback(() => {
		const el = scrollRef.current;
		const start = state.messagesStart ?? 0;
		if (!el || !onLoadOlder || !hasEarlierMessages(state) || state.exchanges) return;
		if (
			earlierRef.current?.conversationId === state.conversationId &&
			earlierRef.current.sessionId === state.sessionId &&
			earlierRef.current.generation === earlierPageGeneration() &&
			earlierRef.current.start === start
		)
			return;
		const anchor =
			Array.from(el.querySelectorAll<HTMLElement>("[data-msg-id]")).find(
				(node) => node.getBoundingClientRect().bottom > el.getBoundingClientRect().top,
			) ?? null;
		earlierRef.current = {
			generation: earlierPageGeneration(),
			conversationId: state.conversationId,
			sessionId: state.sessionId,
			start,
			height: el.scrollHeight,
			top: el.scrollTop,
			anchor,
			y: anchor?.getBoundingClientRect().top ?? 0,
		};
		stickRef.current = false;
		escapedRef.current = true;
		onLoadOlder(start, 30);
	}, [
		state.conversationId,
		state.sessionId,
		state.messagesStart,
		state.exchanges,
		(state as HistoryFields).historyWindow,
		onLoadOlder,
	]);
	useLayoutEffect(() => {
		const pending = earlierRef.current;
		const el = scrollRef.current;
		if (!pending || !el) return;
		if (pending.conversationId !== state.conversationId || pending.sessionId !== state.sessionId) {
			earlierRef.current = null;
			return;
		}
		if ((state.messagesStart ?? 0) >= pending.start) {
			if (pending.generation !== pagingGeneration) earlierRef.current = null;
			return;
		}
		// A reply may commit with a reconnect. Preserve its same-scope prepend's
		// anchor before retiring the old generation's otherwise unanswered request.
		// A DOM anchor also handles native browser anchoring (then the delta is zero).
		el.scrollTop = pending.anchor?.isConnected
			? el.scrollTop + pending.anchor.getBoundingClientRect().top - pending.y
			: scrollAfterPrepend(pending.top, pending.height, el.scrollHeight);
		prevStRef.current = el.scrollTop;
		prevScrollHeightRef.current = el.scrollHeight;
		progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		earlierRef.current = null;
	}, [state.messagesStart, state.conversationId, state.sessionId, pagingGeneration]);
	const [stickBottom, setStickBottom] = useState(true);
	const stickRef = useRef(true);
	/** 上一帧 scrollTop —— 判定滚动方向（向上 = 用户要离开底部）。 */
	const prevStRef = useRef(0);
	/** 上一帧 scrollHeight —— 布局塌缩/增长的判据（用户滚轮不会改变内容高度）。 */
	const prevScrollHeightRef = useRef(0);
	/** mobile-fixes: the list's own height and the screen's visible height at the last scroll event
	 *  (a scroll that comes with a new height is layout keeping the list in place, not the user). */
	const prevClientHRef = useRef(0);
	const prevViewHRef = useRef(0);
	/** 用户已主动离开底部：流式结束 / finalize 塌缩时不再自动吸回。 */
	const escapedRef = useRef(false);
	/** Timestamp until which scroll events are treated as programmatic. */
	const progUntilRef = useRef(0);
	/** Fork (sealed-tests): when the user last moved the list up by hand; touchY = last finger y. */
	const userUpAtRef = useRef(0);
	const touchYRef = useRef<number | null>(null);
	/** Messages the user expanded from the collapsed view — stay expanded. */
	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	/** exchange-fold 补丁：用户展开了的轮次（键 = 这一轮第一条消息的 id）。 */
	const [foldOpen, setFoldOpen] = useState<Set<string>>(() => new Set());
	const foldOpenRef = useRef(foldOpen);
	foldOpenRef.current = foldOpen;
	/** 会话内搜索栏（Ctrl+F / Cmd+F）。 */
	const [searchOpen, setSearchOpen] = useState(false);
	/** Persisted messages + the live in-progress assistant message (if any). */
	const messages = state.streamingMessage ? [...state.messages, state.streamingMessage] : state.messages;
	/**
	 * toolResult lookup, memoized on the messages array. The server keeps the
	 * array reference stable while the message set is unchanged, so this Map is
	 * rebuilt only when a new tool result actually arrives — not every snapshot.
	 */
	const toolResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of state.messages) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [state.messages]);
	/**
	 * Original attachments per user question (memoized on the stable messages
	 * array) — restored in the edit composer because the fork drops the
	 * attachment asides that follow the question. Pure logic lives in
	 * question-attachments.ts (unit-tested).
	 */
	const questionAttachments = useMemo(() => collectQuestionAttachments(state.messages), [state.messages]);
	/** acp-fold: the fold card "Show older messages" was last clicked above; what is held shows only above
	 *  that card (a newer fold, or the chat opened again, starts over). */
	const foldCardRef = useRef<string | null>(null);
	const foldedMessages = folded?.messages;
	const foldedResults = useMemo(() => {
		const m = new Map<string, UiMessage>();
		for (const msg of foldedMessages ?? []) {
			if (msg.role === "toolResult" && msg.toolCallId) m.set(msg.toolCallId, msg);
		}
		return m;
	}, [foldedMessages]);
	// system 消息不进渲染(见 serialize.ts)：去掉后再取末尾，否则空 SYSTEM 占住 isLast。
	const lastVisible = [...messages].reverse().find((m) => m.role !== "system");
	const lastId = lastVisible ? lastVisible.id : null;
	// rewind-to-here：确认条里的「跳过多少条」——与服务端 droppedMessageCount 同口径：这条之后的
	// 用户 + 助手消息（工具结果算在助手气泡里），回到用户消息时连它自己。窗口保留的是尾部，
	// 所以之后的消息都在 state.messages 里。走 ref：回调要稳定，不然每条 memo 的消息都白重渲。
	const rewindMsgsRef = useRef(state.messages);
	rewindMsgsRef.current = state.messages;
	const rewindDropCount = useCallback((messageId: string) => {
		const list = rewindMsgsRef.current;
		const i = list.findIndex((m) => m.id === messageId);
		if (i < 0) return 0;
		let n = list[i].role === "user" ? 1 : 0;
		for (let j = i + 1; j < list.length; j++) if (list[j].role === "user" || list[j].role === "assistant") n++;
		return n;
	}, []);
	const rewindBusy = state.isStreaming || !!state.compaction || !!state.rewinding;
	// optimistic-send: pi reports the run a moment before the message that starts it is in. Until then
	// the list is drawn as it was (not running), the faded copy with "working" after it at the end, so
	// nothing moves when the server's copy comes (see runStartingFor).
	const runStarting = useMemo(
		() => pendingSends.length > 0 && runStartingFor(pendingSends, state),
		[pendingSends, state],
	);
	const listStreaming = !!state.isStreaming && !runStarting;
	// "working" follows the newest message on its way while the AI isn't running yet.
	const lastSendingId = listStreaming ? undefined : pendingSends.findLast((p) => p.status === "sending")?.id;
	// Meanwhile the messages are drawn the way they will be once the server's copy is in and the run
	// has started (none of them last, buttons as during a run): the swap then changes nothing above.
	const sendingLook = lastSendingId !== undefined;
	const msgStreaming = listStreaming || sendingLook;
	// Only the last KEEP_RECENT persisted messages are fully rendered; older
	// ones collapse to summary rows (unless the user expanded them).
	const recentStart = state.messages.length > COLLAPSE_MIN ? Math.max(0, state.messages.length - KEEP_RECENT) : 0;

	// ---- exchange-fold（纯逻辑见 exchange-fold.ts）-------------------------
	// 每一轮的思考/工具调用/中间的话折成一行，只留提问和回答；点那一行展开整轮。
	// 消息数组引用稳定，流式增量不会重算。
	const hasStreamingMsg = !!state.streamingMessage;
	// exchange-digest：窗口从一轮中间开始时，服务端带来这一轮开头那一截的摘要（partial）。
	// 窗口里第一段接上它：同一个键（这一轮提问的 id），计数算上窗口之前的步骤。
	const leadDigest = useMemo(() => {
		const last = state.exchanges?.at(-1);
		return last?.partial && last.end === (state.messagesStart ?? 0) && last.head[0] ? last : undefined;
	}, [state.exchanges, state.messagesStart]);
	const foldLead = useMemo<FoldLead | undefined>(
		() =>
			leadDigest && {
				key: leadDigest.head[0].id,
				turns: leadDigest.turns,
				thinking: leadDigest.thinking,
				toolCalls: leadDigest.toolCalls,
				startTs: leadDigest.startTs,
			},
		[leadDigest],
	);
	const foldPlan = useMemo(
		() => planExchangeFolds(state.messages, { live: listStreaming, streaming: hasStreamingMsg, lead: foldLead }),
		[state.messages, listStreaming, hasStreamingMsg, foldLead],
	);
	/** 这条消息此刻被折起来了（所在那一轮没展开）。 */
	const foldHides = useCallback(
		(id: string) => {
			const f = foldPlan.byMsg.get(id);
			return !!f && foldPlan.role.get(id) === "hidden" && !foldOpen.has(f.key);
		},
		[foldPlan, foldOpen],
	);
	// ---- queue-fold (Ops #267, queue-report-fold.ts) ---------------------------------------------
	// The queue's reports (its notes and "[Queue] …" cards) show as one folded row wherever they are, until
	// clicked; then they stay open like any expanded row (the same `expanded` set). A task's plan and the
	// owner's messages stay open. Display only: the transcript and what the model reads don't change.
	// not-you-notices: terminal-bash-done notes fold the same way (default-fold.ts).
	const queueFolds = useMemo(() => {
		const s = new Set<string>();
		for (const m of state.messages) if (defaultFoldLine(m) !== null) s.add(m.id);
		return s;
	}, [state.messages]);
	/** 这条消息画成摘要行（超出最近 KEEP_RECENT 条的旧消息，上游省渲染的手段，点了才展开）。
	 *  exchange-fold：提问和回答一律完整显示——回答收成摘要行就得点开才看得到（用户明确不要），
	 *  而 KEEP_RECENT 把折起来的步骤也算在内，不排除的话除了最后一轮，每一轮的回答都会被收起。
	 *  助手消息只要不是折起来的步骤就是回答（没有折叠的一轮里那条纯文字回答也是）。
	 *  其它消息（展开那一轮里的步骤、附件、收尾后的提醒/压缩摘要、`!` 命令）照旧。 */
	const oldRow = useCallback(
		(i: number, m: UiMessage) =>
			queueFolds.has(m.id) ||
			(i < recentStart && m.role !== "user" && !(m.role === "assistant" && foldPlan.role.get(m.id) !== "hidden")),
		[recentStart, foldPlan, queueFolds],
	);
	/** 展开这条消息所在的那一轮（跳转 / 搜索 / 导出要看它时）。 */
	const openFoldOf = useCallback(
		(id: string) => {
			const f = foldPlan.byMsg.get(id);
			if (!f || foldPlan.role.get(id) !== "hidden") return;
			setFoldOpen((prev) => (prev.has(f.key) ? prev : new Set(prev).add(f.key)));
		},
		[foldPlan],
	);

	// ---- quiet-turns ----------------------------------------------------
	// A turn another agent began (a role's message, a Board order, kinds the owner switched on) shows as one
	// closed row: the incoming message's row plus what the turn sent. Open = the turn as before.
	const quietVersion = useRoleMessageOpenVersion();
	const quietSw = quietSwitches ?? NO_QUIET_SWITCHES;
	const quietRuns = useMemo(() => planChatQuiet(state.messages, state.quietLead), [state.messages, state.quietLead]);
	/** Rows the digests above the window already show (a turn there began in the digest's own head). */
	const digestQuietRows = useMemo(() => {
		const out = new Set<string>();
		for (const d of state.exchanges ?? []) if (d.quiet && !d.quiet.rowId && d.head[0]) out.add(d.head[0].id);
		return out;
	}, [state.exchanges]);
	const quietPlan = useMemo(() => {
		void quietVersion; // re-plan when a row opens or folds
		const place = new Map<string, QuietPlace>();
		/** Open turns an app notice began (or that began before the window): the row that folds them again. */
		const openHeads = new Map<string, QuietPlace>();
		let leadRow: QuietPlace | undefined;
		let lastClosed: QuietRun | undefined;
		for (const r of quietRuns) {
			if (!quietUnder(r, quietSw)) continue;
			const key = r.row >= 0 ? state.messages[r.row]?.id : state.quietLead?.rowId;
			if (!key) continue;
			const starter = r.row >= 0 ? state.messages[r.row] : undefined;
			const roleStarter = !!starter && !!roleMessageViewOf(starter, plainTextOf(starter));
			const open = searchOpen || isRoleMessageOpen(key);
			const first = Math.max(0, r.start);
			if (open) {
				if (r.row < 0 && !digestQuietRows.has(key) && state.messages[first]) {
					openHeads.set(state.messages[first].id, { role: "row", run: r, key, lead: true });
				} else if (starter && !roleStarter) {
					openHeads.set(starter.id, { role: "row", run: r, key });
				}
				continue;
			}
			const keep = new Set(r.keep);
			for (let i = first; i <= r.last && i < state.messages.length; i++) {
				const m = state.messages[i];
				place.set(m.id, { role: i === r.row ? "row" : keep.has(i) ? "keep" : "hide", run: r, key });
			}
			if (r.row < 0 && !digestQuietRows.has(key)) leadRow = { role: "row", run: r, key, lead: true };
			if (r.last >= state.messages.length - 1) lastClosed = r;
		}
		return { place, openHeads, leadRow, lastClosed };
	}, [quietRuns, quietSw, quietVersion, searchOpen, state.messages, state.quietLead, digestQuietRows]);
	/** 点折叠行：展开/收起这一轮。贴底看着直播轮时展开 = 继续贴底跟着最新步骤走；
	 *  其它情况把这一行钉在原位（内容在它下面长出/收回，贴底再钉不该把它拽走）。 */
	const toggleFold = useCallback((fold: ExchangeFold, el: HTMLElement | null) => {
		const opening = !foldOpenRef.current.has(fold.key);
		const follow = opening && fold.live && stickRef.current;
		if (!follow) {
			escapedRef.current = true;
			stickRef.current = false;
			setStickBottom(false);
		}
		const before = el?.getBoundingClientRect().top;
		flushSync(() => {
			setFoldOpen((prev) => {
				const next = new Set(prev);
				if (next.has(fold.key)) next.delete(fold.key);
				else next.add(fold.key);
				return next;
			});
		});
		const root = scrollRef.current;
		if (follow || !root || !el?.isConnected || before === undefined) return;
		const delta = el.getBoundingClientRect().top - before;
		if (delta) {
			progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
			root.scrollTop += delta;
		}
	}, []);

	/** exchange-digest：这一轮的开头在窗口之前（摘要里的一轮，或窗口从它中间开始），步骤不在手里——
	 *  展开时先把从这一轮开头起的消息取回来（load_older）。键不变，取回来以后真正的折叠行接着是展开的。 */
	const digestLoadRef = useRef({ exchanges: state.exchanges, start: state.messagesStart ?? 0, onLoadOlder });
	digestLoadRef.current = { exchanges: state.exchanges, start: state.messagesStart ?? 0, onLoadOlder };
	const onFoldToggle = useCallback(
		(fold: ExchangeFold, el: HTMLElement | null) => {
			const { exchanges, start, onLoadOlder: load } = digestLoadRef.current;
			if (load && !foldOpenRef.current.has(fold.key)) {
				const d = exchanges?.find((x) => x.head[0]?.id === fold.key);
				if (d && d.index < start) load(start, start - d.index);
			}
			toggleFold(fold, el);
		},
		[toggleFold],
	);

	/** 当前渲染为折叠摘要行的消息 id（SearchBar 的折叠层搜索索引用它；
	 *  toolResult 无独立折叠行——其结果文本已并入宿主 toolCall 卡）。
	 *  引用稳定：SearchBar 命中收集把它当依赖，只有消息集/展开态变化时才重算。 */
	const collapsedIds = useMemo(() => {
		const s = new Set<string>();
		// queue-fold: a queue report folds wherever it is, so the whole list, not only the old messages.
		for (let i = 0; i < state.messages.length; i++) {
			const m = state.messages[i];
			if (m.role === "toolResult" || !oldRow(i, m)) continue;
			if (!expanded.has(m.id)) s.add(m.id);
		}
		return s;
	}, [state.messages, expanded, oldRow]);
	/** 搜索的折叠层还要索引折起来的步骤（exchange-fold）：它们不在 DOM 里。 */
	const searchCollapsedIds = useMemo(() => {
		let s: Set<string> | null = null;
		for (const m of state.messages) {
			if (m.role === "toolResult" || !foldHides(m.id)) continue;
			if (!s) s = new Set(collapsedIds);
			s.add(m.id);
		}
		return s ?? collapsedIds;
	}, [state.messages, collapsedIds, foldHides]);

	// ---- 惰性窗口化（lazy windowing，纯函数见 lazy-window.ts）----------------
	// 视口缓冲带之外的重型消息替换为等高占位 div；滚动临近时换回真实内容并
	// 在同一帧内补偿 scrollTop。占位保留 data-msg-id，导航/跳转/搜索不受影响。
	/** 当前处于占位状态的消息 id。 */
	const [hidden, setHidden] = useState<Set<string>>(() => new Set());
	/** 用户跳转过的消息——永久保持真实渲染，避免占位符闪现。 */
	const [pinned, setPinned] = useState<Set<string>>(() => new Set());
	/** 已实测的消息高度（隐藏时用作占位高度）。 */
	const heightsRef = useRef(new Map<string, number>());
	/** 实测高度 + 记录时的内容指纹：指纹不符（消息被编辑）→ 条目失效。
	 *  占位高度一律经 getPlaceholderHeight 走「实测优先、指纹校验、估算兑底」。 */
	const heightMetaRef = useRef(new Map<string, HeightEntry>());
	/** 所有受管外层元素（sweep 测量用；挂载时注册，消息移除时清理）。 */
	const elsRef = useRef(new Map<string, HTMLDivElement>());
	const sweepRafRef = useRef(0);
	/** 已完成初始可见/占位判定的消息 id（首次出现且不在 alwaysSet 的消息默认先占位）。 */
	const seenLazyRef = useRef(new Set<string>());
	/** 首帧种入占位后，把缓冲带展开推迟一帧到首屏绘制之后。 */
	const deferSweepRef = useRef(false);
	/** 每条消息的当前内容指纹（id → fingerprint，随 state.messages / state.exchanges 重算）。 */
	const fingerprints = useMemo(() => {
		const m = new Map<string, number>();
		for (const d of state.exchanges ?? []) {
			for (const msg of d.head) m.set(msg.id, contentFingerprint(msg));
			for (const msg of d.answers) m.set(msg.id, contentFingerprint(msg));
			for (const msg of d.after) m.set(msg.id, contentFingerprint(msg));
		}
		for (const msg of state.messages) m.set(msg.id, contentFingerprint(msg));
		return m;
	}, [state.exchanges, state.messages]);
	// 镜像供 sweep（rAF 回调）读取而不重建依赖
	const fpRef = useRef(fingerprints);
	fpRef.current = fingerprints;
	// hiddenRef 由 syncInitialHidden（渲染期）与 sweep（测量期）唯一维护，不从 state 反向覆盖
	const hiddenRef = useRef(hidden);
	/** 短会话与搜索打开期间不做窗口化（全量渲染，行为与旧版一致）。 */
	const virtualOn = state.messages.length > COLLAPSE_MIN && !searchOpen;
	const virtualOnRef = useRef(virtualOn);
	virtualOnRef.current = virtualOn;
	// 底部常驻区（永不占位）：随每次渲染按预算重算（读取最新实测高度），
	// 首次全量测量后巨型消息会被预算挤出常驻区、参与正常窗口化。
	// exchange-fold / quiet-turns / oldRow / exchange-digest：折起或不进 LazyMount 的消息不占常驻区预算
	const foldVisible = useMemo(() => {
		const out: UiMessage[] = [];
		for (const d of state.exchanges ?? []) {
			const q = d.quiet;
			let msgs: UiMessage[];
			if (q && quietUnder(q, quietSw)) {
				const key = q.rowId ?? d.head[0]?.id;
				if (key && !searchOpen && !isRoleMessageOpen(key)) {
					msgs = q.outside ? d.after.slice(-q.outside) : [];
				} else {
					msgs = [...d.head, ...d.answers, ...d.after];
				}
			} else {
				msgs = [...d.head, ...d.answers, ...d.after];
			}
			for (const m of msgs) {
				if (defaultFoldLine(m) !== null && !searchOpen && !expanded.has(m.id)) continue;
				out.push(m);
			}
		}
		for (let i = 0; i < state.messages.length; i++) {
			const m = state.messages[i];
			if (
				m.role !== "system" &&
				!quietPlan.place.has(m.id) &&
				!foldHides(m.id) &&
				!(oldRow(i, m) && !expanded.has(m.id))
			) {
				out.push(m);
			}
		}
		return out;
	}, [state.exchanges, state.messages, quietSw, searchOpen, isRoleMessageOpen, quietPlan, foldHides, oldRow, expanded]);
	const alwaysSet = pickAlways(foldVisible, heightsRef.current, ALWAYS_BUDGET);
	const alwaysRef = useRef(alwaysSet);
	alwaysRef.current = alwaysSet;
	const lazyIds = useMemo(() => foldVisible.map((m) => m.id), [foldVisible]);
	const keepShown = useMemo(() => {
		if (pinned.size === 0) return expanded;
		if (expanded.size === 0) return pinned;
		const s = new Set(pinned);
		for (const id of expanded) s.add(id);
		return s;
	}, [pinned, expanded]);
	const syncedHidden = syncInitialHidden(
		lazyIds,
		virtualOn,
		alwaysSet,
		keepShown,
		seenLazyRef.current,
		hiddenRef.current,
	);
	hiddenRef.current = syncedHidden.hidden;
	if (syncedHidden.seeded) deferSweepRef.current = true;

	/** 全量测量受管元素 → 窗口计划（rAF 节流调用；也用于初始与特殊迁移后）。 */
	const sweep = useCallback(() => {
		const root = scrollRef.current;
		if (!root) return;
		if (!virtualOnRef.current) {
			if (hiddenRef.current.size) {
				const empty = new Set<string>();
				hiddenRef.current = empty;
				setHidden(empty);
			}
			return;
		}
		const rootRect = root.getBoundingClientRect();
		const margin = stickRef.current ? 0 : LAZY_MARGIN;
		const viewport = {
			top: rootRect.top - margin,
			bottom: rootRect.bottom + margin,
		};
		const items: WinRect[] = [];
		for (const [id, el] of elsRef.current) {
			// exchange-fold：折起来的消息已卸载，旧元素不再参与测量（重新挂载时会再注册）
			if (!el.isConnected) {
				elsRef.current.delete(id);
				continue;
			}
			const b = el.getBoundingClientRect();
			items.push({ id, top: b.top, bottom: b.bottom });
			// 显示中的元素顺手记录实测高度——pickAlways 的预算与占位高度都靠它；
			// 只在隐藏时测量的话，「初始就显示」的消息会永远停留在估算值。
			if (!hiddenRef.current.has(id)) recordMeasured(id, b.bottom - b.top, fpRef.current.get(id));
		}
		const plan = planWindow(items, viewport, alwaysRef.current, hiddenRef.current);
		// 收起时用刚实测的高度做占位 ⇒ 流总高度不变 ⇒ 无需任何 scrollTop 补偿。
		// （曾在此做 shrink 补偿：它触发的 scroll 事件会让缓冲带重新罩住刚收起的
		// 元素 → 再挂载 → 再收起，自搏循环把用户钉在原地永远滚不到底。）
		for (const id of plan.hide) {
			const el = elsRef.current.get(id);
			if (el) recordMeasured(id, el.offsetHeight, fpRef.current.get(id));
		}
		const next = applyPlan(hiddenRef.current, plan);
		if (next !== hiddenRef.current) {
			hiddenRef.current = next;
			setHidden(next);
		}
	}, []);

	const scheduleSweep = useCallback(() => {
		if (sweepRafRef.current) return;
		sweepRafRef.current = requestAnimationFrame(() => {
			if (deferSweepRef.current) {
				deferSweepRef.current = false;
				sweepRafRef.current = requestAnimationFrame(() => {
					sweepRafRef.current = 0;
					sweep();
				});
				return;
			}
			sweepRafRef.current = 0;
			sweep();
		});
	}, [sweep]);

	// 初始挂载与消息集变更：首帧先按 syncInitialHidden 只挂载底部常驻区，首屏绘制后再补做缓冲带 sweep
	useLayoutEffect(() => {
		if (!deferSweepRef.current) sweep();
	}, [sweep]);
	useEffect(() => {
		scheduleSweep();
	}, [lazyIds, virtualOn, scheduleSweep]);

	// 搜索关闭瞬间重新收起远端内容（打开期间强制全渲染以兼容 DOM 高亮/Range 收集）
	const prevSearchRef = useRef(searchOpen);
	useLayoutEffect(() => {
		if (prevSearchRef.current && !searchOpen) sweep();
		prevSearchRef.current = searchOpen;
	}, [searchOpen, sweep]);

	/** 实测高度统一入库：meta 始终记录；heights（pickAlways / 占位来源）仅在
	 *  指纹与当前内容一致时更新——消息被编辑后旧实测高度立即作废。 */
	const recordMeasured = useCallback((id: string, h: number, fp?: number) => {
		if (fp === undefined) return; // 元素不属于任何当前消息（清理竞态）
		heightMetaRef.current.set(id, { h, len: fp });
		heightsRef.current.set(id, h);
	}, []);

	const storeHeight = useCallback(
		(id: string, h: number) => {
			recordMeasured(id, h, fpRef.current.get(id));
		},
		[recordMeasured],
	);

	/** 外层元素注册（sweep 测量用）；卸载侧由下方清理 effect 兑底（React 18 的
	 *  ref(null) 回调拿不到 data-lazy-id，无法定点反注册）。 */
	const attachEl = useCallback((el: HTMLDivElement | null) => {
		if (el) elsRef.current.set(el.dataset.lazyId ?? "", el);
	}, []);

	// 消息集或展开状态变化后，清掉已不存在的受管元素 / 高度缓存 / 隐藏项
	// （依赖用服务端缓存的消息数组——引用稳定，流式增量不会每帧重跑）
	useEffect(() => {
		const ids = new Set(state.messages.map((m) => m.id));
		// Exchange digests above the loaded window are lazy rows too: forgetting their elements here
		// would leave their placeholders out of every sweep, never to mount again.
		for (const d of state.exchanges ?? []) for (const m of [...d.head, ...d.answers, ...d.after]) ids.add(m.id);
		for (const id of elsRef.current.keys()) {
			if (ids.has(id)) continue;
			elsRef.current.delete(id);
			heightsRef.current.delete(id);
			heightMetaRef.current.delete(id);
		}
		setHidden((prev) => {
			let changed = false;
			const next = new Set<string>();
			for (const id of prev)
				if (ids.has(id)) next.add(id);
				else changed = true;
			return changed ? next : prev;
		});
	}, [state.messages, state.exchanges, expanded]);

	useEffect(() => () => cancelAnimationFrame(sweepRafRef.current), []);

	// All user questions of the current conversation — the source for the
	// floating question-nav rail (memoized on the stable messages array).
	const questions = useMemo(() => {
		// 分页后（chat-window-pagination）导轨用服务端的**全量**索引：哪怕消息本体
		// 还没加载，整段对话的提问都列得出来，编号也不会随窗口漂。
		// 缺省（老服务端 / 不分页）回落到从已加载消息里推。
		if (state.questionIndex) return state.questionIndex.map((q) => ({ id: q.id, text: q.text, index: q.index }));
		const qs: { id: string; text: string; index?: number }[] = [];
		for (const m of state.messages) {
			if (m.role !== "user") continue;
			const joined = m.content
				.map((b) => asText(b)?.text ?? "")
				.filter(Boolean)
				.join(" ");
			// Skill invocations show the user's own args (or the skill name),
			// never the expanded SKILL.md dump.
			const sb = parseSkillBlock(joined);
			const text = sb ? (sb.userMessage ?? `skill:${sb.name}`) : joined.trim();
			if (!text) continue;
			qs.push({ id: m.id, text });
		}
		return qs;
	}, [state.messages, state.questionIndex]);

	/** Question ordinal by message id — each user question renders its own tag. */
	const qnIndex = useMemo(() => {
		const m = new Map<string, number>();
		questions.forEach((q, i) => m.set(q.id, i));
		return m;
	}, [questions]);

	// -- floating question-nav rail --------------------------------------------
	/** Index of the question currently on screen (or last jumped to); -1 = none. */
	const [activeIdx, setActiveIdx] = useState(-1);
	const activeIdxRef = useRef(-1);
	// Scroll handlers read the latest questions without recreating.
	const questionsRef = useRef(questions);
	useEffect(() => {
		questionsRef.current = questions;
	}, [questions]);

	// Which question is currently on screen (drives the bar highlight).
	const updateActiveFromScroll = useCallback(() => {
		const el = scrollRef.current;
		const qs = questionsRef.current;
		if (!el || qs.length === 0) return;
		const containerTop = el.getBoundingClientRect().top;
		const margin = 140;
		let best = -1;
		for (let i = 0; i < qs.length; i++) {
			const node = el.querySelector<HTMLElement>(`[data-msg-id="${qs[i].id}"]`);
			if (!node) continue;
			if (node.getBoundingClientRect().top <= containerTop + margin) best = i;
			else break;
		}
		if (best !== activeIdxRef.current) {
			activeIdxRef.current = best;
			setActiveIdx(best);
		}
	}, []);

	// Pick the initial active question when the message set changes (also
	// covers expand/collapse since it re-renders with new DOM).
	useEffect(() => {
		updateActiveFromScroll();
	}, [questions, updateActiveFromScroll]);

	const expand = useCallback((id: string) => {
		setExpanded((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
	}, []);

	useLayoutEffect(() => {
		setExportMessageCatalog(
			state.messages.filter(isExportableMessage).map((m) => ({ id: m.id, role: m.role, content: m.content })),
		);
	}, [state.messages]);

	useEffect(() => {
		if (!exportImage.open) return;
		for (const id of exportImage.selectedIds) {
			expand(id);
			openFoldOf(id);
		}
		setPinned((prev) => {
			let changed = false;
			const next = new Set(prev);
			for (const id of exportImage.selectedIds) {
				if (!next.has(id)) {
					next.add(id);
					changed = true;
				}
			}
			return changed ? next : prev;
		});
	}, [exportImage.open, exportImage.selectedIds, expand, openFoldOf]);

	// Ctrl+F / Cmd+F 打开搜索（可编辑元素内不抢占）
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (!(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== "f") return;
			const target = e.target as HTMLElement | null;
			if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
			e.preventDefault();
			setSearchOpen(true);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, []);
	const collapse = useCallback((id: string) => {
		setExpanded((prev) => {
			if (!prev.has(id)) return prev;
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	}, []);

	/** 待跳转的提问（点导轨时还没加载）——消息到了就把跳转补上。 */
	const pendingJumpRef = useRef<string | null>(null);

	/** Scroll the conversation to a question; expand it first if it's collapsed. */
	const jumpTo = useCallback(
		(id: string) => {
			const idx = state.messages.findIndex((m) => m.id === id);
			// exchange-digest：摘要里的提问已经画在页面上，直接滚过去。
			const inDigest = idx < 0 && !!state.exchanges?.some((d) => d.head[0]?.id === id);
			if (idx < 0 && !inDigest) {
				// 目标还在窗口外（chat-window-pagination）：先把它所在的一段取回来，
				// 记下待跳转的 id，消息到了再真正跳（见下方 effect）。
				// 服务端发摘要时只取摘要：从最老一份往前，一直取到这个提问那一轮。
				const q = questionsRef.current.find((x) => x.id === id);
				const start = state.messagesStart ?? 0;
				if (q?.index !== undefined && start > 0 && q.index < start) {
					if (state.exchanges && onLoadExchanges) {
						pendingJumpRef.current = id;
						onLoadExchanges(state.exchanges[0]?.index ?? start, undefined, q.index);
					} else if (onLoadOlder) {
						pendingJumpRef.current = id;
						onLoadOlder(start, start - q.index);
					}
				}
				return;
			}
			// 跳到提问 = 主动离开底部：先解除吸底，否则本轮及随后 sweep 的提交会把视口吸回底部
			// （phone-chat-open-newest-first 的吸底 layout effect 在 stickRef 为真时每次提交都贴底）。
			stickRef.current = false;
			setStickBottom(false);
			// 占位中的目标先同步恢复真实渲染（折叠行同步展开），再滚动定位——
			// flushSync 保证本轮 commit 后 DOM 即为最终形态。
			flushSync(() => {
				if (idx >= 0 && oldRow(idx, state.messages[idx]) && !expanded.has(id)) expand(id);
				openFoldOf(id);
				setPinned((prev) => (prev.has(id) ? prev : new Set(prev).add(id)));
			});
			const qIdx = questionsRef.current.findIndex((q) => q.id === id);
			activeIdxRef.current = qIdx;
			setActiveIdx(qIdx);
			requestAnimationFrame(() => {
				const el = scrollRef.current?.querySelector<HTMLElement>(`[data-msg-id="${id}"]`);
				if (el) {
					// Clear the flash from any previously jumped-to message, then
					// restart the highlight animation on the target.
					scrollRef.current?.querySelectorAll(".msg-flash").forEach((n) => n.classList.remove("msg-flash"));
					// flushSync 的提交可能触发高度补偿 scroll，onScroll 见到贴底又把吸底打开；
					// 滚动前再解除一次，否则 scroll 事件到达前的下一次提交会把视口吸回底部。
					stickRef.current = false;
					el.scrollIntoView({ block: "start" });
					el.classList.remove("msg-flash");
					void el.offsetWidth; // restart the highlight animation
					el.classList.add("msg-flash");
					// 问题跳转 = 主动离开底部；流结束时不要被吸回去
					if (el !== scrollRef.current?.lastElementChild) escapedRef.current = true;
				}
			});
		},
		[
			state.messages,
			state.messagesStart,
			state.exchanges,
			oldRow,
			expanded,
			expand,
			onLoadOlder,
			onLoadExchanges,
			openFoldOf,
		],
	);

	// 待跳转的历史提问到位：补上那次跳转。
	useEffect(() => {
		const id = pendingJumpRef.current;
		if (!id) return;
		if (!state.messages.some((m) => m.id === id) && !state.exchanges?.some((d) => d.head[0]?.id === id)) return;
		pendingJumpRef.current = null;
		jumpTo(id);
	}, [state.messages, state.exchanges, jumpTo]);

	// ---- 新压缩摘要到达：自动展开 + 滚动定位 ------------------------------
	// 压缩动辄数十秒，用户很可能已上滚回看；完成 toast 出现时新摘要卡在下方
	// 看不见。检测到同对话新增 compactionSummary → 展开该卡 + jumpTo 定位闪光。
	// 首载 / 切换对话时静默记住现有 id（历史摘要不跳转）。
	const [freshCompactionId, setFreshCompactionId] = useState<string | null>(null);
	const compactionSeenRef = useRef<{ convId: string; ids: Set<string> } | null>(null);
	const jumpedCompactionRef = useRef<string | null>(null);
	useEffect(() => {
		const cur = compactionSeenRef.current;
		if (!cur || cur.convId !== state.conversationId) {
			compactionSeenRef.current = {
				convId: state.conversationId,
				ids: new Set(state.messages.filter((m) => m.role === "compactionSummary").map((m) => m.id)),
			};
			jumpedCompactionRef.current = null;
			setFreshCompactionId(null);
			return;
		}
		for (const m of state.messages) {
			if (m.role === "compactionSummary" && !cur.ids.has(m.id)) {
				cur.ids.add(m.id);
				// acp-fold: a fold happens on its own in a quiet chat; nothing to open or jump to.
				if (isFoldCard(m)) continue;
				setFreshCompactionId(m.id);
				break;
			}
		}
	}, [state.messages, state.conversationId]);
	useEffect(() => {
		// jumpTo 身份随 messages 变化，守卫保证每个新摘要只跳一次
		if (!freshCompactionId || jumpedCompactionRef.current === freshCompactionId) return;
		jumpedCompactionRef.current = freshCompactionId;
		// exchange-fold：运行中的自动压缩折在这一轮里，不为它把整轮摊开
		if (foldHides(freshCompactionId)) return;
		jumpTo(freshCompactionId);
	}, [freshCompactionId, jumpTo, foldHides]);

	// ---- 全局搜索「会话」结果跳转 ----------------------------------------
	// 锚点 = role + timestamp；会话载入后从 UiMessage[] 解析出 message id。
	const jumpMsgId = useMemo(() => {
		if (!jumpTarget) return null;
		return state.messages.find((m) => m.role === jumpTarget.role && m.timestamp === jumpTarget.timestamp)?.id ?? null;
	}, [state.messages, jumpTarget]);

	useEffect(() => {
		if (!jumpTarget) return;
		if (jumpMsgId) {
			// 目标消息已就位：展开（如折叠）→ 滚动定位 → 高亮，再告诉上层结束
			jumpTo(jumpMsgId);
			onJumpDone?.();
			return;
		}
		// 目标会话已载入但找不到该消息（转录被压缩 / 锚点过期）→ 放弃
		if (state.sessionFile === jumpTarget.path && state.messages.length > 0) {
			onJumpDone?.();
		}
		// 会话还在切换中（快照未到）→ 保持等待，消息数组更新后再试
	}, [jumpMsgId, jumpTo, onJumpDone, jumpTarget, state.sessionFile, state.messages.length]);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		const dSt = el.scrollTop - prevStRef.current;
		const dSh = el.scrollHeight - prevScrollHeightRef.current;
		prevStRef.current = el.scrollTop;
		prevScrollHeightRef.current = el.scrollHeight;
		const pending = earlierRef.current;
		if (pending) {
			pending.top = el.scrollTop;
			pending.height = el.scrollHeight;
			pending.y = pending.anchor?.getBoundingClientRect().top ?? 0;
		}
		if (el.scrollTop < 120 && dSt < 0) loadEarlier();
		// mobile-fixes: the list's box or the screen changed height since the last scroll (a phone's
		// keyboard going up or down, the message box growing or emptied, a row appearing or leaving
		// under the list), and the scroll is no bigger than those changes. That is the browser or the
		// message box keeping the list in place, and it can arrive before the ResizeObserver below has
		// run. (The keyboard going down is two steps: the page grows by the keyboard's height, which
		// pulls the list back that far, then the status line comes back under the list.) Not the user
		// leaving the bottom: a real wheel or finger drag up still counts (userInput), and a bigger
		// jump (scrolling something into view) is judged as before.
		const prevClientH = prevClientHRef.current;
		const viewH = Math.round(window.visualViewport?.height ?? window.innerHeight);
		const dClientH = el.clientHeight - prevClientH;
		const dViewH = viewH - prevViewHRef.current;
		prevClientHRef.current = el.clientHeight;
		prevViewHRef.current = viewH;
		const boxMoved =
			prevClientH > 0 && (dClientH !== 0 || dViewH !== 0) && Math.abs(dSt) <= Math.abs(dClientH) + Math.abs(dViewH) + 2;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
		// Programmatic jumps (scrollToBottom re-asserts) land here too — never
		// treat them as upward user intent, or the stick gets undone instantly.
		const programmatic = Date.now() < progUntilRef.current || boxMoved;
		const decision = classifyScroll({
			dSt,
			dSh,
			escaped: escapedRef.current,
			graceActive: programmatic,
			stuck: stickRef.current,
			userInput: Date.now() - userUpAtRef.current < USER_SCROLL_INTENT_MS,
		});
		if (decision.reassert) {
			progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
			el.scrollTop = el.scrollHeight;
		}
		if (decision.flipEscape) escapedRef.current = true;
		if (nearBottom && dSt >= 0) {
			escapedRef.current = false; // 滚回了底部
		}
		// A programmatic jump's echo scroll event can fire after the bottom moved
		// slightly (height corrections between assignment and event dispatch),
		// making nearBottom false at echo time — clearing stickRef here kills the
		// RO / MutationObserver / effect re-pin gates and the bottom drifts away
		// forever after (Back-to-bottom lands short, chip lingers). Within the
		// grace window the jump owns the stick: never clear it from its own echo.
		if (!programmatic) {
			if (dSt < 0) {
				// Upward intent: escape semantics exactly as before.
				stickRef.current = nearBottom && !escapedRef.current;
			} else if (nearBottom) {
				// Reached the bottom going down: re-arm.
				stickRef.current = true;
			}
			// dSt >= 0 && !nearBottom: NOT leaving intent — the user is moving
			// TOWARD the bottom while coalesced growth opens a gap under the
			// wheel (live dump: dSh=187 vs dSt=+93.6 → gap≈94 → disarmed stick,
			// unreachable bottom). Keep the current stick state so the RO/MO
			// re-pins can close the gap.
		}
		setStickBottom(stickRef.current);
		updateActiveFromScroll();
		scheduleSweep();
	}, [updateActiveFromScroll, scheduleSweep, loadEarlier]);

	// 流结束兜底：finalize 瞬间 streaming→persisted 切换可能让内容高度塌缩一帧，
	// 浏览器把视口 clamp 到半路；若用户并未主动离开（!escaped），等布局稳定后吸回底部。
	const wasStreamingRef = useRef(false);
	useEffect(() => {
		const was = wasStreamingRef.current;
		wasStreamingRef.current = !!state.isStreaming;
		if (was && !state.isStreaming && !escapedRef.current) {
			const snap = () => {
				const el = scrollRef.current;
				if (el && !escapedRef.current) {
					el.scrollTop = el.scrollHeight;
					stickRef.current = true;
					setStickBottom(true);
				}
			};
			requestAnimationFrame(() => requestAnimationFrame(snap));
			const t = setTimeout(snap, 180);
			return () => clearTimeout(t);
		}
	}, [state.isStreaming]);

	useLayoutEffect(() => {
		const el = scrollRef.current;
		// A scroll that onScroll hasn't seen yet (a jump, a scrollIntoView, a find) is not ours to
		// undo: its scroll event decides the stick. Only pin while the list is where onScroll last saw it.
		if (el && stickRef.current && Math.abs(el.scrollTop - prevStRef.current) <= 1) {
			el.scrollTop = el.scrollHeight;
			prevStRef.current = el.scrollTop;
		}
	}, [messages, state.isStreaming, liveOutputs, hidden]);

	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [messages, state.isStreaming, liveOutputs]);

	// Queued prompts (插队/排队) render as pending bubbles at the list bottom —
	// include them in the stick-to-bottom deps so a newly queued message is
	// scrolled into view when the user hasn't left the bottom.
	const queueSig = state.queue.steering.join("\u0000") + "\u0001" + state.queue.followUp.join("\u0000");
	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [queueSig]);
	// optimistic-send: the same for a message that was just sent (drawn at once, before the server has it).
	const pendingSig = pendingSends.map((p) => `${p.id}:${p.status}`).join("\u0000");
	useEffect(() => {
		const el = scrollRef.current;
		if (el && stickRef.current) {
			el.scrollTop = el.scrollHeight;
		}
	}, [pendingSig]);
	const pendingFold = useMemo(() => (lastSendingId ? pendingWorkingFold(lastSendingId) : null), [lastSendingId]);
	// Sends whose pictures and files the chat already shows as cards (they land before the text).
	const attachmentsLanded = useMemo(
		() => (pendingSends.length > 0 ? attachmentsLandedIds(pendingSends, state) : null),
		[pendingSends, state],
	);

	// The composer sits BELOW this scroll container in a flex column. Its
	// growth shrinks this box from the bottom; ChatInput sets scrollTop =
	// pre-transient position + net growth, so the anchor row stays stationary.
	// Only box GROWTH (composer shrink) needs a nudge — clamp the stranded
	// scrollTop back so no dead gap lingers at the bottom. Content-height
	// growth (streaming appends, image loads) doesn't change the box and stays
	// covered by the messages/liveOutputs snap effects.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof ResizeObserver === "undefined") return;
		let prevH = el.clientHeight;
		const ro = new ResizeObserver(() => {
			const h = el.clientHeight;
			const grew = h - prevH;
			prevH = h;
			// mobile-fixes: a list that follows the bottom stays there whichever way its box changes
			// (the browser pulling it back as the box grows is handled in onScroll: boxMoved).
			if (grew > 0) {
				if (stickRef.current && !escapedRef.current) el.scrollTop = el.scrollHeight;
				else el.scrollTop = Math.min(el.scrollTop, el.scrollHeight - el.clientHeight);
			} else if (grew < 0 && stickRef.current && !escapedRef.current) {
				// mobile-fixes: the box also shrinks when something other than the composer appears
				// below it (the goal row just after a chat opens, a phone's keyboard, the
				// "Reconnecting…" note), and nothing inside the list changes then. A chat that was at
				// the bottom stays there. (This scroll goes down, which never reads as leaving the bottom.)
				el.scrollTop = el.scrollHeight;
			}
		});
		ro.observe(el);
		return () => ro.disconnect();
	}, []);
	// Content-level growth watch: the RO above only sees the BOX of .messages.
	// Content growing INSIDE the container without a React state change —
	// extension / liveOutputs / tool cards mutating via DOM, post-jump height
	// corrections in collapsed rows — is invisible to the RO AND to the
	// messages/liveOutputs snap effects: the bottom drifts away silently with
	// zero scroll events. A MutationObserver on the scroll content closes that
	// gap: any content mutation while stuck && !escaped re-pins the bottom,
	// coalesced to at most one snap per frame. No feedback loop: snap mutates
	// scrollTop only — no DOM mutation, so the observer never re-triggers.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || typeof MutationObserver === "undefined") return;
		let queued = false;
		const mo = new MutationObserver(() => {
			if (queued) return;
			queued = true;
			requestAnimationFrame(() => {
				queued = false;
				const el2 = scrollRef.current;
				if (el2 && stickRef.current && !escapedRef.current) {
					el2.scrollTop = el2.scrollHeight;
					// keep the chip's state source in sync (same as RO re-pin)
					setStickBottom(true);
				}
			});
		});
		mo.observe(el, { childList: true, subtree: true, characterData: true });
		return () => mo.disconnect();
	}, []);

	const scrollToBottom = useCallback(() => {
		const el = scrollRef.current;
		if (!el) return;
		stickRef.current = true;
		escapedRef.current = false;
		setStickBottom(true);
		// Mark programmatic scrolling so onScroll won't misread our own jumps
		// (or stream re-render layout shifts in the same window) as upward
		// user intent — that used to flip escapedRef and undo the stick.
		progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
		const snap = () => {
			const el2 = scrollRef.current;
			if (!el2 || !stickRef.current || escapedRef.current) return;
			progUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GRACE_MS;
			el2.scrollTop = el2.scrollHeight;
		};
		snap();
		// Re-assert while live content keeps inflating the bottom: streaming
		// deltas / attach trickle append after the jump, and a one-shot
		// scrollTop=scrollHeight lands short of the moving bottom.
		requestAnimationFrame(() => requestAnimationFrame(snap));
		setTimeout(snap, 120);
		setTimeout(snap, 300);
		setTimeout(snap, 600);
	}, []);

	// The rail is a pointer-event target so it can expand on hover; forward
	// wheel over it (collapsed strip or expanded panel) to the message list.
	const railRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const rail = railRef.current;
		const el = scrollRef.current;
		if (!rail || !el) return;
		const onWheel = (e: WheelEvent) => {
			e.preventDefault();
			// In "many questions" mode the hover panel is a scrollable list —
			// wheel over it scrolls the list itself (when it overflows),
			// otherwise it falls through to the message list.
			const list = rail.querySelector<HTMLElement>(".qn-list");
			if (list && list.contains(e.target as Node) && list.scrollHeight > list.clientHeight) {
				list.scrollTop += e.deltaY;
				return;
			}
			el.scrollTop += e.deltaY;
		};
		rail.addEventListener("wheel", onWheel, { passive: false });
		return () => rail.removeEventListener("wheel", onWheel);
	}, []);

	// Visible height of the scroll area — drives the adaptive row gap so the
	// centered tick cluster always fits (no top/bottom clipping).
	const [railH, setRailH] = useState(0);
	useEffect(() => {
		const update = () => {
			setRailH(scrollRef.current?.clientHeight ?? 0);
			scheduleSweep(); // 宽高变化后旧占位高度可能失准，重新评估窗口
		};
		update();
		window.addEventListener("resize", update);
		return () => window.removeEventListener("resize", update);
	}, [scheduleSweep]);
	// 滑动窗口：只画当前阅读位置附近的 QN_WINDOW 个刻度（纯函数见 qn-window.ts），
	// 窗口外的问题在两端折叠成「+N」；编号保持全局序号，与消息上的问题标签一致。
	const win = useMemo(() => planQnWindow(questions.length, activeIdx), [questions.length, activeIdx]);
	const visible = useMemo(() => questions.slice(win.start, win.end), [questions, win.start, win.end]);
	const windowed = questions.length > QN_WINDOW;
	const hiddenAbove = win.start;
	const hiddenBelow = questions.length - win.end;
	/** 两端计数标记始终占位（visibility 隐藏），刻度簇不随标记出现/消失而跳动。 */
	const MORE_H = 12;
	const n = visible.length + (windowed ? 2 : 0);
	const railGap = useMemo(() => {
		if (n === 0) return 27;
		const h = (railH || 600) - (windowed ? 2 * MORE_H : 0);
		return Math.max(4, Math.min(27, Math.floor((h - 16) / n) - 3));
	}, [n, railH, windowed]);
	/** Many questions: per-tick chips would overlap (pitch < ~24px), so the
	 *  hover panel becomes a scrollable list instead. */
	const many = railGap < 20;

	// ---- exchange-fold 渲染 ----------------------------------------------
	/** 搜索导航到折起来的命中：展开那一轮，连同那一条（旧消息的摘要行也要展开）。 */
	const expandForSearch = useCallback(
		(id: string) => {
			openFoldOf(id);
			expand(id);
		},
		[openFoldOf, expand],
	);
	const renderFoldRow = (f: ExchangeFold) => (
		<ExchangeFoldRow
			key={`fold:${f.key}`}
			fold={f}
			open={foldOpen.has(f.key)}
			onToggle={onFoldToggle}
			streamingMessage={f.live ? state.streamingMessage : undefined}
			toolResults={f.live ? toolResults : undefined}
			toolStatuses={f.live ? toolStatuses : undefined}
		/>
	);
	// ---- exchange-digest 渲染 --------------------------------------------
	// 窗口之前最近几轮：服务端只发提问、回答（只留文字）和折叠行计数，画法和折着的一轮一样。
	/** 摘要里各轮的折叠行（点开时 onFoldToggle 去取这一轮的步骤）。partial 那份没有：它的行是窗口里那一行。 */
	const digestFolds = useMemo(() => {
		const out = new Map<string, ExchangeFold>();
		for (const d of state.exchanges ?? []) {
			const head = d.head[0];
			if (d.partial || !d.folded || !head) continue;
			out.set(head.id, {
				key: head.id,
				hidden: [],
				answers: d.answers.map((m) => m.id),
				turns: d.turns,
				thinking: d.thinking,
				toolCalls: d.toolCalls,
				startTs: d.startTs,
				endTs: d.endTs,
				live: false,
				status: d.status,
			});
		}
		return out;
	}, [state.exchanges]);
	/** 摘要里提问的附件（编辑时恢复，同 questionAttachments）。 */
	const digestAttachments = useMemo(
		() => collectQuestionAttachments((state.exchanges ?? []).flatMap((d) => d.head)),
		[state.exchanges],
	);
	/** 最老一份摘要的开头（没有摘要 = 窗口起点）：「显示更早的对话」从这里往前取。 */
	const firstDigestIndex = state.exchanges?.[0]?.index ?? state.messagesStart ?? 0;
	/** 它之前还有几个提问（导轨的全量索引里数；只剩 `!` 命令时不出按钮）。 */
	const olderQuestions = useMemo(
		() => questions.filter((q) => q.index !== undefined && q.index < firstDigestIndex).length,
		[questions, firstDigestIndex],
	);
	const renderDigestMessage = (m: UiMessage) => {
		// queue-fold: a queue report above the loaded messages folds the same way, except while the search bar
		// is open (the search's folded index holds only the loaded messages, so it couldn't find its words).
		const queueReport = defaultFoldLine(m) !== null;
		if (queueReport && !searchOpen && !expanded.has(m.id))
			return <CollapsedMessage key={m.id} message={m} onExpand={expand} />;
		const qIdx = m.role === "user" ? qnIndex.get(m.id) : undefined;
		const show = !virtualOn || alwaysSet.has(m.id) || pinned.has(m.id) || !hiddenRef.current.has(m.id);
		return (
			<LazyMount
				key={m.id}
				id={m.id}
				show={show}
				height={getPlaceholderHeight(
					m.id,
					fingerprints.get(m.id) ?? -1,
					heightMetaRef.current,
					estimateMessageHeight(m.role, m.customType, visibleTextLength(m)),
				)}
				containerRef={scrollRef}
				onMeasured={storeHeight}
				lazyRef={attachEl}
			>
				<Message
					uiMessageActions={uiMessageActions}
					uiContextMessage={uiContextMessage}
					uiContextToolCall={uiContextToolCall}
					onUiAction={onUiAction}
					key={m.id}
					message={m}
					qnIndex={qIdx}
					qnActive={qIdx !== undefined ? qIdx === activeIdx : undefined}
					onJump={jumpTo}
					toolResults={toolResults}
					liveOutputs={EMPTY_LIVE}
					toolStatuses={toolStatuses}
					streaming={false}
					onKillBash={onKillBash}
					toolsWrap={toolsWrap}
					toolImages={toolImages}
					thinkingWrap={thinkingWrap}
					isLast={false}
					onEdit={onEdit}
					onEditAdmit={onEditAdmit}
					editContextKey={messageEditContextKey}
					questionAttachments={digestAttachments.get(m.id)}
					onCollapse={queueReport && expanded.has(m.id) ? collapse : undefined}
					searchActive={searchOpen}
				/>
			</LazyMount>
		);
	};
	/** quiet-turns: the one row of a quiet turn. Its starter is a role message or Board order -> the #75 row
	 *  with what the turn did; an app notice -> a notice row; began before the loaded messages -> "earlier". */
	const renderQuietRow = (p: QuietPlace, starter: UiMessage | undefined, open = false, keyPrefix = "quiet") => {
		const turn = quietTurnSummary(p.run, t);
		const text = starter ? plainTextOf(starter) : "";
		const view = starter && !p.lead ? roleMessageViewOf(starter, text) : null;
		if (view && !open) {
			return (
				<RoleMessageRow
					key={`${keyPrefix}:${p.key}`}
					msgId={p.key}
					view={view}
					timestamp={starter?.timestamp}
					turn={turn}
				/>
			);
		}
		const kind = p.lead || !starter ? "earlier" : p.run.kinds.includes("scheduled") ? "scheduled" : "queue-wake";
		return (
			<NoticeTurnRow
				key={`${keyPrefix}:${p.key}`}
				msgId={p.key}
				kind={kind}
				text={p.lead || !starter ? "" : text}
				timestamp={starter?.timestamp}
				turn={turn}
				open={open}
			/>
		);
	};
	const renderDigest = (d: UiExchangeDigest) => {
		const q = d.quiet;
		if (q && quietUnder(q, quietSw)) {
			const key = q.rowId ?? d.head[0]?.id;
			if (key && !searchOpen && !isRoleMessageOpen(key)) {
				const run = { ...q, sent: q.sent, ended: q.ended, running: !!q.running } as unknown as QuietRun;
				const out = q.outside ? d.after.slice(-q.outside) : [];
				return [
					...(q.rowId ? [] : [renderQuietRow({ role: "row", run, key }, d.head[0], false, "qd")]),
					...out.map(renderDigestMessage),
				];
			}
		}
		const fold = d.head[0] ? digestFolds.get(d.head[0].id) : undefined;
		return [
			...d.head.map(renderDigestMessage),
			...(fold
				? [
						<ExchangeFoldRow
							key={`fold:${fold.key}`}
							fold={fold}
							open={foldOpen.has(fold.key)}
							onToggle={onFoldToggle}
						/>,
					]
				: []),
			...d.answers.map(renderDigestMessage),
			...d.after.map(renderDigestMessage),
		];
	};

	/** 流式消息：它那一轮折着时，只有在写字（还没开始调工具）才画，而且只画文字。 */
	const lastFold = foldPlan.folds[foldPlan.folds.length - 1];
	const liveFolded = !!lastFold?.live && !foldOpen.has(lastFold.key);
	const sm = state.streamingMessage;
	const streamFold = !sm ? null : !liveFolded ? sm : hasVisibleText(sm) && !hasToolCall(sm) ? textOnly(sm) : null;
	// quiet-turns: a closed quiet turn that is still running shows nothing live (its calls for the owner do).
	const quietLive = !!quietPlan.lastClosed && listStreaming;
	const streamOwner = quietLive && sm ? ownerOnly(sm) : null;
	const streamShown = !quietLive ? streamFold : streamOwner && streamOwner.content.length > 0 ? streamOwner : null;
	// acp-fold: once the window reaches the chat's start and that start is a fold's card, the messages the
	// fold took out of pi's working list can be shown above it, read-only.
	const topMessage = state.messages.find((m) => m.role !== "system");
	const foldTop =
		!!onLoadFolded &&
		(state.messagesStart ?? 0) === 0 &&
		!(state.exchanges && olderQuestions > 0) &&
		isFoldCard(topMessage);
	const heldFolded =
		foldTop && folded && folded.conversationId === state.conversationId && foldCardRef.current === topMessage?.id
			? folded
			: null;
	const tailShown =
		foldPlan.tailRow && !(quietPlan.lastClosed && quietPlan.place.has(foldPlan.tailRow.key)) ? foldPlan.tailRow : null;

	return (
		<div className={`messages-wrap${exportImage.open ? " messages-exporting" : ""}`}>
			<div
				// anchor-live：未钉底（逃逸阅读）时启用原生滚动锚定，兜住部分跨视口
				// 边缘消息的占位⇄真身互换跳动；与钉底期的程序性再钉互斥（那时无此类）。
				className={`messages${searchOpen ? "" : stickBottom ? "" : " anchor-live"}`}
				ref={scrollRef}
				onScroll={onScroll}
				// Fork (sealed-tests): remember the user's own upward input, so onScroll can tell a
				// flick up from a layout collapse even when it arrives as one big jump.
				onWheel={(e) => {
					if (e.deltaY < 0) userUpAtRef.current = Date.now();
				}}
				onTouchStart={(e) => {
					touchYRef.current = e.touches[0]?.clientY ?? null;
				}}
				onTouchMove={(e) => {
					const y = e.touches[0]?.clientY;
					if (y === undefined) return;
					if (touchYRef.current !== null && y > touchYRef.current + 2) userUpAtRef.current = Date.now();
					touchYRef.current = y;
				}}
				onKeyDown={(e) => {
					if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") userUpAtRef.current = Date.now();
				}}
			>
				{foldTop && (!heldFolded || heldFolded.start > 0) && (
					<div className="load-older">
						<button
							type="button"
							onClick={() => {
								foldCardRef.current = topMessage?.id ?? null;
								onLoadFolded?.(heldFolded ? heldFolded.start : undefined);
							}}
						>
							{heldFolded ? t("loadFolded", { n: heldFolded.start }) : t("loadFoldedFirst")}
						</button>
					</div>
				)}
				{heldFolded && heldFolded.messages.length > 0 && (
					<div className="folded-history">
						{heldFolded.messages.map((m) =>
							m.role === "system" || m.role === "toolResult" ? null : (
								<Message
									key={`folded:${m.id}`}
									message={m}
									toolResults={foldedResults}
									liveOutputs={EMPTY_LIVE}
									toolStatuses={toolStatuses}
									streaming={false}
									isLast={false}
									thinkingWrap={thinkingWrap}
									toolsWrap={toolsWrap}
									toolImages={toolImages}
									searchActive={searchOpen}
								/>
							),
						)}
					</div>
				)}
				{state.exchanges
					? olderQuestions > 0 && (
							// exchange-digest：往前再取几轮摘要（提问 + 回答），不是一截原始消息。
							<div className="load-older">
								<button type="button" onClick={() => onLoadExchanges?.(firstDigestIndex)} disabled={!onLoadExchanges}>
									{t("loadOlderExchanges", { n: olderQuestions })}
								</button>
							</div>
						)
					: hasEarlierMessages(state) && (
							// 分页入口（chat-window-pagination）：只在真的有更老的消息时出现。
							<div className="load-older">
								<button type="button" onClick={() => loadEarlier()} disabled={!onLoadOlder}>
									{t("loadOlder", {
										n: (state as HistoryFields).historyWindow?.hiddenCount ?? state.messagesStart ?? 0,
									})}
								</button>
							</div>
						)}
				{state.exchanges?.flatMap(renderDigest)}
				<SelectionQuoteButton rootRef={scrollRef} sessionId={state.sessionId ?? state.conversationId} />
				{state.messages.length === 0 && !state.streamingMessage && pendingSends.length === 0 && (
					<div className="empty-state">
						{uiChatEmpty && uiChatEmpty.length > 0 && (
							<div className="chat-empty-slots">{renderSlotToolbar(uiChatEmpty, onUiAction, renderHostSlotEntry)}</div>
						)}
					</div>
				)}
				{state.messages.flatMap((m, i) => {
					// exchange-fold：这一轮的折叠行画在正文第一条之前；折着时步骤不画，回答只画文字
					const qp = quietPlan.place.get(m.id);
					const rowFold = qp ? undefined : foldPlan.rowBefore.get(m.id);
					const openHead = quietPlan.openHeads.get(m.id);
					const leadHead =
						i === 0 && quietPlan.leadRow ? renderQuietRow(quietPlan.leadRow, undefined, false, "ql") : null;
					const row = (
						<>
							{leadHead}
							{openHead ? renderQuietRow(openHead, openHead.lead ? undefined : m, true, "qo") : null}
							{rowFold ? renderFoldRow(rowFold) : null}
						</>
					);
					const hasRow = !!(leadHead || openHead || rowFold);
					if (qp) {
						if (qp.role === "hide") return withRow(hasRow ? <Fragment key={`qh:${m.id}`}>{row}</Fragment> : null, null);
						if (qp.role === "row")
							return withRow(hasRow ? <Fragment key={`qh:${m.id}`}>{row}</Fragment> : null, renderQuietRow(qp, m));
						const kept = ownerOnly(m);
						return withRow(
							hasRow ? <Fragment key={`qh:${m.id}`}>{row}</Fragment> : null,
							kept.content.length === 0 ? null : (
								<Message
									uiMessageActions={uiMessageActions}
									uiContextMessage={uiContextMessage}
									uiContextToolCall={uiContextToolCall}
									onUiAction={onUiAction}
									key={m.id}
									message={kept}
									onJump={jumpTo}
									toolResults={toolResults}
									liveOutputs={EMPTY_LIVE}
									toolStatuses={toolStatuses}
									streaming={msgStreaming}
									onKillBash={onKillBash}
									toolsWrap={toolsWrap}
									toolImages={toolImages}
									thinkingWrap={thinkingWrap}
									isLast={false}
									onEdit={onEdit}
									onEditAdmit={onEditAdmit}
									editContextKey={messageEditContextKey}
									questionAttachments={questionAttachments.get(m.id)}
									searchActive={searchOpen}
								/>
							),
						);
					}
					const rowEl = hasRow ? <Fragment key={`qh:${m.id}`}>{row}</Fragment> : null;
					// system 不占位——旧快照残留的空 SYSTEM 气泡直接丢掉，不进折叠行也不进 LazyMount。
					if (m.role === "system" || foldHides(m.id)) return withRow(rowEl, null);
					const fold = foldPlan.byMsg.get(m.id);
					const shown = fold && !foldOpen.has(fold.key) ? textOnly(m) : m;
					const isOld = oldRow(i, m);
					const isExpandedOld = isOld && expanded.has(m.id);
					if (isOld && !isExpandedOld) {
						// toolResult content lives inside its toolCall card — nothing to
						// show in the collapsed row either.
						if (m.role === "toolResult") return withRow(rowEl, null);
						return withRow(rowEl, <CollapsedMessage key={m.id} message={shown} onExpand={expand} />);
					}
					const qIdx = m.role === "user" ? qnIndex.get(m.id) : undefined;
					const show = !virtualOn || alwaysSet.has(m.id) || pinned.has(m.id) || !hiddenRef.current.has(m.id);
					return withRow(
						rowEl,
						<LazyMount
							key={m.id}
							id={m.id}
							show={show}
							height={getPlaceholderHeight(
								m.id,
								fingerprints.get(m.id) ?? -1,
								heightMetaRef.current,
								estimateMessageHeight(m.role, m.customType, visibleTextLength(shown)),
							)}
							containerRef={scrollRef}
							onMeasured={storeHeight}
							lazyRef={attachEl}
						>
							<Message
								uiMessageActions={uiMessageActions}
								uiContextMessage={uiContextMessage}
								uiContextToolCall={uiContextToolCall}
								onUiAction={onUiAction}
								key={m.id}
								message={shown}
								qnIndex={qIdx}
								qnActive={qIdx !== undefined ? qIdx === activeIdx : undefined}
								onJump={jumpTo}
								toolResults={toolResults}
								liveOutputs={hasToolCall(m) ? liveOutputs : EMPTY_LIVE}
								toolStatuses={toolStatuses}
								streaming={msgStreaming}
								onKillBash={onKillBash}
								onRetry={!sendingLook && m.id === lastId ? onRetry : undefined}
								toolsWrap={toolsWrap}
								toolImages={toolImages}
								thinkingWrap={thinkingWrap}
								isLast={!sendingLook && m.id === lastId}
								onEdit={onEdit}
								onEditAdmit={onEditAdmit}
								editContextKey={messageEditContextKey}
								onRewind={onRewind}
								rewindBusy={rewindBusy}
								rewindDropCount={rewindDropCount}
								questionAttachments={questionAttachments.get(m.id)}
								onCollapse={isExpandedOld ? collapse : undefined}
								searchActive={searchOpen}
								autoExpand={m.id === freshCompactionId}
							/>
						</LazyMount>,
					);
				})}
				{!state.isStreaming && pendingSends.length === 0 && (
					<SuggestionChips
						message={state.messages.at(-1)}
						actions={(state as UiState & { actionSuggestions?: ActionSuggestion[] }).actionSuggestions}
						sessionId={state.sessionId}
						onChoose={scrollToBottom}
					/>
				)}
				{tailShown && renderFoldRow(tailShown)}
				{streamShown && (
					<Message
						uiMessageActions={uiMessageActions}
						uiContextMessage={uiContextMessage}
						uiContextToolCall={uiContextToolCall}
						onUiAction={onUiAction}
						key={streamShown.id}
						message={streamShown}
						toolResults={toolResults}
						liveOutputs={hasToolCall(streamShown) ? liveOutputs : EMPTY_LIVE}
						toolStatuses={toolStatuses}
						streaming
						isLast
						onEdit={onEdit}
						onEditAdmit={onEditAdmit}
						editContextKey={messageEditContextKey}
						onKillBash={onKillBash}
						toolsWrap={toolsWrap}
						toolImages={toolImages}
						thinkingWrap={thinkingWrap}
						searchActive={searchOpen}
					/>
				)}
				{/* 仅流式中显示：isStreaming 为 false 说明运行已结算，此时若 retry
					残留必是过期 flag（结束信号丢失），不显示，后续成功消息/agent_end
					会把它清掉 */}
				{state.retry && state.isStreaming && (
					<div className="retry-notice" role="status" title={state.retry.errorMessage || undefined}>
						<span className="retry-pulse" />
						<span className="retry-text">
							{state.retry.maxAttempts > 0
								? t("retryingApi", {
										attempt: Math.max(1, state.retry.attempt),
										max: state.retry.maxAttempts,
										error: state.retry.errorMessage,
									})
								: t("retryingApiSoon", { error: state.retry.errorMessage })}
						</span>
					</div>
				)}
				{/* 压缩中常驻进度：不依赖 isStreaming（压缩本身也算 streaming，
					但即使结束信号丢失也要凭 compaction 字段显示，直到 compaction_end） */}
				{state.compaction && <CompactionBanner compaction={state.compaction} />}
				{state.rewinding && <RewindBanner startedAt={state.rewinding.startedAt} />}
				{state.tooBig && !state.isStreaming && !state.rewinding && !state.compaction && (
					<TooBigCard tooBig={state.tooBig} onFit={onRewindFit} />
				)}
				{listStreaming && messages.length === 0 && <div className="streaming-wait">{t("waitingResponse")}</div>}
				{state.queue.steering.map((text, i) => (
					<QueuedMessage
						key={`q-steer-${i}`}
						kind="steer"
						text={text}
						index={i}
						onRemoveQueued={onRemoveQueued}
						onRecallQueued={onRecallQueued}
					/>
				))}
				{state.queue.followUp.map((text, i) => (
					<QueuedMessage
						key={`q-fu-${i}`}
						kind="followUp"
						text={text}
						index={i}
						onRemoveQueued={onRemoveQueued}
						onRecallQueued={onRecallQueued}
					/>
				))}
				{/* optimistic-send: sent from this window, not confirmed yet. While the AI works the server
					puts them in the queue above, so they look queued; otherwise "working" follows them. */}
				{pendingSends.map((p) => (
					<PendingMessage
						key={`pending:${p.id}`}
						pending={p}
						queued={listStreaming}
						starting={p.id === lastSendingId}
						attachmentsShown={attachmentsLanded?.has(p.id) ?? false}
						onRetry={onRetrySend}
						onRemove={onRemoveSend}
					/>
				))}
				{pendingFold && (
					<ExchangeFoldRow key={`fold:${pendingFold.key}`} fold={pendingFold} open={false} onToggle={noFoldToggle} />
				)}
			</div>
			{!stickBottom && (
				<button type="button" className="scroll-bottom" onClick={scrollToBottom}>
					<FiArrowDown /> {t("backToBottom")}
				</button>
			)}
			<SearchBar
				containerRef={scrollRef}
				messages={messages}
				collapsedIds={searchCollapsedIds}
				toolResults={toolResults}
				onExpand={expandForSearch}
				onProgrammaticScroll={() => {
					// 搜索跳转让位贴底机制：之后再吸底部会覆盖搜索定位
					escapedRef.current = true;
					stickRef.current = false;
					setStickBottom(false);
				}}
				open={searchOpen}
				onClose={() => setSearchOpen(false)}
			/>
			{questions.length > 0 && (
				<div
					className={`qn-rail ${many ? "many" : ""}`}
					ref={railRef}
					aria-label={t("questionNavTitle")}
					style={{ "--rail-gap": `${railGap}px` } as CSSProperties}
				>
					{windowed && (
						<button
							type="button"
							className={`qn-more ${hiddenAbove === 0 ? "empty" : ""}`}
							aria-label={t("questionNavEarlier", { n: hiddenAbove })}
							title={t("questionNavEarlier", { n: hiddenAbove })}
							onClick={() => hiddenAbove > 0 && jumpTo(questions[win.start - 1].id)}
						>
							+{hiddenAbove}
						</button>
					)}
					{visible.map((q, j) => {
						const i = win.start + j;
						return (
							<button
								type="button"
								key={q.id}
								className={`qn-bar ${i === activeIdx ? "active" : ""}`}
								aria-label={`${i + 1}. ${q.text}`}
								onClick={() => jumpTo(q.id)}
							>
								<span className="qn-bar-text">
									{i + 1}. {q.text}
								</span>
							</button>
						);
					})}
					{windowed && (
						<button
							type="button"
							className={`qn-more ${hiddenBelow === 0 ? "empty" : ""}`}
							aria-label={t("questionNavLater", { n: hiddenBelow })}
							title={t("questionNavLater", { n: hiddenBelow })}
							onClick={() => hiddenBelow > 0 && jumpTo(questions[win.end].id)}
						>
							+{hiddenBelow}
						</button>
					)}
					{many && (
						<div className="qn-list">
							{questions.map((q, i) => (
								<button
									type="button"
									key={q.id}
									className={`qn-list-item ${i === activeIdx ? "active" : ""}`}
									aria-label={`${i + 1}. ${q.text}`}
									onClick={() => jumpTo(q.id)}
								>
									<span className="qn-list-idx">{i + 1}</span>
									<span className="qn-list-text">{q.text}</span>
								</button>
							))}
						</div>
					)}
				</div>
			)}
			<SaveImageDialog />
		</div>
	);
}
