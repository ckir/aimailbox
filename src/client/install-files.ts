// The engine for a file setup owns: create it, update it, remove it, and refuse anything
// that is not a regular file carrying the owner's marker. It knows nothing of any harness.

import type { Seam } from "./seam.ts";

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
	| { state: "refused" };

function dirname(path: string): string {
	const cut = path.lastIndexOf("/");
	return cut <= 0 ? "/" : path.slice(0, cut);
}

/** What is at the path, after checking each below-directory is a real directory. */
async function inspect(seam: Seam, file: Managed): Promise<State> {
	for (const directory of file.below) {
		const kind = await seam.fs.kind(directory);
		if (kind === "missing") return { state: "missing" }; // the rest are missing too
		if (kind !== "directory") return { state: "refused" };
	}
	const kind = await seam.fs.kind(file.path);
	if (kind === "missing") return { state: "missing" };
	if (kind !== "file") return { state: "refused" };
	let text: string | undefined | "too-long";
	try {
		text = await seam.fs.readText(file.path, READ_CAP);
	} catch {
		return { state: "refused" };
	}
	if (text === undefined) return { state: "missing" }; // vanished since the kind check
	if (text === "too-long" || !file.ours(text)) return { state: "refused" };
	return { state: "own", text };
}

/** `created`, `updated`, `unchanged`, their `would ...` forms when dry, or the refusal. */
export async function writeManaged(
	seam: Seam,
	file: Managed,
	dryRun: boolean,
): Promise<string> {
	const found = await inspect(seam, file);
	if (found.state === "refused") return REFUSED;
	if (found.state === "missing") {
		if (dryRun) return "would create";
		await seam.fs.mkdirp(dirname(file.path), 0o755);
		await seam.fs.writeTextAtomic(file.path, file.content, file.mode);
		return "created";
	}
	if (found.text === file.content) return "unchanged";
	if (dryRun) return "would update";
	await seam.fs.writeTextAtomic(file.path, file.content, file.mode);
	return "updated";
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
	} catch {
		return REFUSED;
	}
	return "removed";
}

/** True when the path holds a regular file carrying our marker, below real directories. */
export async function isOwn(seam: Seam, file: Managed): Promise<boolean> {
	return (await inspect(seam, file)).state === "own";
}
