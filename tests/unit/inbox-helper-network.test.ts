import { EventEmitter } from "node:events";
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ lookup: vi.fn(), request: vi.fn() }));
vi.mock("node:dns/promises", () => ({ lookup: mocks.lookup }));
vi.mock("node:http", () => ({ request: mocks.request }));
vi.mock("node:https", () => ({ request: mocks.request }));
import { InboxHelperNetwork, type HelperNetworkBinding } from "../../server/inbox-helper-network.js";
import { publicHelperAddress } from "../../server/inbox-helper-public-address.js";

const binding: HelperNetworkBinding = {
	sessionId: "helper",
	leaseId: "lease",
	epoch: 1,
	toolName: "fetch_content",
	implementation: {},
};
function setup() {
	const current = vi.fn();
	const network = new InboxHelperNetwork(current);
	return { network, current, capability: network.bind(binding) };
}
function reply(status: number, location?: string) {
	mocks.request.mockImplementationOnce((_url, _options, accept) => {
		const req = new EventEmitter();
		Object.assign(req, {
			end: () => {
				const res = Object.assign(new EventEmitter(), { statusCode: status, headers: { location } });
				accept(res);
				res.emit("data", Buffer.from("public content"));
				res.emit("end");
			},
		});
		return req;
	});
}
beforeEach(() => {
	vi.resetAllMocks();
	mocks.lookup.mockResolvedValue([{ address: "93.184.216.34", family: 4 }]);
});
it.each([
	"0.0.0.0",
	"10.1.2.3",
	"100.100.100.200",
	"127.0.0.1",
	"169.254.169.254",
	"168.63.129.16",
	"172.16.0.1",
	"192.168.1.1",
	"198.18.0.1",
	"224.0.0.1",
	"::1",
	"::ffff:127.0.0.1",
	"fc00::1",
	"fe80::1",
	"2001:db8::1",
	"2002:7f00:1::1",
	"not-an-ip",
])("denies nonpublic destination %s before dispatch", async (address) => {
	expect(publicHelperAddress(address)).toBe(false);
	mocks.lookup.mockResolvedValue([{ address, family: address.includes(":") ? 6 : 4 }]);
	const { network, capability } = setup();
	await expect(network.get(capability, binding, "https://example.com")).rejects.toThrow();
	expect(mocks.request).not.toHaveBeenCalled();
});
it.each([
	"http://127.1",
	"http://2130706433",
	"http://0x7f000001",
	"https://user:pass@example.com",
	"file:///etc/passwd",
	"https://example.com:8443",
])("refuses unsafe URL %s", async (url) => {
	const { network, capability } = setup();
	await expect(network.get(capability, binding, url)).rejects.toThrow();
	expect(mocks.request).not.toHaveBeenCalled();
});
it("pins the actual socket lookup and never supplies authentication or proxy headers", async () => {
	const { network, capability } = setup();
	reply(200);
	const result = await network.get(capability, binding, "https://example.com/page");
	expect(result.status).toBe(200);
	const [url, options] = mocks.request.mock.calls[0];
	expect(url.hostname).toBe("example.com");
	expect(options).toEqual({ method: "GET", agent: false, lookup: expect.any(Function) });
	const callback = vi.fn();
	options.lookup("example.com", {}, callback);
	expect(callback).toHaveBeenCalledWith(null, "93.184.216.34", 4);
	options.lookup("example.com", { all: true }, callback);
	expect(callback).toHaveBeenLastCalledWith(null, [{ address: "93.184.216.34", family: 4 }]);
	expect(mocks.lookup).toHaveBeenCalledTimes(1);
});
it("refuses mixed public/private DNS without any dispatch", async () => {
	mocks.lookup.mockResolvedValue([
		{ address: "93.184.216.34", family: 4 },
		{ address: "10.0.0.1", family: 4 },
	]);
	const { network, capability } = setup();
	await expect(network.get(capability, binding, "https://example.com")).rejects.toThrow();
	expect(mocks.request).not.toHaveBeenCalled();
});
it("re-resolves same-host redirects and refuses rebinding before second dispatch", async () => {
	mocks.lookup
		.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }])
		.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
	reply(302, "/next");
	const { network, capability } = setup();
	await expect(network.get(capability, binding, "https://example.com")).rejects.toThrow();
	expect(mocks.lookup).toHaveBeenCalledTimes(2);
	expect(mocks.request).toHaveBeenCalledTimes(1);
});
it("follows public redirect hops only through the enforcing transport", async () => {
	reply(302, "https://other.example/page");
	reply(200);
	const { network, capability } = setup();
	expect((await network.get(capability, binding, "https://example.com")).url).toBe("https://other.example/page");
	expect(mocks.lookup).toHaveBeenCalledTimes(2);
	expect(mocks.request).toHaveBeenCalledTimes(2);
});
it("refuses stale lease after async DNS with zero downstream requests", async () => {
	const { network, capability, current } = setup();
	mocks.lookup.mockImplementation(async () => {
		current.mockImplementation(() => {
			throw new Error("E_RPI_STALE_LEASE");
		});
		return [{ address: "93.184.216.34", family: 4 }];
	});
	await expect(network.get(capability, binding, "https://example.com")).rejects.toThrow("E_RPI_STALE_LEASE");
	expect(mocks.request).not.toHaveBeenCalled();
});
it.each(["sessionId", "leaseId", "epoch", "toolName", "implementation"] as const)("fences changed %s", async (key) => {
	const { network, capability } = setup();
	const changed = { ...binding, [key]: key === "epoch" ? 2 : key === "implementation" ? {} : "different" };
	await expect(network.get(capability, changed, "https://example.com")).rejects.toThrow();
	expect(mocks.lookup).not.toHaveBeenCalled();
	expect(mocks.request).not.toHaveBeenCalled();
});
it("revocation invalidates capabilities", async () => {
	const { network, capability } = setup();
	network.revoke(capability);
	await expect(network.get(capability, binding, "https://example.com")).rejects.toThrow();
	expect(mocks.request).not.toHaveBeenCalled();
});
