// `aimailbox setup`: the state directory, the default policy, the launcher and a rule file
// for each harness, one outcome line per item and the `next:` lines that need the human.
// It composes the engine in install-files.ts; it reaches the world only through the Seam.

import { DEFAULT_POLICY } from "../core/policy.ts";
import { type Harness, harnessDir, selectHarnesses } from "./harnesses.ts";
import {
	blockingAncestor,
	isDirectoryFollowing,
	type Managed,
	stoppedLine,
	writeManagedAt,
} from "./install-files.ts";
import { bunVersionOk, isOwnLauncher, launcherText } from "./launcher.ts";
import {
	binDir,
	dataDir,
	NO_HOME,
	policyPath,
	showPath,
	stripSlashes,
} from "./paths.ts";
import type { CommandResult, Seam } from "./seam.ts";

export type SetupOptions = {
	harness?: "claude" | "agy" | "all";
	dryRun: boolean;
};

export const NO_TERMINAL_SETUP =
	"setup needs a human at an interactive terminal; nothing was changed.";

const NOT_OURS = "refused (not a file setup owns)";
const BUN_TOO_OLD = "refused (bun too old)";
const UNSAFE_PATH = "refused (unsafe path)";
const LAUNCHER_REFUSED = "refused (the launcher was refused)";

/** The launcher outcomes after which a rule file may be written. */
const LAUNCHER_USABLE: ReadonlySet<string> = new Set([
	"created",
	"updated",
	"unchanged",
	"would create",
	"would update",
]);

function dirname(path: string): string {
	const cut = path.lastIndexOf("/");
	return cut <= 0 ? "/" : path.slice(0, cut);
}

/** An outcome, and the path a refusal's `next:` line names. */
type Outcome = { outcome: string; at: string };

/** The state directory: created when missing, otherwise left as the human has it. */
async function stateDirectory(
	seam: Seam,
	dir: string,
	dryRun: boolean,
): Promise<Outcome> {
	const kind = await seam.fs.kind(dir);
	if (kind === "missing") {
		// capstone R2-1: an ancestor that is not a directory refuses it in a dry run too
		const block = await blockingAncestor(seam, dir);
		if (block !== undefined) return { outcome: NOT_OURS, at: block };
		if (dryRun) return { outcome: "would create", at: dir };
		await seam.fs.mkdirp(dir, 0o700);
		return { outcome: "created", at: dir };
	}
	// a link to a directory is the human's choice; a link to a file, a FIFO or nothing is not one
	if (await isDirectoryFollowing(seam, dir)) {
		return { outcome: "unchanged", at: dir };
	}
	return { outcome: NOT_OURS, at: dir };
}

/** The default policy, written only where no entry of any kind exists, in a directory that is one. */
async function policyFile(
	seam: Seam,
	file: string,
	dryRun: boolean,
): Promise<Outcome> {
	// capstone R2-1: a policy directory (or an ancestor) that is not a directory refuses the
	// policy in a dry run and a real run alike; the real run's mkdirp would throw there. It comes
	// first (R3-1): with a symlink loop as the directory, entryExists would throw ELOOP.
	const block = await blockingAncestor(seam, dirname(file));
	if (block !== undefined) return { outcome: NOT_OURS, at: block };
	if (await seam.fs.entryExists(file))
		return { outcome: "unchanged", at: file };
	if (dryRun) return { outcome: "would create", at: file };
	await seam.fs.mkdirp(dirname(file), 0o700);
	await seam.fs.writeTextAtomic(
		file,
		`${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`,
		0o600,
	);
	return { outcome: "created", at: file };
}

async function launcherFile(
	seam: Seam,
	file: string,
	dryRun: boolean,
): Promise<Outcome> {
	const runtime = seam.runtime();
	if (!bunVersionOk(runtime.bunVersion))
		return { outcome: BUN_TOO_OLD, at: file };
	// capstone AB-2: a bin directory that exists but is not a directory refuses the launcher, so a
	// dry run and a real run agree (mkdirp would throw only in the real run)
	const binBlock = await blockingAncestor(seam, dirname(file));
	if (binBlock !== undefined) return { outcome: NOT_OURS, at: binBlock };
	const content = launcherText(runtime);
	if (content === undefined) return { outcome: UNSAFE_PATH, at: file };
	const managed: Managed = {
		path: file,
		mode: 0o755,
		content,
		ours: isOwnLauncher,
		below: [],
	};
	return writeManagedAt(seam, managed, dryRun);
}

async function ruleFile(
	seam: Seam,
	harness: Harness,
	named: boolean,
	dryRun: boolean,
): Promise<Outcome> {
	// a harness the human named gets its directory; a found one has it already
	// capstone SC-1 and R2-1: a named harness directory (or an ancestor of a missing one) that is
	// not a directory is refused, never a throw
	const block = await blockingAncestor(seam, harness.dir);
	if (block !== undefined) return { outcome: NOT_OURS, at: block };
	if (named && !dryRun && (await seam.fs.kind(harness.dir)) === "missing") {
		await seam.fs.mkdirp(harness.dir, 0o755);
	}
	return writeManagedAt(seam, harness.file, dryRun);
}

/** `at`: the path a refusal's `next:` line names. */
type Item = { label: string; path: string; outcome: string; at: string };

const itemLine = (item: Item): string =>
	`${item.label} ${showPath(item.path)}: ${item.outcome}`;

export async function runSetup(
	seam: Seam,
	options: SetupOptions,
): Promise<CommandResult> {
	const { dryRun } = options;
	const choice = options.harness;
	if (!dryRun && !seam.isInteractive()) {
		return { text: NO_TERMINAL_SETUP, exit: 1 };
	}

	const data = dataDir(seam);
	const policy = policyPath(seam);
	const bin = binDir(seam);
	if (data === undefined || policy === undefined || bin === undefined) {
		return { text: NO_HOME, exit: 3 };
	}
	// a harness the human named needs its directory; with none named, a home is needed to say which were looked for
	const named: ("claude" | "agy")[] =
		choice === undefined ? [] : choice === "all" ? ["claude", "agy"] : [choice];
	if (named.some((name) => harnessDir(seam, name) === undefined)) {
		return { text: NO_HOME, exit: 3 };
	}

	const harnesses = await selectHarnesses(seam, choice);
	const out: string[] = [];
	if (choice === undefined && harnesses.length === 0) {
		const claude = harnessDir(seam, "claude");
		const agy = harnessDir(seam, "agy");
		if (claude === undefined || agy === undefined) {
			return { text: NO_HOME, exit: 3 };
		}
		out.push(
			`no harness found: neither ${showPath(claude)} nor ${showPath(agy)} exists; the launcher and the policy are still installed. Use --harness to name one.`,
		);
	}

	const items: Item[] = [];
	/**
	 * Runs one item. A throw of the seam stops the run there (design 5): the lines of the
	 * items done so far are kept and one fixed line follows; the error's text is never shown.
	 */
	const add = async (
		label: string,
		path: string,
		work: () => Promise<Outcome>,
	): Promise<boolean> => {
		try {
			items.push({ label, path, ...(await work()) });
			return true;
		} catch {
			return false;
		}
	};
	const stopped = (label: string): CommandResult => ({
		text: [...out, ...items.map(itemLine), stoppedLine(label)].join("\n"),
		exit: 3,
	});
	if (
		!(await add("state directory", data, () =>
			stateDirectory(seam, data, dryRun),
		))
	) {
		return stopped("state directory");
	}
	if (!(await add("policy", policy, () => policyFile(seam, policy, dryRun)))) {
		return stopped("policy");
	}
	const launcherPath = `${bin}/aimailbox`;
	if (
		!(await add("launcher", launcherPath, () =>
			launcherFile(seam, launcherPath, dryRun),
		))
	) {
		return stopped("launcher");
	}
	const launcher = items.at(-1)?.outcome ?? "";
	for (const harness of harnesses) {
		const done = await add(harness.label, harness.file.path, () =>
			LAUNCHER_USABLE.has(launcher)
				? ruleFile(seam, harness, choice !== undefined, dryRun)
				: Promise.resolve({ outcome: LAUNCHER_REFUSED, at: harness.file.path }),
		);
		if (!done) return stopped(harness.label);
	}
	out.push(...items.map(itemLine));

	if (launcher === BUN_TOO_OLD) {
		out.push(
			"next: install Bun 1.4.4 or newer (the version in MIN_BUN_VERSION), then run setup again",
		);
	}
	if (launcher === UNSAFE_PATH) {
		out.push(
			"next: move the checkout to a path of printable ASCII characters, then run setup again",
		);
	}
	for (const item of items) {
		if (item.outcome === NOT_OURS) {
			out.push(
				`next: move or remove ${showPath(item.at)}, then run setup again`,
			);
		}
	}
	const onPath = (seam.env.PATH ?? "")
		.split(":")
		.some((entry) => stripSlashes(entry) === bin);
	if (!onPath) {
		out.push(`next: add ${showPath(bin)} to PATH so agents can run aimailbox`);
	}
	if (launcher === "created" || launcher === "updated") {
		out.push("next: run aimailbox status in a new shell to check the launcher");
	}

	const refused = items.some((item) => item.outcome.startsWith("refused"));
	return { text: out.join("\n"), exit: refused ? 1 : 0 };
}
