import { expect, it } from "vitest";
// @ts-expect-error shipped ES module
import { ticketChannel } from "../../plugins/telegram/piworks-tickets.mjs";
// @ts-expect-error shipped ES module
import { isOwnerMessage } from "../../plugins/telegram/index.mjs";
it("persists only explicitly threaded private-owner replies before offset commit and replays the same answer key", async () => {
	const store = new Map(),
		sent: string[] = [],
		answers: unknown[] = [];
	let claimed = 0,
		lost = true;
	const setup = () =>
		ticketChannel({
			call: async (p: Record<string, unknown>) => {
				if (p.op === "claim")
					return { item: claimed++ < 2 ? { id: String(claimed), ticket: claimed, question: "synthetic" } : null };
				if (p.op === "answer") {
					answers.push(p);
					if (lost) {
						lost = false;
						throw Error("response lost");
					}
				}
				return { state: "answered" };
			},
			api: { call: async () => ({ message_id: 100 + sent.push("sent") }) },
			storage: store,
			bot: "7",
			owner: "8",
			isOwner: isOwnerMessage,
			escapeHtml: (s: string) => s,
		});
	let ch = setup();
	await ch.tick();
	await ch.tick();
	const msg = {
		from: { id: 8 },
		chat: { id: 8, type: "private" },
		text: "first answer",
		reply_to_message: { message_id: 101, from: { is_bot: true, id: 7 } },
	};
	for (const diff of [
		{ from: { id: 9 } },
		{ chat: { id: 8, type: "group" } },
		{ reply_to_message: null },
		{ reply_to_message: { message_id: 300, from: { is_bot: true, id: 7 } } },
	])
		expect(ch.capture({ update_id: 20, message: { ...msg, ...diff } })).toBe(false);
	expect(ch.capture({ update_id: 20, message: msg })).toBe(true);
	await expect(ch.tick()).rejects.toThrow();
	ch.close();
	ch = setup();
	await ch.tick();
	expect(answers).toHaveLength(2);
	expect(answers[0]).toEqual(answers[1]);
	expect(answers[0]).toMatchObject({ id: "1", message: 101, update: 20 });
	expect(ch.capture({ update_id: 21, message: msg })).toBe(true);
	await ch.tick();
	expect(answers).toHaveLength(2);
	expect(sent).toHaveLength(2);
});
