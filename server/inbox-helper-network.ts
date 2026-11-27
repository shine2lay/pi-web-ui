import { lookup } from "node:dns/promises";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { publicHelperAddress } from "./inbox-helper-public-address.js";

export interface HelperNetworkBinding {
	sessionId: string;
	leaseId: string;
	epoch: number;
	toolName: string;
	/** Exact registered implementation identity, not a model-supplied tool name. */
	implementation: object;
}
export interface HelperPublicResponse {
	url: string;
	status: number;
	body: Uint8Array;
}
const deny = (): never => {
	throw new Error("E_RPI_TOOL_DENIED");
};
const redirects = new Set([301, 302, 303, 307, 308]);

/** Inert until the host binds it to an actual registered implementation.
 * No fetch override, proxy, cookie jar, credentials, caller headers or alternate transport.
 * assertCurrent must use the canonical live registry/lease and current ceiling on EVERY call.
 */
export class InboxHelperNetwork {
	private readonly capabilities = new Map<object, Readonly<HelperNetworkBinding>>();
	constructor(private readonly assertCurrent: (binding: Readonly<HelperNetworkBinding>) => void) {}

	bind(binding: HelperNetworkBinding): object {
		if (
			!binding.sessionId ||
			!binding.leaseId ||
			!binding.toolName ||
			!Number.isSafeInteger(binding.epoch) ||
			binding.epoch < 0 ||
			!binding.implementation ||
			!["object", "function"].includes(typeof binding.implementation)
		)
			deny();
		const sealed = Object.freeze({ ...binding });
		this.assertCurrent(sealed);
		const capability = Object.freeze({});
		this.capabilities.set(capability, sealed);
		return capability;
	}

	revoke(capability: object): void {
		this.capabilities.delete(capability);
	}

	private check(capability: object, invocation: HelperNetworkBinding): void {
		const bound = this.capabilities.get(capability);
		if (
			!bound ||
			bound.sessionId !== invocation.sessionId ||
			bound.leaseId !== invocation.leaseId ||
			bound.epoch !== invocation.epoch ||
			bound.toolName !== invocation.toolName ||
			bound.implementation !== invocation.implementation
		)
			deny();
		this.assertCurrent(bound!);
	}

	async get(capability: object, invocation: HelperNetworkBinding, input: string): Promise<HelperPublicResponse> {
		// Snapshot caller references before the first await; no mutable authority input.
		const binding = Object.freeze({ ...invocation });
		let url: URL;
		try {
			url = new URL(input);
		} catch {
			return deny();
		}
		const visited = new Set<string>();
		for (;;) {
			this.check(capability, binding);
			if (
				!["http:", "https:"].includes(url.protocol) ||
				url.username ||
				url.password ||
				(url.port && url.port !== (url.protocol === "https:" ? "443" : "80"))
			)
				deny();
			url.hash = "";
			if (visited.has(url.href)) deny();
			visited.add(url.href);
			const hostname = url.hostname.replace(/^\[|\]$/g, "");
			const literal = isIP(hostname);
			const addresses = literal
				? [{ address: hostname, family: literal }]
				: await lookup(hostname, { all: true, verbatim: true });
			if (
				!addresses.length ||
				addresses.some((row) => !publicHelperAddress(row.address) || isIP(row.address) !== row.family)
			)
				deny();
			this.check(capability, binding);
			const destination = addresses[0];
			const response = await new Promise<{ status: number; location?: string; body: Uint8Array }>((resolve, reject) => {
				const request = url.protocol === "https:" ? httpsRequest : httpRequest;
				const req = request(
					url,
					{
						method: "GET",
						agent: false,
						// Keep original Host and TLS SNI/certificate verification; pin only the socket IP.
						lookup: (_host, options, callback) => {
							if (options.all) callback(null, [{ address: destination.address, family: destination.family }]);
							else callback(null, destination.address, destination.family);
						},
					},
					(res) => {
						const chunks: Buffer[] = [];
						res.on("data", (chunk) => {
							chunks.push(Buffer.from(chunk));
						});
						res.on("error", reject);
						res.on("aborted", () => reject(new Error("E_RPI_FETCH_ABORTED")));
						res.on("end", () =>
							resolve({ status: res.statusCode ?? 0, location: res.headers.location, body: Buffer.concat(chunks) }),
						);
					},
				);
				req.on("error", reject);
				req.end();
			});
			this.check(capability, binding);
			if (!redirects.has(response.status)) return { url: url.href, status: response.status, body: response.body };
			if (!response.location) deny();
			const next = new URL(response.location!, url);
			if (url.protocol === "https:" && next.protocol !== "https:") deny();
			url = next;
		}
	}
}
