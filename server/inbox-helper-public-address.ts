import { BlockList, isIP } from "node:net";

const denied = new BlockList();
for (const [address, prefix] of [
	["0.0.0.0", 8],
	["10.0.0.0", 8],
	["100.64.0.0", 10],
	["127.0.0.0", 8],
	["168.63.129.16", 32],
	["169.254.0.0", 16],
	["172.16.0.0", 12],
	["192.0.0.0", 24],
	["192.0.2.0", 24],
	["192.88.99.0", 24],
	["192.168.0.0", 16],
	["198.18.0.0", 15],
	["198.51.100.0", 24],
	["203.0.113.0", 24],
	["224.0.0.0", 4],
	["240.0.0.0", 4],
] as const)
	denied.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
for (const [address, prefix] of [
	["2001::", 23], // special-purpose, including Teredo/benchmark/ORCHID
	["2001:db8::", 32],
	["2002::", 16], // documentation and 6to4 tunnelling
	["3fff::", 20],
] as const)
	denied.addSubnet(address, prefix, "ipv6");

/** Deliberately excludes IPv4-mapped IPv6 and transition mechanisms, not just RFC1918. */
export function publicHelperAddress(address: string): boolean {
	const family = isIP(address);
	if (family === 4) return !denied.check(address, "ipv4");
	return family === 6 && globalV6.check(address, "ipv6") && !denied.check(address, "ipv6");
}
