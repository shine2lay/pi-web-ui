// Explicit diagnostic intake, never a fence exemption. No payload is returned.
import {
	constants,
	closeSync,
	fstatSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const allowed = new Map([
	["journal", ".pi-web-ui/role-message-guard/gen-50/journal.json"],
	["accepted", ".pi-web-ui/role-message-guard/gen-50/accepted.json"],
	["chains", ".pi-web-ui/role-messages-chains.jsonl"],
]);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const refuse = (why) => {
	throw new Error(`E_SEALED_INPUT: ${why}`);
};

function ownedPath(path, uid, directory = false) {
	if (!isAbsolute(path) || resolve(path) !== path) refuse("noncanonical path");
	const parents = [];
	for (let at = path; at !== dirname(at); at = dirname(at)) parents.unshift(at);
	for (const part of parents) {
		const stat = lstatSync(part);
		if (stat.isSymbolicLink()) refuse("symlink");
		if (part !== path && !stat.isDirectory()) refuse("non-directory ancestor");
		if (part === path && (stat.uid !== uid || (directory ? !stat.isDirectory() : !stat.isFile())))
			refuse("nonregular or unowned input");
	}
}
function stableRead(path, uid) {
	ownedPath(path, uid);
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const before = fstatSync(fd);
		if (!before.isFile() || before.uid !== uid) refuse("unowned open input");
		const bytes = readFileSync(fd);
		const after = fstatSync(fd),
			named = lstatSync(path);
		if (
			named.isSymbolicLink() ||
			before.dev !== named.dev ||
			before.ino !== named.ino ||
			before.size !== after.size ||
			before.mtimeMs !== after.mtimeMs ||
			before.ctimeMs !== after.ctimeMs ||
			after.size !== named.size ||
			after.mtimeMs !== named.mtimeMs ||
			after.ctimeMs !== named.ctimeMs
		)
			refuse("input changed while copying");
		return bytes;
	} finally {
		closeSync(fd);
	}
}
function privateDirectory(path, uid) {
	if (!isAbsolute(path) || resolve(path) !== path) refuse("noncanonical snapshot path");
	const parent = dirname(path);
	if (!exists(parent)) privateDirectory(parent, uid);
	else ownedPath(parent, uid, true);
	if (!exists(path)) mkdirSync(path, { mode: 0o700 });
	ownedPath(path, uid, true);
	if ((lstatSync(path).mode & 0o777) !== 0o700) refuse("snapshot directory must be 0700");
}
function durable(path, bytes) {
	const tmp = `${path}.pending`;
	if (exists(tmp)) {
		if (digest(stableRead(tmp, process.getuid())) !== digest(bytes)) refuse("interrupted copy differs");
	} else {
		const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
		try {
			writeFileSync(fd, bytes);
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	}
	renameSync(tmp, path);
	const dir = openSync(dirname(path), constants.O_RDONLY);
	try {
		fsyncSync(dir);
	} finally {
		closeSync(dir);
	}
}
function exists(path) {
	try {
		lstatSync(path);
		return true;
	} catch (e) {
		if (e.code === "ENOENT") return false;
		throw e;
	}
}

/** Library arguments are explicit for isolated tests; CLI pins real home and its private state root. */
export function admitDiagnosticInputs({ manifestPath, home, stateRoot, uid = process.getuid() }) {
	ownedPath(home, uid, true);
	const manifestBytes = stableRead(manifestPath, uid);
	const manifest = JSON.parse(manifestBytes);
	if (
		Object.keys(manifest).sort().join() !== "files,id,v" ||
		manifest.v !== 1 ||
		!/^home-recovery-[a-z0-9-]+$/.test(manifest.id) ||
		!Array.isArray(manifest.files) ||
		!manifest.files.length
	)
		refuse("invalid manifest");
	const names = new Set();
	const inputs = manifest.files.map((entry) => {
		if (
			Object.keys(entry).sort().join() !== "name,path,sha256" ||
			!allowed.has(entry.name) ||
			names.has(entry.name) ||
			entry.path !== join(home, allowed.get(entry.name)) ||
			!/^[a-f0-9]{64}$/.test(entry.sha256)
		)
			refuse("unexpected or duplicate exact input");
		names.add(entry.name);
		const bytes = stableRead(entry.path, uid);
		if (digest(bytes) !== entry.sha256) refuse("source hash drift");
		return { ...entry, bytes };
	});
	// All input validation precedes any snapshot mutation.
	privateDirectory(stateRoot, uid);
	const root = join(stateRoot, manifest.id);
	if (relative(stateRoot, root).includes(sep)) refuse("invalid snapshot id");
	privateDirectory(root, uid);
	const receipt = join(root, "manifest.json");
	const manifestHash = digest(manifestBytes);
	if (exists(receipt)) {
		if (digest(stableRead(receipt, uid)) !== manifestHash) refuse("same id with changed manifest");
	} else durable(receipt, manifestBytes);
	for (const input of inputs) {
		const output = join(root, `${input.name}.input`);
		if (exists(output)) {
			if (digest(stableRead(output, uid)) !== input.sha256 || (lstatSync(output).mode & 0o777) !== 0o600)
				refuse("snapshot drift");
		} else durable(output, input.bytes);
		if (digest(stableRead(output, uid)) !== input.sha256) refuse("snapshot readback mismatch");
	}
	// Detect changes across the whole capture, not merely within each read.
	for (const input of inputs) if (digest(stableRead(input.path, uid)) !== input.sha256) refuse("source hash drift");
	return {
		id: manifest.id,
		root,
		manifestSha256: manifestHash,
		files: inputs.map(({ name, path, sha256 }) => ({ name, source: path, sha256 })),
	};
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
	try {
		const [manifestPath, home, stateRoot] = process.argv.slice(2);
		if (!manifestPath || !home || !stateRoot || process.argv.length !== 5)
			refuse("expected manifest, pinned home, private state root");
		const receipt = admitDiagnosticInputs({ manifestPath: resolve(manifestPath), home, stateRoot });
		console.log(JSON.stringify(receipt));
	} catch (e) {
		// Never emit input bytes, JSON parse excerpts, or payload-bearing errors.
		console.error(e.message?.startsWith("E_SEALED_INPUT:") ? e.message : "E_SEALED_INPUT: unreadable or invalid input");
		process.exitCode = 1;
	}
}
