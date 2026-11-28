const HEADER_RE = /^\[Role message (rm-[0-9a-f]{8}) /;

/** HOME's display-only unanswered prefix is not part of the original native message hash. */
export function roleMessageEvidenceText(text: string): string {
	const retry =
		/^\[Unanswered from attempt [1-9][0-9]* — reply with message_role kind "reply", replyTo "(rm-[0-9a-f]{8})"\]\n/.exec(
			text,
		);
	return retry && HEADER_RE.exec(text.slice(retry[0].length))?.[1] === retry[1] ? text.slice(retry[0].length) : text;
}

/** Parse identity only; callers must still verify original words and target against native evidence. */
export function roleMessageIdOf(text: string): string | undefined {
	return (
		HEADER_RE.exec(roleMessageEvidenceText(text))?.[1] ??
		/^Peer note from task #[^\n]+\n[^\n]+\n\[Peer note (pn-[0-9a-f]{16})\]/.exec(text)?.[1]
	);
}
