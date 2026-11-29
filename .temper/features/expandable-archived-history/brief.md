# Chat page — expandable archived history (approved direction; plan only)

Grounded in [product brief](../../product/brief.md) and [personas](../../product/personas.md). Accountable lead: Ops; Product shapes meaning, Design owns presentation, Architecture owns the reader contract.
Owner source: Shine chose "Add expandable history" in Ops home on 2026-11-28, decision record `dr-3e6b8fe5010c` (Ops request rm-1691563c). The option he picked reads: "Plan a separate display-only way to browse archived messages and pictures without sending them back to the model."

## User Moment
Shine scrolls up in a long lead home chat to re-read an earlier exchange: a decision he gave, a picture a lead showed him. Where it was, one archive line now stands. The messages and pictures are safe in OpenViking, but reading them means leaving the chat and reading stored text elsewhere. He wants to open that section where it sits, read it as chat, and close it again, sure that looking changed nothing the model works from.

## Metrics vs Noise
- Primary, unchanged: the collapsed archive line is the default on every load. The 5-second first view of a chat stays as light as today.
- Added to the line: one plain control to expand, and only facts already recorded on the line (when it was archived). No message count: it would need a read before he asks. Nothing estimated.
- Expanded section: the original messages and pictures of that one section, in their original order, drawn with the chat's existing message components, visibly marked as archived history that the model no longer has. One control closes it.
- Honest states: loading; cannot be shown, with the real reason and a retry where retrying can help. A section is shown exactly as archived or not at all, never a best-effort part (Architecture #620). Never an empty section that looks like "nothing was here".
- Noise to keep out: opening sections by itself, reading any archived content before he asks, expand-all, search inside archives, counts or badges on the chat list.

## Non-Goals
- Changed: the archived-section line gains in-place expansion. Frozen: ordinary chat messages, composer, owner cards, what the model receives, omission receipts, what gets archived and when, retention, the archive write path (Rule 38).
- Never reinsert archived content into the model's context. Expanding must not be sent, counted towards the context estimate, written into the chat file, or archived again.
- No broad chat redesign, no new app, no change to the recovery threshold or the model window, no edit, delete or export of archived content.
- First useful slice only: one section at a time, read-only, in lead home chats, from the canonical archive reader. Every line that stands in for archived messages should behave the same for him; Architecture #620 decided: automatic archive lines and lead-made fold lines in lead homes share one reader in this slice; task-worker fold lines and older-format folds stay as today and say why.
- Independent of the urgent chat-lock repair (Ops #1179); neither waits on the other.

## Acceptance Checks
1. **Default unchanged, fit and Frozen.** A chat with several archive lines opens with all of them collapsed, and no archived content is read until he expands one. Live versus Proposed differs only by the expand control; Frozen components behave unchanged. At 320/390/1440px in light and dark: no overflow, overlap or console errors, and expand and collapse work by keyboard with a clear label.
2. **Expand and collapse.** Expanding one line shows that section's original messages and pictures in order, matching the archive exactly, marked as archived. Collapsing returns the single line. His reading position does not jump either way; a reload shows it collapsed.
3. **The model sees nothing new.** After expanding, collapsing and sending the next message, the chat file, the context estimate and the omission receipts are the same as if he had never expanded. Proven from the app's own state, not by reading what is sent to a model (Rule 8).
4. **Honest failure.** With the archive unreachable or a section missing, the line says it cannot be read, why, and offers retry. The chat stays usable and sending is never blocked while a section loads.
5. **Largest real case.** On a copy of the biggest real lead chat at test time (95 archive lines on 2026-11-28, 130 a day later; dated snapshots, not a ceiling), expanding a section keeps typing and sending responsive; the time to first archived message is measured and recorded, not assumed.

## Hypothesis
Problem/evidence: since 2026-11-28 lead home chats archive old runs automatically and show one line per section; Shine then asked to browse them inline rather than only through OpenViking (`dr-3e6b8fe5010c`). The same day, a whole-chat read froze the main thread (Ops #1178) and a long sparse-application hold blocked owner sends and chat opens (Ops #1179); browser-side unsent input was not observable, so no lost data is claimed. So anything that loads archives eagerly is a known risk. Change: expand one archived section in place, on request, display-only. Expected: in his prototype review he finds and re-reads an archived exchange without leaving the chat, and checks 3 and 5 hold on the real largest chat. Wrong if he still goes to OpenViking to read history, if expanding changes any model-side state, or if the page slows with sections collapsed.

## Handoff
Plan only: no project, task or build yet; Ops lead decides when to queue. Next, in order: Design prototypes on the real chat page with Live versus Proposed for Shine's review (Rule 38); Architecture then writes the reader contract (reading omitted sections for display only) and failing-first assertions for checks 2 to 5; Frontend and Ops build; QA runs the one blind final.
