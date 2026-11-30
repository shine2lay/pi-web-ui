/** External worker fixture only. Never imported by production outside this harness. */
export function readDurableFoldBinding(source: string): never {
	throw Object.assign(new Error(source === "known" ? "unsupported-native-version" : "PRIVATE_WORKER_PAYLOAD"), {
		stack: "PRIVATE_WORKER_STACK",
	});
}
export const checkDurableRows = readDurableFoldBinding;
