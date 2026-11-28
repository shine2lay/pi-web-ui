/** Native store I/O only; parsing, admission and retention stay in their canonical owners. */
import { appendFileSync, chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fsyncDir, writeDurableBytes } from "./role-message-guard-host-files.js";

export interface RoleMessagePersistence {
	read(file: string): string;
	rename(from: string, to: string): void;
	saveStore(file: string, data: unknown): void;
	appendChains(file: string, facts: readonly unknown[]): void;
	replaceChains(file: string, facts: readonly unknown[]): void;
}

export const fileRoleMessagePersistence: RoleMessagePersistence = {
	read: (file) => readFileSync(file, "utf8"),
	rename: (from, to) => {
		renameSync(from, to);
	},
	saveStore: (file, data) => {
		mkdirSync(dirname(file), { recursive: true });
		const bytes = Buffer.from(JSON.stringify(data));
		writeDurableBytes(file, bytes);
		fsyncDir(dirname(file));
		if (!readFileSync(file).equals(bytes)) throw new Error("native role-message persistence readback mismatch");
	},
	appendChains: (file, facts) => {
		mkdirSync(dirname(file), { recursive: true });
		appendFileSync(file, facts.map((f) => `${JSON.stringify(f)}\n`).join(""), { mode: 0o600 });
		chmodSync(file, 0o600);
	},
	replaceChains: (file, facts) => {
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, facts.map((f) => `${JSON.stringify(f)}\n`).join(""), { mode: 0o600 });
		chmodSync(tmp, 0o600);
		renameSync(tmp, file);
	},
};
