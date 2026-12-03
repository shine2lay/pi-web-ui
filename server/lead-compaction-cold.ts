import { Worker } from "node:worker_threads";
import { isAbsolute } from "node:path";
import type { VerifiedCommit } from "./lead-compaction-contract.js";
import { nativeDetails, validateDraft } from "./lead-compaction-native.js";
import { formatRecoveryDiagnostic, readRecoveryDiagnostic } from "./lead-recovery-diagnostic.js";

function transportFailure(metadata?: unknown): Error {
	return Object.assign(new Error("cold-native-recovery-required"), {
		latestRecoveryFailure:
			readRecoveryDiagnostic(metadata) ??
			formatRecoveryDiagnostic("cold-transport", undefined, new Date().toISOString()),
	});
}

export interface ColdNativeConfig {
	sdkModule: string;
	openVikingRoot: string;
	planPath: string;
	sessionsRoot: string;
	identitiesDir: string;
	rolloutStatePath: string;
}
async function request(
	config: ColdNativeConfig,
	data: Record<string, unknown>,
): Promise<{
	nativeEntryId?: string;
	afterEstimate?: number;
	validated?: boolean;
	pending?: { applicationId: string; applicationHash: string; startEntryId: string }[];
	proof?: unknown;
	parsedFrom?: number;
}> {
	if (
		[
			config.sdkModule,
			config.openVikingRoot,
			config.planPath,
			config.sessionsRoot,
			config.identitiesDir,
			config.rolloutStatePath,
		].some((path) => typeof path !== "string" || !isAbsolute(path))
	)
		throw new Error("noncanonical-native-config");
	const extension = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
	const worker = new Worker(new URL(`./lead-compaction-cold-worker${extension}`, import.meta.url), {
		workerData: { config, ...data },
	});
	try {
		return await new Promise((resolve, reject) => {
			let settled = false;
			const once = (action: () => void) => {
				if (settled) return;
				settled = true;
				action();
			};
			worker.once("message", (message) =>
				once(() =>
					message?.result
						? resolve(message.result)
						: reject(
								message?.error === "E_SPARSE_ABANDONED"
									? Object.assign(new Error("E_SPARSE_ABANDONED"), { code: "E_SPARSE_ABANDONED" })
									: transportFailure(message?.latestRecoveryFailure),
							),
				),
			);
			worker.once("error", () => once(() => reject(transportFailure())));
			worker.once("exit", () => once(() => reject(transportFailure())));
		});
	} finally {
		await worker.terminate();
	}
}
/** Construct only inside trusted server integration; no client-selected paths or authority. */
export function coldNativeApply(
	config: ColdNativeConfig,
): (verified: VerifiedCommit) => Promise<{ nativeEntryId: string; afterEstimate?: number }> {
	return async (verified) => {
		if (verified.fence.cached) throw new Error("cold-cached-collision");
		if (verified.draft.strategy !== "sparse") validateDraft(verified.prepared, verified.draft);
		const result = await request(config, {
			verified,
			details: verified.draft.strategy === "sparse" ? undefined : nativeDetails(verified.prepared, verified.draft),
		});
		if (typeof result.nativeEntryId !== "string") throw transportFailure();
		return {
			nativeEntryId: result.nativeEntryId,
			...(typeof result.afterEstimate === "number" && Number.isFinite(result.afterEstimate)
				? { afterEstimate: result.afterEstimate }
				: {}),
		};
	};
}
export function nativeRecoveryInspection(config: ColdNativeConfig) {
	return async (source: string, sessionId: string) => {
		const result = await request(config, { mode: "inspect", source, sessionId });
		if (result.validated !== true) throw new Error("native-source-unverified");
		return result.pending ?? [];
	};
}
export interface NativePrefixVerifier {
	/** The plan's prefix bytes still hash to `hash`, and the whole file is durable (Ops #1179: one read and hash pass;
	 * rows before the last proof of this chat are parsed again only if their bytes changed). */
	(source: string, sessionId: string, bytes: number, hash: string): Promise<void>;
	/** Released pass: renew this chat's proof, so the check under the hold parses only rows appended after it. */
	prime(source: string, sessionId: string): Promise<void>;
	/** Where row parsing started in this chat's last check (0 = every row); for the slice log and tests. */
	parsedFrom(source: string, sessionId: string): number | undefined;
}
export function nativePrefixVerifier(config: ColdNativeConfig): NativePrefixVerifier {
	// Proofs are plain data the worker re-proves by hash; a failed check drops the chat's proof.
	const proofs = new Map<string, { proof: unknown; parsedFrom: number }>();
	const check = async (source: string, sessionId: string, plan: { bytes: number; hash: string } | undefined) => {
		const key = `${sessionId}\n${source}`;
		const known = proofs.get(key)?.proof;
		proofs.delete(key);
		const result = await request(config, { mode: "prefix", source, sessionId, known, ...plan });
		if (result.validated !== true || !result.proof) throw new Error("native-prefix-unverified");
		proofs.set(key, { proof: result.proof, parsedFrom: result.parsedFrom ?? 0 });
	};
	return Object.assign(
		(source: string, sessionId: string, bytes: number, hash: string) => check(source, sessionId, { bytes, hash }),
		{
			prime: (source: string, sessionId: string) => check(source, sessionId, undefined),
			parsedFrom: (source: string, sessionId: string) => proofs.get(`${sessionId}\n${source}`)?.parsedFrom,
		},
	);
}
export function nativeSourceVerifier(config: ColdNativeConfig): (source: string, sessionId: string) => Promise<void> {
	return async (source, sessionId) => {
		const result = await request(config, { mode: "inspect", source, sessionId });
		if (result.validated !== true) throw new Error("native-source-unverified");
	};
}
