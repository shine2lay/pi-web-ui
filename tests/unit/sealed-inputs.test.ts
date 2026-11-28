import { createHash } from "node:crypto";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { admitDiagnosticInputs } from "../../scripts/sealed-inputs.mjs";

let root: string, home: string, manifestPath: string, stateRoot: string, source: string;
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
const manifest = (path = source, hash = sha("synthetic journal")) => ({
	v: 1,
	id: "home-recovery-test",
	files: [{ name: "journal", path, sha256: hash }],
});
function put(value = manifest()) {
	writeFileSync(manifestPath, JSON.stringify(value), { mode: 0o600 });
}
const admit = () => admitDiagnosticInputs({ manifestPath, home, stateRoot });
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "sealed-inputs-"));
	home = join(root, "home");
	source = join(home, ".pi-web-ui/role-message-guard/gen-50/journal.json");
	mkdirSync(dirname(source), { recursive: true, mode: 0o700 });
	writeFileSync(source, "synthetic journal", { mode: 0o600 });
	manifestPath = join(root, "request.json");
	stateRoot = join(root, "snapshots");
	put();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it("copies exact approved inputs privately, reports only hashes/provenance and repeats without source writes", () => {
	const before = lstatSync(source);
	const result = admit();
	const copy = join(result.root, "journal.input");
	expect(sha(readFileSync(copy))).toBe(sha(readFileSync(source)));
	expect(lstatSync(result.root).mode & 0o777).toBe(0o700);
	expect(lstatSync(copy).mode & 0o777).toBe(0o600);
	const copied = lstatSync(copy);
	expect(admit()).toEqual(result);
	expect(lstatSync(copy).mtimeMs).toBe(copied.mtimeMs);
	expect(lstatSync(source).mtimeMs).toBe(before.mtimeMs);
	expect(lstatSync(source).ctimeMs).toBe(before.ctimeMs);
	expect(JSON.stringify(result).includes("synthetic journal")).toBe(false);
});
it("refuses extra paths, traversal, globs and a whole HOME root", () => {
	for (const path of [
		join(home, ".pi/auth.json"),
		`${home}/.pi-web-ui/../.pi-web-ui/role-message-guard/gen-50/journal.json`,
		`${home}/*`,
		home,
	]) {
		put(manifest(path));
		expect(admit).toThrow("unexpected or duplicate exact input");
	}
});
it("refuses source and ancestor symlinks", () => {
	const alternate = join(root, "elsewhere");
	writeFileSync(alternate, "synthetic journal");
	rmSync(source);
	symlinkSync(alternate, source);
	expect(admit).toThrow("symlink");
	rmSync(source);
	rmSync(dirname(source), { recursive: true });
	mkdirSync(alternate + "-dir");
	symlinkSync(alternate + "-dir", dirname(source));
	expect(admit).toThrow("symlink");
});
it("refuses source drift and changed manifest under the same id", () => {
	admit();
	writeFileSync(source, "different source");
	expect(admit).toThrow("source hash drift");
	put(manifest(source, sha("different source")));
	expect(admit).toThrow("same id with changed manifest");
});
it("refuses tampered copies, unowned sources, nonregular files and nonprivate root", () => {
	const result = admit();
	writeFileSync(join(result.root, "journal.input"), "tampered");
	expect(admit).toThrow("snapshot drift");
	expect(() => admitDiagnosticInputs({ manifestPath, home, stateRoot, uid: -1 })).toThrow("unowned");
	rmSync(source);
	mkdirSync(source);
	expect(admit).toThrow("nonregular");
	rmSync(source, { recursive: true });
	writeFileSync(source, "synthetic journal");
	chmodSync(stateRoot, 0o755);
	expect(admit).toThrow("0700");
});
it("resumes an interrupted snapshot with its original immutable manifest", () => {
	const result = admit();
	const copy = join(result.root, "journal.input");
	rmSync(copy);
	writeFileSync(`${copy}.pending`, "synthetic journal", { mode: 0o600 });
	expect(admit().manifestSha256).toBe(result.manifestSha256);
	expect(sha(readFileSync(copy))).toBe(sha("synthetic journal"));
});
