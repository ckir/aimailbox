// `aimailbox setup`: the state directory, the default policy, the launcher and a rule file
// for each harness, one outcome line per item and the `next:` lines that need the human.
// It composes the engine in install-files.ts; it reaches the world only through the Seam.

import { DEFAULT_POLICY } from "../core/policy.ts";
import { type Harness, harnessDir, selectHarnesses } from "./harnesses.ts";
import { type Managed, writeManaged } from "./install-files.ts";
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

/** The state directory: created when missing, otherwise left as the human has it. */
async function stateDirectory(
	seam: Seam,
	dir: string,
	dryRun: boolean,
): Promise<string> {
	const kind = await seam.fs.kind(dir);
	if (kind === "missing") {
		if (dryRun) return "would create";
		await seam.fs.mkdirp(dir, 0o700);
		return "created";
	}
	if (kind === "directory") return "unchanged";
	if (kind === "symlink" && (await seam.fs.exists(dir))) return "unchanged";
	return NOT_OURS;
}

/** The default policy, written only where no entry of any kind exists. */
async function policyFile(
	seam: Seam,
	file: string,
	dryRun: boolean,
): Promise<string> {
	if (await seam.fs.entryExists(file)) return "unchanged";
	if (dryRun) return "would create";
	await seam.fs.mkdirp(dirname(file), 0o700);
	await seam.fs.writeTextAtomic(
		file,
		`${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`,
		0o600,
	);
	return "created";
}

async function launcherFile(
	seam: Seam,
	file: string,
	dryRun: boolean,
): Promise<string> {
	const runtime = seam.runtime();
	if (!bunVersionOk(runtime.bunVersion)) return BUN_TOO_OLD;
	const content = launcherText(runtime);
	if (content === undefined) return UNSAFE_PATH;
	const managed: Managed = {
		path: file,
		mode: 0o755,
		content,
		ours: isOwnLauncher,
		below: [],
	};
	return writeManaged(seam, managed, dryRun);
}

async function ruleFile(
	seam: Seam,
	harness: Harness,
	named: boolean,
	dryRun: boolean,
): Promise<string> {
	// a harness the human named gets its directory; a found one has it already
	if (named && !dryRun && (await seam.fs.kind(harness.dir)) === "missing") {
		await seam.fs.mkdirp(harness.dir, 0o755);
	}
	return writeManaged(seam, harness.file, dryRun);
}

type Item = { label: string; path: string; outcome: string };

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
	items.push({
		label: "state directory",
		path: data,
		outcome: await stateDirectory(seam, data, dryRun),
	});
	items.push({
		label: "policy",
		path: policy,
		outcome: await policyFile(seam, policy, dryRun),
	});
	const launcherPath = `${bin}/aimailbox`;
	const launcher = await launcherFile(seam, launcherPath, dryRun);
	items.push({ label: "launcher", path: launcherPath, outcome: launcher });
	for (const harness of harnesses) {
		items.push({
			label: harness.label,
			path: harness.file.path,
			outcome: LAUNCHER_USABLE.has(launcher)
				? await ruleFile(seam, harness, choice !== undefined, dryRun)
				: LAUNCHER_REFUSED,
		});
	}
	for (const item of items) {
		out.push(`${item.label} ${showPath(item.path)}: ${item.outcome}`);
	}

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
				`next: move or remove ${showPath(item.path)}, then run setup again`,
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
