// What the client knows about the place it is called from: the working tree, its remotes
// and branches, the private package names, and from those the scan context and the policy
// call. Git failing, a missing file or a damaged file never raises: the answer is "less".

import { LIMITS } from "../core/limits.ts";
import type { Call } from "../core/policy.ts";
import { canonicalRemote } from "../core/policy.ts";
import type { ScanContext } from "../core/scanner.ts";
import { resolvePath } from "./paths.ts";
import type { Seam } from "./seam.ts";

/**
 * What a draft stores for each remote git printed that `canonicalRemote` refused: never the
 * raw URL (it may hold a path or credentials), only this fixed text. The value must stay one
 * `canonicalRemote` refuses, so that `send`, which hands the stored remotes to the policy as
 * the origin's raw remotes, still sees "a remote that cannot be compared" and fails closed;
 * and it never equals a canonical remote, so it matches no rule and no other workspace.
 */
export const UNPARSABLE_REMOTE = "unparsable-remote";

export type Workspace = {
	/** The call directory, resolved by `resolvePath`. */
	callDir: string;
	/** The top level of the working tree, resolved by `resolvePath`; the call directory outside one. */
	workspaceDir: string;
	/** `seam.cwd()` exactly as given. */
	givenCallDir: string;
	/** git's `--show-toplevel` as printed, without its line feed; `givenCallDir` outside a working tree. */
	givenWorkspaceDir: string;
	/** The home directory, resolved by `resolvePath`; empty when the home directory is. */
	homeDir: string;
	/** Canonical `host/path` of each remote, deduplicated; the ones `canonicalRemote` refuses are left out. */
	remotes: string[];
	/** Each remote URL as git printed it, deduplicated. */
	rawRemotes: string[];
	/** How many raw remotes `canonicalRemote` refused. */
	refusedRemotes: number;
	/** Local branches other than main, master and the branch origin/HEAD points at. */
	branches: string[];
	/** Names of private packages read from the workspace directory. */
	privatePackages: string[];
};

const ARGS = {
	topLevel: ["rev-parse", "--show-toplevel"],
	remotes: ["config", "--get-regexp", "^remote\\..*\\.url$"],
	branches: ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
	originHead: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
	current: ["branch", "--show-current"],
} as const;

const FAILED: { ok: boolean; stdout: string } = { ok: false, stdout: "" };

async function runGit(
	seam: Seam,
	args: readonly string[],
	cwd: string,
): Promise<{ ok: boolean; stdout: string }> {
	try {
		return await seam.git(args, cwd);
	} catch {
		return FAILED;
	}
}

/** The resolved path; the given one when the file system cannot answer. */
async function resolveOrGiven(seam: Seam, given: string): Promise<string> {
	try {
		return await resolvePath(seam, given);
	} catch {
		return given;
	}
}

function lines(text: string): string[] {
	return text.split(/\r?\n/).filter((line) => line !== "");
}

function unique(values: readonly string[]): string[] {
	return [...new Set(values)];
}

/** `remote.<name>.url <value>`: the name may hold a space, the value is kept as printed. */
const REMOTE_LINE = /^remote\.(.+)\.url (.*)$/;

function remoteUrls(text: string): string[] {
	const urls: string[] = [];
	for (const line of lines(text)) {
		const value = REMOTE_LINE.exec(line)?.[2];
		if (value !== undefined && value !== "") urls.push(value);
	}
	return unique(urls);
}

// git prints the short name with a longer prefix when a tag has the same name
const ORIGIN_PREFIXES = ["remotes/origin/", "origin/"];

async function readPackageJson(
	seam: Seam,
	file: string,
): Promise<string | undefined> {
	const text = await readCapped(seam, file);
	if (text === undefined) return undefined;
	try {
		const value: unknown = JSON.parse(text);
		if (typeof value !== "object" || value === null || Array.isArray(value)) {
			return undefined;
		}
		const record = value as Record<string, unknown>;
		const name = record.name;
		return record.private === true && typeof name === "string" && name !== ""
			? name
			: undefined;
	} catch {
		return undefined;
	}
}

const TABLE_HEADER = /^\s*\[\[?\s*([^\]]*?)\s*\]\]?\s*(?:#.*)?$/;
const NAME_LINE = /^\s*name\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/;
const PUBLISH_FALSE = /^\s*publish\s*=\s*false\s*(?:#.*)?$/;

/**
 * A heuristic, not a TOML parser: inside the `[package]` table, a line `name = "..."` and
 * a line `publish = false`. Both must be there.
 */
async function readCargoToml(
	seam: Seam,
	file: string,
): Promise<string | undefined> {
	const text = await readCapped(seam, file);
	if (text === undefined) return undefined;
	let inPackage = false;
	let name: string | undefined;
	let privateCrate = false;
	for (const line of text.split(/\r?\n/)) {
		const header = TABLE_HEADER.exec(line);
		if (header !== null) {
			inPackage = header[1] === "package" && !line.trimStart().startsWith("[[");
			continue;
		}
		if (!inPackage) continue;
		const named = NAME_LINE.exec(line);
		if (named !== null) {
			name = named[1] ?? named[2];
		} else if (PUBLISH_FALSE.test(line)) {
			privateCrate = true;
		}
	}
	return privateCrate && name !== undefined && name !== "" ? name : undefined;
}

/** The text of a file, or undefined when it is missing, too long, not a regular file or unreadable. */
async function readCapped(
	seam: Seam,
	file: string,
): Promise<string | undefined> {
	try {
		const text = await seam.fs.readText(file, LIMITS.lockFileBytes);
		return text === undefined || text === "too-long" ? undefined : text;
	} catch {
		return undefined;
	}
}

async function privatePackageNames(
	seam: Seam,
	workspaceDir: string,
): Promise<string[]> {
	const [js, rust] = await Promise.all([
		readPackageJson(seam, `${workspaceDir}/package.json`),
		readCargoToml(seam, `${workspaceDir}/Cargo.toml`),
	]);
	return unique([js, rust].filter((name) => name !== undefined));
}

/**
 * The nearest of `start` and its ancestors that holds a `.git` entry (a directory, or a file
 * in a worktree), as the path is built from `start`; undefined when none does. A probe that
 * throws counts as not found, and the walk goes on.
 */
async function nearestWorkingTree(
	seam: Seam,
	start: string,
): Promise<string | undefined> {
	let dir = start;
	for (;;) {
		const base = dir.replace(/\/+$/, "");
		let found = false;
		try {
			found = await seam.fs.exists(`${base}/.git`);
		} catch {
			found = false;
		}
		if (found) return dir;
		// the walk ends after the root: `/` trims to an empty base, which has no parent to cut
		// to; a relative path has no ancestors to look at
		if (base === "" || !base.startsWith("/")) return undefined;
		const cut = base.lastIndexOf("/");
		dir = cut === 0 ? "/" : base.slice(0, cut);
	}
}

/** The facts for a call from `seam.cwd()`. */
export async function workspaceFacts(seam: Seam): Promise<Workspace> {
	return factsFor(seam, seam.cwd());
}

/** The facts for a call from `givenCallDir`; git runs there. */
export async function factsFor(
	seam: Seam,
	givenCallDir: string,
): Promise<Workspace> {
	const callDir = await resolveOrGiven(seam, givenCallDir);
	const home = seam.os.homeDir();
	const homeDir = home === "" ? "" : await resolveOrGiven(seam, home);

	const base: Workspace = {
		callDir,
		workspaceDir: callDir,
		givenCallDir,
		givenWorkspaceDir: givenCallDir,
		homeDir,
		remotes: [],
		rawRemotes: [],
		refusedRemotes: 0,
		branches: [],
		privatePackages: [],
	};

	// the top level first: when it fails this is not a working tree, and a stalled git
	// costs one limit, not five
	const top = await runGit(seam, ARGS.topLevel, callDir);
	const printed = top.stdout.replace(/\r?\n$/, "");
	if (!top.ok || printed === "") {
		// git failing (absent, timed out, refused) must not hide the top of the working tree:
		// a veto there still counts from a subdirectory, so the nearest `.git` entry stands in
		// for git's top level. Remotes and branches stay empty: only git can tell them. The
		// private package names need no git and are read from that workspace directory.
		const found = await nearestWorkingTree(seam, callDir);
		const workspaceDir =
			found === undefined ? callDir : await resolveOrGiven(seam, found);
		return {
			...base,
			workspaceDir,
			givenWorkspaceDir: found ?? givenCallDir,
			privatePackages: await privatePackageNames(seam, workspaceDir),
		};
	}
	const workspaceDir = await resolveOrGiven(seam, printed);

	const [remotesOut, branchesOut, originHeadOut, currentOut] =
		await Promise.all([
			runGit(seam, ARGS.remotes, callDir),
			runGit(seam, ARGS.branches, callDir),
			runGit(seam, ARGS.originHead, callDir),
			runGit(seam, ARGS.current, callDir),
		]);

	const rawRemotes = remotesOut.ok ? remoteUrls(remotesOut.stdout) : [];
	const remotes: string[] = [];
	let refusedRemotes = 0;
	for (const raw of rawRemotes) {
		const canonical = canonicalRemote(raw);
		if (canonical === undefined) refusedRemotes += 1;
		else remotes.push(canonical);
	}

	const defaults = new Set(["main", "master"]);
	if (originHeadOut.ok) {
		const target = lines(originHeadOut.stdout)[0];
		if (target !== undefined) {
			const prefix = ORIGIN_PREFIXES.find((p) => target.startsWith(p));
			defaults.add(prefix === undefined ? target : target.slice(prefix.length));
		}
	}
	const names = branchesOut.ok ? lines(branchesOut.stdout) : [];
	const current = currentOut.ok ? lines(currentOut.stdout)[0] : undefined;
	// a branch with no commit yet is not in for-each-ref but is the current branch
	if (current !== undefined) names.push(current);
	const branches = unique(names.filter((name) => !defaults.has(name)));

	return {
		...base,
		workspaceDir,
		givenWorkspaceDir: printed,
		remotes: unique(remotes),
		rawRemotes,
		refusedRemotes,
		branches,
		privatePackages: await privatePackageNames(seam, workspaceDir),
	};
}

/** The non-empty values once each, in order. */
function distinct(values: readonly (string | undefined)[]): string[] {
	return unique(values.filter((v): v is string => v !== undefined && v !== ""));
}

export function scanContext(seam: Seam, ws: Workspace): ScanContext {
	const env: { name: string; value: string }[] = [];
	for (const [name, value] of Object.entries(seam.env)) {
		if (value !== undefined) env.push({ name, value });
	}
	return {
		homeDirs: distinct([seam.os.homeDir(), ws.homeDir]),
		// "/" would match every path in a note
		workDirs: distinct([
			ws.givenCallDir,
			ws.callDir,
			ws.givenWorkspaceDir,
			ws.workspaceDir,
		]).filter((dir) => dir !== "/"),
		userNames: distinct([seam.os.userName(), seam.env.USER, seam.env.LOGNAME]),
		hostNames: distinct([seam.os.hostName(), ...seam.os.addresses()]),
		privateRemotes: [...ws.remotes],
		nonDefaultBranches: [...ws.branches],
		privatePackageNames: [...ws.privatePackages],
		env,
	};
}

export function policyCall(ws: Workspace, vetoed: boolean): Call {
	return { directory: ws.callDir, remotes: [...ws.rawRemotes], vetoed };
}
