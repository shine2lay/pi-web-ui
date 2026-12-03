import type { UiTaskRequesterInput } from "./protocol.js";
import type { RoleTurnCause, RoleOwnerAnswer, OwnerChannel } from "./role-replies.js";
import type { SentBy } from "./sent-by-message.js";

export type RoleDeliveryText = string | { compose: () => string | undefined; current: () => boolean };
export interface RoleDeliveryHow {
	/** CI reports need their own turn; do not merge their cause into a running owner's turn. */
	requireIdle?: boolean;
	requester?: UiTaskRequesterInput;
	cause?: RoleTurnCause;
	sendId?: string;
	forOwner?: RoleOwnerAnswer;
	ownerChannel?: OwnerChannel;
	sentBy?: SentBy;
	awaitTranscript?: boolean;
}
