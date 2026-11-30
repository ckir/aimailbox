// `aimailbox uninstall`: the rule files and the launcher setup wrote, and on request the
// policy and the local store. One outcome line per item. It removes regular files only, never
// a directory, never through a link, and never touches the state directory. It composes the
// engine in install-files.ts and reaches the world only through the Seam.

import {
	type HarnessName,
	harnessDir,
	ruleFile,
	selectHarnesses,
} from "./harnesses.ts";
import {
	isOwn,
	type Managed,
	removeManaged,
	stoppedLine,
} from "./install-files.ts";
import { isOwnLauncher } from "./launcher.ts";
import { binDir, NO_HOME, policyPath, showPath, storePath } from "./paths.ts";
import { countPolicyRules } from "./policy-file.ts";
import { type CommandResult, NotARegularFile, type Seam } from "./seam.ts";
import { countStore } from "./store.ts";

export type UninstallOptions = {
	harness?: "claude" | "agy" | "all" | "none";
	policy: boolean;
	store: boolean;
	dryRun: boolean;
};

export const NO_TERMINAL_UNINSTALL =
	"uninstall needs a human at an interactive terminal; nothing was changed.";

const NOT_A_FILE = "refused (not a regular file)";
const UNREADABLE = "its content could not be read";
const KEPT = "kept";

type Item = { label: string; path: string; outcome: string };

const plural = (count: number, one: string): string =>
	`${count} ${one}${count === 1 ? "" : "s"}`;

/** What a file held, said as `2 rules`; undefined when its content cannot be read. Read before the file goes. */
type Describe = (seam: Seam, file: string) => Promise<string | undefined>;

async function describePolicy(
	seam: Seam,
	file: string,
): Promise<string | undefined> {
	try {
		const count = await countPolicyRules(seam, file);
		return count === undefined ? undefined : plural(count, "rule");
	} catch {
		return undefined;
	}
}

/** The store is counted read-only, before it goes: nothing is created, written or pruned. */
async function describeStore(
	_seam: Seam,
	file: string,
): Promise<string | undefined> {
	const counted = countStore(file);
	if (!counted.ok) return undefined;
	const counts = counted.value;
	return `${plural(counts.pending + counts.localOnly, "note")} and ${plural(counts.drafts, "draft")}`;
}

/**
 * `removed`, `would remove`, `absent` or the refusal, for a regular file at `file` and
 * nothing else: a link, a directory or any other kind is refused untouched. With `describe`
 * the outcome says what the file held, counted before it is removed.
 */
async function removeFile(
	seam: Seam,
	file: string,
	dryRun: boolean,
	describe?: Describe,
): Promise<string> {
	const kind = await seam.fs.kind(file);
	if (kind === "missing") return "absent";
	if (kind !== "file") return NOT_A_FILE;
	let detail: string | undefined;
	if (describe !== undefined) {
		const held = await describe(seam, file);
		detail =
			held === undefined ? UNREADABLE : `${dryRun ? "holds" : "held"} ${held}`;
	}
	const suffix = detail === undefined ? "" : ` (${detail})`;
	if (dryRun) return `would remove${suffix}`;
	try {
		await seam.fs.remove(file);
	} catch (error) {
		// capstone OQ1: only a non-file swapped in since the check is a refusal; anything else stops
		if (error instanceof NotARegularFile) return NOT_A_FILE;
		throw error;
	}
	return `removed${suffix}`;
}

const NAMES: readonly HarnessName[] = ["claude", "agy"];

export async function runUninstall(
	seam: Seam,
	options: UninstallOptions,
): Promise<CommandResult> {
	const { dryRun } = options;
	const choice = options.harness;
	if (!dryRun && !seam.isInteractive()) {
		return { text: NO_TERMINAL_UNINSTALL, exit: 1 };
	}

	const policy = policyPath(seam);
	const store = storePath(seam);
	const bin = binDir(seam);
	if (policy === undefined || store === undefined || bin === undefined) {
		return { text: NO_HOME, exit: 3 };
	}
	// a harness the human named needs its directory; with none named, one without a directory is not selected
	const named: HarnessName[] =
		choice === undefined || choice === "none"
			? []
			: choice === "all"
				? [...NAMES]
				: [choice];
	if (named.some((name) => harnessDir(seam, name) === undefined)) {
		return { text: NO_HOME, exit: 3 };
	}

	const harnesses = await selectHarnesses(seam, choice);
	const launcherPath = `${bin}/aimailbox`;
	const launcher: Managed = {
		path: launcherPath,
		mode: 0o755,
		content: "",
		ours: isOwnLauncher,
		below: [],
	};

	// which own rule files exist now, in both harnesses' places, selected or not; with
	// `--harness none` nothing about them is read (capstone R2-4): the launcher is kept anyway
	const ownBefore = new Map<HarnessName, boolean>();
	for (const name of choice === "none" ? [] : NAMES) {
		const file = ruleFile(seam, name);
		ownBefore.set(name, file !== undefined && (await isOwn(seam, file)));
	}
	// `--harness none` touches no launcher (design 4, 4.3): it is not even read (capstone PP-1)
	const launcherOurs = choice !== "none" && (await isOwn(seam, launcher));

	const items: Item[] = [];
	const line = (item: Item): string =>
		`${item.label} ${showPath(item.path)}: ${item.outcome}`;
	/**
	 * Runs one item. A throw of the seam stops the run there (design 5): the lines of the
	 * items done so far are kept and one fixed line follows; the error's text is never shown.
	 */
	const add = async (
		label: string,
		path: string,
		work: () => Promise<string>,
	): Promise<boolean> => {
		try {
			items.push({ label, path, outcome: await work() });
			return true;
		} catch {
			return false;
		}
	};
	const stopped = (label: string): CommandResult => ({
		text: [...items.map(line), stoppedLine(label)].join("\n"),
		exit: 3,
	});

	const gone = new Set<HarnessName>();
	for (const harness of harnesses) {
		const done = await add(harness.label, harness.file.path, async () => {
			const outcome = await removeManaged(seam, harness.file, dryRun);
			if (outcome === "removed" || outcome === "would remove") {
				gone.add(harness.name);
			}
			return outcome;
		});
		if (!done) return stopped(harness.label);
	}

	const remaining = NAMES.filter(
		(name) => ownBefore.get(name) === true && !gone.has(name),
	);
	const launcherDone = await add("launcher", launcherPath, async () => {
		if (choice === "none") {
			return (await seam.fs.kind(launcherPath)) === "missing"
				? "absent"
				: "kept (--harness none)";
		}
		if (launcherOurs && remaining.length > 0) {
			return `kept (an own rule file remains: ${remaining.join(", ")})`;
		}
		return removeManaged(seam, launcher, dryRun);
	});
	if (!launcherDone) return stopped("launcher");

	const policyDone = await add("policy", policy, async () =>
		options.policy ? removeFile(seam, policy, dryRun, describePolicy) : KEPT,
	);
	if (!policyDone) return stopped("policy");

	const journal = `${store}-journal`;
	const storeDone = await add("store", store, async () =>
		options.store ? removeFile(seam, store, dryRun, describeStore) : KEPT,
	);
	if (!storeDone) return stopped("store");
	const journalDone = await add("store journal", journal, async () =>
		options.store ? removeFile(seam, journal, dryRun) : KEPT,
	);
	if (!journalDone) return stopped("store journal");

	const out = items.map(line);
	const refused = items.some((item) => item.outcome.startsWith("refused"));
	return { text: out.join("\n"), exit: refused ? 1 : 0 };
}
