// The engine for a file setup owns: create it, update it, remove it, and refuse anything
// that is not a regular file carrying the owner's marker. It knows nothing of any harness.

import { NotARegularFile, type Seam } from "./seam.ts";

/** The most of an existing file that is read to decide whether it is ours. */
const READ_CAP = 65536;

const REFUSED = "refused (not a file setup owns)";

export type Managed = {
	path: string;
	mode: number;
	content: string;
	/** True when the text of an existing file is one setup wrote. */
	ours(text: string): boolean;
	/** The directories below the harness directory, outermost first, whose kind is checked; empty for the launcher. */
	below: readonly string[];
};

type State =
	| { state: "missing" }
	| { state: "own"; text: string }
	/** `at`: the first path that failed its check, a below-directory or the file itself. */
	| { state: "refused"; at: string };

/**
 * True when `path` is a directory, or a symbolic link whose target resolves to a directory
 * (capstone AB-2, SC-1): a link to a regular file, a FIFO or nothing is not one, though the
 * human may point a harness or state directory at a real directory elsewhere.
 */
export async function isDirectoryFollowing(
	seam: Seam,
	path: string,
): Promise<boolean> {
	const kind = await seam.fs.kind(path);
	if (kind === "directory") return true;
	if (kind !== "symlink") return false;
	const target = await seam.fs.realPath(path);
	return target !== undefined && (await seam.fs.kind(target)) === "directory";
}

/**
 * The path that blocks creating `path` (capstone R2-1): `path` itself, or the nearest of its
 * ancestors that exists, when that entry is not a directory (or a link to one); undefined when
 * the nearest existing entry is a directory, so `mkdirp` can create the rest. A dry run and a
 * real run then agree, because the real run's `mkdirp` would throw exactly there.
 */
export async function blockingAncestor(
	seam: Seam,
	path: string,
): Promise<string | undefined> {
	let current = path;
	for (;;) {
		if ((await seam.fs.kind(current)) !== "missing") {
			return (await isDirectoryFollowing(seam, current)) ? undefined : current;
		}
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
}

/** The last line of a setup or uninstall that a seam throw stopped at `label`; no error text. */
export function stoppedLine(label: string): string {
	return `stopped at ${label}: the client failed; the items above were done; run it again after fixing the cause`;
}

function dirname(path: string): string {
	const cut = path.lastIndexOf("/");
	return cut <= 0 ? "/" : path.slice(0, cut);
}

/** What is at the path, after checking each below-directory is a real directory. */
async function inspect(seam: Seam, file: Managed): Promise<State> {
	for (const directory of file.below) {
		const kind = await seam.fs.kind(directory);
		if (kind === "missing") return { state: "missing" }; // the rest are missing too
		if (kind !== "directory") return { state: "refused", at: directory };
	}
	const refused: State = { state: "refused", at: file.path };
	const kind = await seam.fs.kind(file.path);
	if (kind === "missing") return { state: "missing" };
	if (kind !== "file") return refused;
	let text: string | undefined | "too-long";
	try {
		text = await seam.fs.readText(file.path, READ_CAP);
	} catch {
		return refused;
	}
	if (text === undefined) return { state: "missing" }; // vanished since the kind check
	if (text === "too-long" || !file.ours(text)) return refused;
	return { state: "own", text };
}

/**
 * The outcome of `writeManaged`, and with a refusal the path to move or remove: the first
 * below-directory that is not a real directory, else the file itself.
 */
export async function writeManagedAt(
	seam: Seam,
	file: Managed,
	dryRun: boolean,
): Promise<{ outcome: string; at: string }> {
	const found = await inspect(seam, file);
	if (found.state === "refused") return { outcome: REFUSED, at: found.at };
	const at = file.path;
	if (found.state === "missing") {
		if (dryRun) return { outcome: "would create", at };
		await seam.fs.mkdirp(dirname(file.path), 0o755);
		await seam.fs.writeTextAtomic(file.path, file.content, file.mode);
		return { outcome: "created", at };
	}
	if (found.text === file.content) return { outcome: "unchanged", at };
	if (dryRun) return { outcome: "would update", at };
	await seam.fs.writeTextAtomic(file.path, file.content, file.mode);
	return { outcome: "updated", at };
}

/** `created`, `updated`, `unchanged`, their `would ...` forms when dry, or the refusal. */
export async function writeManaged(
	seam: Seam,
	file: Managed,
	dryRun: boolean,
): Promise<string> {
	return (await writeManagedAt(seam, file, dryRun)).outcome;
}

/** `removed`, `would remove`, `absent` or the refusal. */
export async function removeManaged(
	seam: Seam,
	file: Managed,
	dryRun: boolean,
): Promise<string> {
	const found = await inspect(seam, file);
	if (found.state === "refused") return REFUSED;
	if (found.state === "missing") return "absent";
	if (dryRun) return "would remove";
	try {
		await seam.fs.remove(file.path);
	} catch (error) {
		// capstone OQ1: only a non-file swapped in since the check is a refusal; any other throw
		// (EACCES, EROFS, a race that removed it) propagates, so the run stops at this item
		if (error instanceof NotARegularFile) return REFUSED;
		throw error;
	}
	return "removed";
}

/** True when the path holds a regular file carrying our marker, below real directories. */
export async function isOwn(seam: Seam, file: Managed): Promise<boolean> {
	return (await inspect(seam, file)).state === "own";
}
