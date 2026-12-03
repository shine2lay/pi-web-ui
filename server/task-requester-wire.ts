/** Accepted proposal inputs, not proof of plan consent or work authority. */
export type UiTaskRequesterInput =
	| { kind: "owner"; channel: "browser" | "telegram"; id: string; person?: string }
	| {
			kind: "role";
			role: string;
			id: string;
			message: "question" | "request" | "reply";
			forOwner?: true;
			ownerIds?: string[];
			tags?: string[];
			person?: string;
			via?: "inbox-helper";
			opKey?: string;
			payloadSha256?: string;
	  }
	| { kind: "unknown" };
export interface UiTaskRequester {
	v: 1;
	inputs: UiTaskRequesterInput[];
}
