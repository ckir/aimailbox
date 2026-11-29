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
import { isOwn, type Managed, removeManaged } from "./install-files.ts";
import { isOwnLauncher } from "./launcher.ts";
import { binDir, NO_HOME, policyPath, showPath, storePath } from "./paths.ts";
import { countPolicyRules } from "./policy-file.ts";
import type { CommandResult, Seam } from "./seam.ts";
import { openStore } from "./store.ts";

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

/** The store is opened here, before it goes: only a file that exists is ever opened. */
async function describeStore(
	seam: Seam,
	file: string,
): Promise<string | undefined> {
	try {
		const opened = await openStore(file, seam);
		if (!opened.ok) return undefined;
		const counts = opened.value.counts();
		return `${plural(counts.pending + counts.localOnly, "note")} and ${plural(counts.drafts, "draft")}`;
	} catch {
		return undefined;
	}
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
	} catch {
		return NOT_A_FILE;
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
	// a harness the human named needs its directory; with none named, a home is needed to say which were looked for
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

	// which own rule files exist now, in both harnesses' places, selected or not
	const ownBefore = new Map<HarnessName, boolean>();
	for (const name of NAMES) {
		const file = ruleFile(seam, name);
		ownBefore.set(name, file !== undefined && (await isOwn(seam, file)));
	}
	const launcherOurs = await isOwn(seam, launcher);

	const items: Item[] = [];
	const gone = new Set<HarnessName>();
	for (const harness of harnesses) {
		const outcome = await removeManaged(seam, harness.file, dryRun);
		if (outcome === "removed" || outcome === "would remove") {
			gone.add(harness.name);
		}
		items.push({ label: harness.label, path: harness.file.path, outcome });
	}

	const remaining = NAMES.filter(
		(name) => ownBefore.get(name) === true && !gone.has(name),
	);
	let launcherOutcome: string;
	if (launcherOurs && choice === "none") {
		launcherOutcome = "kept (--harness none)";
	} else if (launcherOurs && remaining.length > 0) {
		launcherOutcome = `kept (an own rule file remains: ${remaining.join(", ")})`;
	} else {
		launcherOutcome = await removeManaged(seam, launcher, dryRun);
	}
	items.push({
		label: "launcher",
		path: launcherPath,
		outcome: launcherOutcome,
	});

	items.push({
		label: "policy",
		path: policy,
		outcome: options.policy
			? await removeFile(seam, policy, dryRun, describePolicy)
			: KEPT,
	});

	const journal = `${store}-journal`;
	items.push({
		label: "store",
		path: store,
		outcome: options.store
			? await removeFile(seam, store, dryRun, describeStore)
			: KEPT,
	});
	items.push({
		label: "store journal",
		path: journal,
		outcome: options.store ? await removeFile(seam, journal, dryRun) : KEPT,
	});

	const out = items.map(
		(item) => `${item.label} ${showPath(item.path)}: ${item.outcome}`,
	);
	const refused = items.some((item) => item.outcome.startsWith("refused"));
	return { text: out.join("\n"), exit: refused ? 1 : 0 };
}
