// The policy file and the veto file: reading them, `policy allow` and `policy show`. A
// policy that cannot be read, a veto that cannot be examined and a path that cannot be
// resolved all fail closed: deny, vetoed, refused.

import { LIMITS } from "../core/limits.ts";
import type {
	Permission,
	Policy,
	PolicyEntry,
	PolicyError,
	PolicyMode,
	Resolution,
} from "../core/policy.ts";
import {
	DEFAULT_POLICY,
	policyPermission,
	readPolicy,
	resolvePolicy,
} from "../core/policy.ts";
import { factsFor, type Workspace } from "./context.ts";
import { NO_HOME, policyPath, resolvePath, showPath } from "./paths.ts";
import type { CommandResult, Seam } from "./seam.ts";

export type PolicyProblem =
	| PolicyError
	| "too-long"
	| "not-json"
	| "unresolvable";

export type Decision = {
	resolution: Resolution;
	permission: Permission;
	problem?: PolicyProblem;
	/**
	 * The resolved call directory the decision was taken for; when the call directory cannot
	 * be resolved (problem "unresolvable"), the raw call directory as it was given.
	 */
	directory: string;
};

type Place = Pick<Workspace, "callDir" | "workspaceDir" | "rawRemotes">;

const VETO_FILE = ".aimailbox-veto";
const FILE_MODE = 0o600;
const DIRECTORY_MODE = 0o700;

type Stored =
	| { state: "missing" }
	| { state: "ok"; policy: Policy }
	| { state: "problem"; problem: PolicyProblem };

/** Reads and validates the file at `file`; nothing is trimmed or corrected. Never throws. */
async function readStored(seam: Seam, file: string): Promise<Stored> {
	let text: string | undefined | "too-long";
	try {
		text = await seam.fs.readText(file, LIMITS.policyFileBytes);
	} catch {
		// a directory, a FIFO or a device: not readable as JSON text
		return { state: "problem", problem: "not-json" };
	}
	if (text === undefined) return { state: "missing" };
	if (text === "too-long") return { state: "problem", problem: "too-long" };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return { state: "problem", problem: "not-json" };
	}
	const read = readPolicy(parsed);
	if (!read.ok) return { state: "problem", problem: read.error };
	return { state: "ok", policy: read.value };
}

/**
 * How many rules the file at `file` holds, when it reads and validates; undefined when it is
 * missing, too long, not JSON text or refused by `readPolicy`. Never throws.
 */
export async function countPolicyRules(
	seam: Seam,
	file: string,
): Promise<number | undefined> {
	const stored = await readStored(seam, file);
	return stored.state === "ok" ? stored.policy.rules.length : undefined;
}

/** The policy with every `directory` rule put through `resolvePath`; a `remote` rule is left as stored. Throws when the file system cannot answer. */
async function resolveRules(seam: Seam, policy: Policy): Promise<Policy> {
	const rules: PolicyEntry[] = [];
	for (const entry of policy.rules) {
		if ("directory" in entry) {
			rules.push({
				...entry,
				directory: await resolvePath(seam, entry.directory),
			});
		} else {
			rules.push(entry);
		}
	}
	return { ...policy, rules };
}

type Loaded = {
	/** The rules as the file has them (what `policy show` lists). */
	stored: Policy;
	/** The rules as matching uses them. */
	policy: Policy;
	problem?: PolicyProblem;
};

function withProblem(problem: PolicyProblem): Loaded {
	return { stored: DEFAULT_POLICY, policy: DEFAULT_POLICY, problem };
}

async function load(seam: Seam, file: string | undefined): Promise<Loaded> {
	if (file === undefined)
		return { stored: DEFAULT_POLICY, policy: DEFAULT_POLICY };
	const stored = await readStored(seam, file);
	if (stored.state === "missing") {
		return { stored: DEFAULT_POLICY, policy: DEFAULT_POLICY };
	}
	if (stored.state === "problem") return withProblem(stored.problem);
	try {
		return {
			stored: stored.policy,
			policy: await resolveRules(seam, stored.policy),
		};
	} catch {
		// a rule that cannot be placed could be the one that denies: the whole file is refused
		return withProblem("unresolvable");
	}
}

/**
 * The policy as matching uses it. A missing file, or no place to keep one, gives
 * `DEFAULT_POLICY`; a file that is too long, not JSON text or refused by `readPolicy`
 * gives `DEFAULT_POLICY` and the name of the problem (never the file's content).
 */
export async function loadPolicy(
	seam: Seam,
): Promise<{ policy: Policy; problem?: PolicyProblem }> {
	const loaded = await load(seam, policyPath(seam));
	return loaded.problem === undefined
		? { policy: loaded.policy }
		: { policy: loaded.policy, problem: loaded.problem };
}

/** True when `.aimailbox-veto` (any kind of entry) is in the workspace directory; a veto that cannot be examined stands. */
export async function isVetoed(
	seam: Seam,
	ws: Pick<Workspace, "workspaceDir">,
): Promise<boolean> {
	const base = ws.workspaceDir.replace(/\/+$/, "");
	try {
		// lstat: a dangling or looping symbolic link named so is an entry too (R25)
		return await seam.fs.entryExists(`${base}/${VETO_FILE}`);
	} catch {
		return true;
	}
}

async function decideWith(
	seam: Seam,
	loaded: Loaded,
	ws: Place,
): Promise<Decision> {
	// the veto depends on the workspace directory only, so it is known before the call
	// directory is resolved and survives a call directory that cannot be (R26)
	const vetoed = await isVetoed(seam, ws);
	let directory: string;
	try {
		directory = await resolvePath(seam, ws.callDir);
	} catch {
		// a call directory that cannot be placed could sit under a deny rule: no rule is
		// consulted, and above all not the default mode
		const resolution: Resolution = {
			mode: "deny",
			vetoed,
			unattendedPostRead: false,
		};
		return {
			resolution,
			permission: policyPermission(resolution, "other"),
			problem: "unresolvable",
			directory: ws.callDir,
		};
	}
	const resolution = resolvePolicy(loaded.policy, {
		directory,
		remotes: ws.rawRemotes,
		vetoed,
	});
	const decision: Decision = {
		resolution,
		permission: policyPermission(resolution, "other"),
		directory,
	};
	if (loaded.problem !== undefined) decision.problem = loaded.problem;
	return decision;
}

/** The decision for a call from `ws.callDir`; the veto is looked for in `ws.workspaceDir`. */
export async function decide(seam: Seam, ws: Place): Promise<Decision> {
	return decideWith(seam, await load(seam, policyPath(seam)), ws);
}

const RESTRICTION: Record<PolicyMode, number> = {
	allow: 0,
	"confirm-each": 1,
	deny: 2,
};

const restriction = (decision: Decision): number =>
	decision.resolution.vetoed
		? RESTRICTION.deny
		: RESTRICTION[decision.resolution.mode];

/** The more restrictive of two decisions; `a` on a tie. A veto in either stands and unattended sends need both. */
export function stricter(a: Decision, b: Decision): Decision {
	const supplier = restriction(b) > restriction(a) ? b : a;
	const vetoed = a.resolution.vetoed || b.resolution.vetoed;
	const resolution: Resolution = {
		mode: vetoed ? "deny" : supplier.resolution.mode,
		vetoed,
		unattendedPostRead:
			!vetoed &&
			a.resolution.unattendedPostRead &&
			b.resolution.unattendedPostRead,
	};
	const decision: Decision = {
		resolution,
		permission: policyPermission(resolution, "other"),
		directory: supplier.directory,
	};
	const problem = a.problem ?? b.problem;
	if (problem !== undefined) decision.problem = problem;
	return decision;
}

const dirOf = (file: string): string => {
	const cut = file.lastIndexOf("/");
	return cut <= 0 ? "/" : file.slice(0, cut);
};

/** True when a stored rule directory and an already resolved directory are the same place. */
async function samePlace(
	seam: Seam,
	stored: string,
	resolved: string,
): Promise<boolean> {
	try {
		return (await resolvePath(seam, stored)) === resolved;
	} catch {
		return stored === resolved;
	}
}

/** The policy `policy allow` starts from: the stored one, or the default with no rules. */
function startingPolicy(stored: Stored & { state: "ok" | "missing" }): Policy {
	return stored.state === "ok"
		? stored.policy
		: { ...DEFAULT_POLICY, rules: [] as PolicyEntry[] };
}

/**
 * `existing` with an allow rule for the resolved `directory`, exactly as `policy allow`
 * writes it: an existing rule for the same place is replaced where it stands, else the rule
 * goes last; the result is validated again. Throws when the file system cannot answer.
 */
async function withAllowRule(
	seam: Seam,
	existing: Policy,
	resolved: string,
): Promise<ReturnType<typeof readPolicy>> {
	const rule: PolicyEntry = { directory: resolved, mode: "allow" };
	const rules: PolicyEntry[] = [];
	let placed = false;
	for (const entry of existing.rules) {
		if (
			"directory" in entry &&
			(await samePlace(seam, entry.directory, resolved))
		) {
			// the existing rule for this directory is replaced where it stands
			if (!placed) rules.push(rule);
			placed = true;
		} else {
			rules.push(entry);
		}
	}
	if (!placed) rules.push(rule);
	return readPolicy({ ...existing, rules });
}

/**
 * True only when, after `policy allow <directory>`, every place in `places` would resolve to
 * allow (permission yes) and none is vetoed: the command `send` offers must do what it says.
 * A remote rule, a stricter ancestor rule, a veto, a place the new rule does not cover and a
 * policy file with a problem (which `policy allow` refuses) all give false; so does a file
 * system that cannot answer. No policy path at all is read as the default, as `decide` does.
 */
export async function wouldAllow(
	seam: Seam,
	places: readonly Place[],
	directory: string,
): Promise<boolean> {
	try {
		const file = policyPath(seam);
		const stored: Stored =
			file === undefined ? { state: "missing" } : await readStored(seam, file);
		if (stored.state === "problem") return false;
		const resolved = await resolvePath(seam, directory);
		const edited = await withAllowRule(seam, startingPolicy(stored), resolved);
		if (!edited.ok) return false;
		const policy = await resolveRules(seam, edited.value);
		for (const place of places) {
			const resolution = resolvePolicy(policy, {
				directory: await resolvePath(seam, place.callDir),
				remotes: place.rawRemotes,
				vetoed: await isVetoed(seam, place),
			});
			if (
				resolution.vetoed ||
				policyPermission(resolution, "other") !== "yes"
			) {
				return false;
			}
		}
		return true;
	} catch {
		return false;
	}
}

/**
 * The mode a call from `resolved` itself gets under `policy`, with that directory's own remotes
 * and veto (a veto is a deny). The line it feeds is advisory: when the directory's facts cannot
 * be gathered it falls back to what the directory rules alone give.
 */
async function effectiveMode(
	seam: Seam,
	policy: Policy,
	resolved: string,
): Promise<PolicyMode> {
	let remotes: string[] = [];
	let vetoed = false;
	try {
		const facts = await factsFor(seam, resolved);
		remotes = facts.rawRemotes;
		vetoed = await isVetoed(seam, facts);
	} catch {
		// advisory only: the directory rules alone
	}
	return resolvePolicy(policy, { directory: resolved, remotes, vetoed }).mode;
}

/** `policy allow <directory>`: a human at a terminal adds an allow rule. */
export async function allowDirectory(
	seam: Seam,
	directory: string,
): Promise<CommandResult> {
	if (!seam.isInteractive()) {
		return {
			text: "policy allow needs a human at an interactive terminal; it was not run.",
			exit: 1,
		};
	}
	if (!directory.startsWith("/") || directory.includes("\0")) {
		return {
			text: `policy allow needs an absolute directory path without a NUL character; got ${showPath(directory)}`,
			exit: 2,
		};
	}
	const file = policyPath(seam);
	if (file === undefined) return { text: NO_HOME, exit: 3 };
	const shownFile = showPath(file);

	const stored = await readStored(seam, file);
	if (stored.state === "problem") {
		return {
			text: `policy allow refused: the policy file ${shownFile} cannot be used (${stored.problem}), so it was not changed. Fix or remove it, then run this again.`,
			exit: 1,
		};
	}
	const existing = startingPolicy(stored);

	let resolved: string;
	let edited: Policy;
	let effective: PolicyMode;
	let warn: boolean;
	try {
		resolved = await resolvePath(seam, directory);
		const validated = await withAllowRule(seam, existing, resolved);
		if (!validated.ok) {
			return {
				text: `policy allow refused: the edited policy would not validate (${validated.error}), so the policy file ${shownFile} was not changed.`,
				exit: 1,
			};
		}
		edited = validated.value;
		effective = await effectiveMode(
			seam,
			await resolveRules(seam, edited),
			resolved,
		);
		const home = seam.os.homeDir();
		warn =
			resolved === "/" ||
			(home !== "" && (await resolvePath(seam, home)) === resolved);
	} catch {
		return {
			text: `policy allow refused: ${showPath(directory)} could not be examined, so the policy file ${shownFile} was not changed.`,
			exit: 1,
		};
	}

	try {
		await seam.fs.mkdirp(dirOf(file), DIRECTORY_MODE);
		await seam.fs.writeTextAtomic(
			file,
			`${JSON.stringify(edited, null, 2)}\n`,
			FILE_MODE,
		);
	} catch {
		return {
			text: `policy allow failed: the policy file ${shownFile} could not be written; it was not changed.`,
			exit: 3,
		};
	}

	const shown = showPath(resolved);
	const lines = [
		`rule added: ${shown} allow`,
		`effective mode for ${shown}: ${effective}`,
	];
	if (warn) lines.unshift("warning: this rule covers every directory under it");
	return { text: lines.join("\n"), exit: 0 };
}

/** `policy show`: the policy file, its rules in file order and the decision for this directory. */
export async function showPolicy(
	seam: Seam,
	ws: Place,
): Promise<CommandResult> {
	const file = policyPath(seam);
	if (file === undefined) return { text: NO_HOME, exit: 3 };
	const loaded = await load(seam, file);
	const decision = await decideWith(seam, loaded, ws);
	const rules = loaded.stored.rules.map((entry) =>
		"directory" in entry
			? `directory ${showPath(entry.directory)}: ${entry.mode}`
			: `remote ${showPath(entry.remote)}: ${entry.mode}`,
	);
	const lines = [
		loaded.problem === undefined
			? `policy file: ${showPath(file)}`
			: `policy file: ${showPath(file)} (problem: ${loaded.problem}; the default applies)`,
		`default mode: ${loaded.stored.defaultMode}; unattended post-read sends: ${loaded.stored.unattendedPostRead ? "yes" : "no"}`,
		"rules:",
		...(rules.length === 0 ? ["(no rules)"] : rules),
		`this directory ${showPath(decision.directory)}: ${decision.resolution.mode}; veto: ${decision.resolution.vetoed ? "yes" : "no"}`,
		"",
	];
	return { text: lines.join("\n"), exit: 0 };
}
