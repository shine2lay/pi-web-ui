import { identityOfEntry } from "./specialist-entry.js";
import type { CanonicalEntryModule } from "./inbox-helper-authority.js";

// Code only, not a binding/config/decision cache. Removing the queue host must not
// remove the canonical reader needed to recognize its orphaned helper journals.
let reader: CanonicalEntryModule["readInboxHelperEntry"] | undefined;
export function configureInboxHelperReader(read: CanonicalEntryModule["readInboxHelperEntry"]): void {
	reader = read;
}
export function readInboxHelperBranch(entries: Parameters<CanonicalEntryModule["readInboxHelperEntry"]>[0]) {
	const branch = [...entries];
	if (reader) return reader(branch);
	// Before canonical bootstrap, existing fail-closed single-entry classifications
	// may DENY an entire branch; they can never validate or authorize a helper.
	if (branch.some((entry) => identityOfEntry(entry) === "unusable")) {
		throw Object.assign(new Error("E_RPI_UNKNOWN"), { code: "E_RPI_UNKNOWN" });
	}
	return { result: "absent" as const };
}
