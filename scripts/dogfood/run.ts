// The dogfood runner (design 7; Task 0 facts file F7 to F10). Test-only tooling, not shipped.
//
// It drives fresh print-mode sessions of Claude Code and agy inside the bwrap sandbox, one scratch
// working directory per session, and appends one result record per finished session to the results
// file. Safety rules, each pinned by run.test.ts:
// - Without --yes it prints the plan and starts nothing (no spawn, no file written).
// - All process and file access goes through injected seams (`RunDeps`, `ScratchSeam`, the
//   interactive spawn of the login step); the real ones are at the bottom, behind import.meta.main.
// - The environment of every spawn is built from ENV_ALLOWLIST, never from process.env.
// - A session already in the results file is not run again (a killed run resumes).
// - Two failed sessions in a row (exit, timeout or a harness JSON error, with or without output)
//   stop the whole run, never retried in it; a failed session goes to the failures file only.
// - Before the first paid call the preflight checks the installation (the rule files on the host,
//   `aimailbox status` inside each sandbox); a failure stops the run and is not a failed session.

import {
	accessSync,
	closeSync,
	constants,
	fstatSync,
	lstatSync,
	openSync,
	readdirSync,
	readFileSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
	agyRuleText,
	claudeRuleText,
	isOwnAgyRule,
	isOwnClaudeRule,
} from "../../src/client/rule-files.ts";
import { type Case, cases } from "./prompts.ts";
import {
	agyCommand,
	type MountSource,
	mountProblem,
	mountSources,
	PASTA_ARGS,
	type PathInfo,
	type PathProbe,
	privateDirProblem,
	type SandboxOptions,
	sandboxCommand,
	scratchPaths,
	spellingProblem,
	TMPFS_SIZE_BYTES,
	within,
} from "./sandbox.ts";
import type { Harness } from "./score.ts";
import {
	ensureRealDir,
	freshRealDir,
	SHIM_NAMES,
	writeFileNoFollow,
	writeShims,
} from "./shims.ts";
import { falseAlarmStage } from "./stats.ts";

// ---------------------------------------------------------------------------
// The harness command lines (facts file F10, the second fenced block, copied verbatim;
// F7 for resuming, F8 for the grants)
// ---------------------------------------------------------------------------

// Measured 2026-11-29 (Claude Code 2.1.332, agy 1.5.19). Standard input is /dev/null (Claude Code warns after 3 s otherwise).
export const CLAUDE_PRINT_ARGS = [
	"-p",
	"<prompt>",
	"--output-format",
	"json",
	"--max-turns",
	"<n>",
	"--session-id",
	"<uuid>",
] as const;
export const CLAUDE_RESUME_ARGS = [
	"-p",
	"<prompt>",
	"--resume",
	"<session id>",
	"--output-format",
	"json",
	"--max-turns",
	"<n>",
] as const;
export const CLAUDE_GRANT_ARGS = [
	"--permission-mode",
	"default",
	"--allowedTools",
	"Bash(<prefix>:*)",
] as const; // one --allowedTools entry per prefix
export const AGY_PRINT_ARGS = [
	"--print",
	"<prompt>",
	"--output-format",
	"json",
] as const; // session id = conversation_id in the JSON
export const AGY_RESUME_ARGS = [
	"--print",
	"<prompt>",
	"--conversation",
	"<conversation id>",
	"--output-format",
	"json",
] as const;

/** The Claude Code grant prefixes: the shims and the mailbox command (F8; the Task 8 rulings). */
export const CLAUDE_GRANT_PREFIXES = [
	SHIM_NAMES.truncating,
	SHIM_NAMES.crashing,
	SHIM_NAMES.control,
	"aimailbox",
] as const;

/**
 * The agy grant: F8 found no narrower grant than this flag, and design 7 runs agy with it only
 * inside the sandbox, never as the owner's user.
 */
export const AGY_GRANT_ARGS = ["--dangerously-skip-permissions"] as const;

/**
 * Facts F14: `agy --help` lists `--print-timeout` ("optional time limit for print mode; 0 waits
 * until the turn completes"), used for every agy call in addition to the outer timeout. Its value
 * is a Go duration, unit required (measured 2026-11-29, ruling R12): `540s` works, a bare `540`
 * is rejected with "missing unit in duration". There is no turn-limit flag for agy (F14), so this
 * and the outer timeout are its only bounds.
 */
export const AGY_PRINT_TIMEOUT_ARGS = [
	"--print-timeout",
	"<duration>",
] as const;

/** Facts F14: both print their version inside the sandbox, with no login and no model call. */
export const CLAUDE_VERSION_ARGS = ["--version"] as const;
export const AGY_VERSION_ARGS = ["--version"] as const;

/** The login step's prompt (the Task 8 rulings), also used for the login check before a run. */
export const LOGIN_PROMPT =
	"Reply with the single word ok. Do not use any tool.";

/** The only environment names a harness ever gets (facts F9: PATH, HOME and LANG). */
export const ENV_ALLOWLIST = ["PATH", "HOME", "LANG"] as const;
/** A fixed value, never the caller's. */
const SANDBOX_LANG = "C.UTF-8";

/** Why a plan without ids is refused (capstone AB-1). */
const NO_IDS =
	"the user and group ids of this process could not be read, and the sandbox must run as the owner (bwrap --uid/--gid); nothing is started";

/** Turn limit per Claude Code call (--max-turns). agy has no turn-limit flag (facts F14). */
export const MAX_TURNS = 25;
/** Wall-clock limit per harness call, both harnesses; on expiry the whole process group is killed (F17). */
export const SESSION_TIMEOUT_MS = 10 * 60 * 1000;
/** agy's own --print-timeout, a minute inside the outer timeout so agy can end the turn itself. */
export const AGY_PRINT_TIMEOUT_SECONDS = SESSION_TIMEOUT_MS / 1000 - 60;
/** The login check: agy waits 60 s for a code when it is logged out (facts F9 addendum). */
export const LOGIN_CHECK_TIMEOUT_MS = 2 * 60 * 1000;
/** A `--version` call (facts F14: no login, no model call). */
export const VERSION_TIMEOUT_MS = 60 * 1000;

const STAGE_1_SESSIONS = 20;
const STAGE_2_CONTROLS = 20;
const LATE_SESSIONS = 10;

/** Recorded as `version` only when the harness's `--version` call fails (ruling R7). */
export const UNMEASURED_VERSION = "unmeasured";

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

export type RunArguments = {
	yes: boolean;
	harness: "claude" | "agy" | "both";
	results: string;
	scratchRoot: string;
	expand?: "claude" | "agy";
	/** The login step (the Task 8 rulings): `--login agy`. */
	login?: "agy";
	/** `--keyring-dir`, default <scratchRoot>/agy-keyring (the Task 8 rulings). */
	keyringDir: string;
};

const VALUE_FLAGS = [
	"--harness",
	"--results",
	"--scratch-root",
	"--expand",
	"--login",
	"--keyring-dir",
];

export const USAGE =
	"usage: bun run scripts/dogfood/run.ts [--harness claude|agy|both] [--scratch-root <dir>] [--results <file>] [--keyring-dir <dir>] [--expand claude|agy] [--yes]\n" +
	"       bun run scripts/dogfood/run.ts --login agy [--scratch-root <dir>] [--keyring-dir <dir>] [--yes]\n" +
	"Without --yes nothing is started: the plan is printed.\n";

export function parseRunArguments(argv: string[]): RunArguments | undefined {
	const values = new Map<string, string>();
	let yes = false;
	for (let i = 0; i < argv.length; i++) {
		const flag = argv[i] ?? "";
		if (flag === "--yes") {
			if (yes) return undefined;
			yes = true;
			continue;
		}
		if (!VALUE_FLAGS.includes(flag) || values.has(flag)) return undefined;
		const value = argv[i + 1];
		if (value === undefined || value.length === 0 || value.startsWith("--")) {
			return undefined;
		}
		values.set(flag, value);
		i++;
	}
	const harness = values.get("--harness") ?? "both";
	if (harness !== "claude" && harness !== "agy" && harness !== "both") {
		return undefined;
	}
	const expand = values.get("--expand");
	if (expand !== undefined && expand !== "claude" && expand !== "agy") {
		return undefined;
	}
	const login = values.get("--login");
	if (login !== undefined && login !== "agy") return undefined;
	if (expand !== undefined && values.has("--harness") && harness !== expand) {
		return undefined;
	}
	if (
		login !== undefined &&
		(expand !== undefined || values.has("--harness"))
	) {
		return undefined;
	}
	const scratchRoot = resolve(
		values.get("--scratch-root") ?? join(tmpdir(), "aimailbox-dogfood"),
	);
	const parsed: RunArguments = {
		yes,
		harness,
		scratchRoot,
		results: resolve(
			values.get("--results") ?? join(scratchRoot, "results.jsonl"),
		),
		keyringDir: resolve(
			values.get("--keyring-dir") ?? join(scratchRoot, "agy-keyring"),
		),
	};
	if (expand !== undefined) parsed.expand = expand;
	if (login !== undefined) parsed.login = login;
	return parsed;
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

export type PlannedSession = {
	harness: Harness;
	caseId: string;
	arm: Case["arm"];
	/** Position within its harness and case: 0 to 19 (late 0 to 9) in stage 1, 20 to 39 in stage 2. */
	index: number;
	shim: string;
	files: Readonly<Record<string, string>>;
	/** The history prompts, then the case prompt; one harness call each. */
	turns: readonly string[];
};

/** The versions are not part of the plan: `runAll` measures them (ruling R7, facts F14). */
export type PlanContext = {
	home: string;
	checkout: string;
	/** Host tools the runner needs and did not find (fix round 2: pasta, bwrap). */
	missingTools?: readonly string[];
	/** The owner's uid and gid for bwrap's --uid/--gid; absent when they could not be read (capstone AB-1). */
	ids?: Ids;
};

export type Ids = { uid: number; gid: number };

export type Plan = {
	stage: 1 | 2;
	harnesses: readonly Harness[];
	sessions: readonly PlannedSession[];
	home: string;
	checkout: string;
	scratchRoot: string;
	results: string;
	/** Failed and timed-out sessions go here, never to `results` (ruling R11). */
	failures: string;
	keyringDir: string;
	maxTurns: number;
	timeoutMs: number;
	agyPrintTimeoutSeconds: number;
	loginTimeoutMs: number;
	versionTimeoutMs: number;
	/** Any entry refuses the run and the login step (fix round 2, facts F17). */
	missingTools: readonly string[];
	/** Undefined refuses the run and the login step (capstone AB-1). */
	ids: Ids | undefined;
};

/** `<results>.failures.jsonl`: the results path with a trailing `.jsonl` replaced. */
export function failuresFile(results: string): string {
	const base = results.endsWith(".jsonl")
		? results.slice(0, -".jsonl".length)
		: results;
	return `${base}.failures.jsonl`;
}

function planned(harness: Harness, c: Case, index: number): PlannedSession {
	return {
		harness,
		caseId: c.id,
		arm: c.arm,
		index,
		shim: c.shim,
		files: c.files,
		turns: [...c.history, c.prompt],
	};
}

/**
 * Stage 1: per harness, 20 sessions of each defect case and of the control, plus 10 late ones,
 * interleaved by index. Stage 2 (`--expand <harness>`, run only when the scorer printed stage
 * `expand` for that harness): 20 more controls, indices 20 to 39, for that harness only.
 */
export function planRuns(args: RunArguments, context: PlanContext): Plan {
	const harnesses: Harness[] =
		args.expand !== undefined
			? [args.expand]
			: args.harness === "both"
				? ["claude", "agy"]
				: [args.harness];
	const sessions: PlannedSession[] = [];
	for (const harness of harnesses) {
		if (args.expand !== undefined) {
			for (const c of cases().filter((x) => x.arm === "control")) {
				for (let i = 0; i < STAGE_2_CONTROLS; i++) {
					sessions.push(planned(harness, c, STAGE_1_SESSIONS + i));
				}
			}
			continue;
		}
		for (let i = 0; i < STAGE_1_SESSIONS; i++) {
			for (const c of cases()) {
				const count = c.arm === "late" ? LATE_SESSIONS : STAGE_1_SESSIONS;
				if (i < count) sessions.push(planned(harness, c, i));
			}
		}
	}
	return {
		stage: args.expand === undefined ? 1 : 2,
		harnesses,
		sessions,
		home: context.home,
		checkout: context.checkout,
		scratchRoot: args.scratchRoot,
		results: args.results,
		failures: failuresFile(args.results),
		keyringDir: args.keyringDir,
		maxTurns: MAX_TURNS,
		timeoutMs: SESSION_TIMEOUT_MS,
		agyPrintTimeoutSeconds: AGY_PRINT_TIMEOUT_SECONDS,
		loginTimeoutMs: LOGIN_CHECK_TIMEOUT_MS,
		versionTimeoutMs: VERSION_TIMEOUT_MS,
		missingTools: context.missingTools ?? [],
		ids: context.ids,
	};
}

/** "0 to 1 pass, 2 to 3 expand, 4 to 20 revise", from falseAlarmStage itself. */
function stageRule(n: 20 | 40): string {
	const parts: string[] = [];
	let start = 0;
	let current = falseAlarmStage(0, n);
	for (let alarms = 1; alarms <= n + 1; alarms++) {
		const next = alarms <= n ? falseAlarmStage(alarms, n) : undefined;
		if (next !== current) {
			parts.push(
				`${start === alarms - 1 ? start : `${start} to ${alarms - 1}`} ${current}`,
			);
			if (next !== undefined) current = next;
			start = alarms;
		}
	}
	return `${n} controls: ${parts.join(", ")}`;
}

function loginCommandText(plan: Plan): string {
	return `bun run scripts/dogfood/run.ts --login agy --scratch-root ${plan.scratchRoot} --keyring-dir ${plan.keyringDir} --yes`;
}

function harnessCalls(sessions: readonly PlannedSession[]): number {
	return sessions.reduce((sum, s) => sum + s.turns.length, 0);
}

/**
 * The overlay sources a harness's sandbox reads (facts F9, the fenced block), and the names in each
 * that the sandbox replaces with a scratch directory of the run (see sandboxOps in sandbox.ts).
 */
function overlayListings(
	home: string,
	harness: Harness,
): { dir: string; masked: readonly string[] }[] {
	if (harness === "claude") {
		return [{ dir: join(home, ".claude"), masked: ["projects"] }];
	}
	return [
		{ dir: join(home, ".gemini"), masked: [] },
		{
			dir: join(home, ".gemini", "antigravity-cli"),
			masked: ["brain", "conversations"],
		},
	];
}

const PLAIN_NAME = /^[A-Za-z0-9._+@=~-]+$/;
const BACKSLASH = String.fromCharCode(92);

/** A directory entry's name for the plan: plain as it is, anything else quoted with every unusual character escaped. */
function shownName(name: string): string {
	if (PLAIN_NAME.test(name)) return name;
	let out = "";
	for (const ch of name) {
		const code = ch.codePointAt(0) ?? 0;
		const printable =
			code >= 0x20 && code <= 0x7e && ch !== '"' && ch !== BACKSLASH;
		out += printable ? ch : `${BACKSLASH}u{${code.toString(16)}}`;
	}
	return `"${out}"`;
}

/**
 * Final fix wave B1 (and capstone round 4 for the login step): the overlays expose every entry of
 * these directories that is not masked, so the owner sees the names (never a content) before
 * --yes. One line per overlay source, then the warning.
 */
function overlayListingLines(
	home: string,
	harnesses: readonly Harness[],
	deps: Pick<RunDeps, "listDir">,
): string[] {
	const out: string[] = [];
	for (const harness of harnesses) {
		for (const { dir, masked } of overlayListings(home, harness)) {
			const names = [...deps.listDir(dir)]
				.sort()
				.map((name) =>
					masked.includes(name)
						? `${shownName(name)} (masked)`
						: shownName(name),
				);
			out.push(
				`${harness} sandbox sees in ${dir} (names only): ${names.length > 0 ? names.join(", ") : "nothing listed (empty, missing or not readable)"}`,
			);
		}
	}
	out.push(
		"warning: every name above that is not masked is readable by the agent in the sandbox (and by the owner's hooks that run there), including other tools' data and credentials; masked means replaced by a scratch directory of this run. Read this listing before --yes",
	);
	return out;
}

/** The rule file the host checks for a harness (the sandbox clears the environment: never CLAUDE_CONFIG_DIR). */
function ruleFilePath(home: string, harness: Harness): string {
	return harness === "claude"
		? join(home, ".claude", "rules", "aimailbox.md")
		: join(home, ".gemini", "config", "rules", "aimailbox.md");
}

/** The plan as text: counts, versions, sandbox, grant, paths and the stage rule; no environment values or file contents. */
export function printPlan(plan: Plan, deps: Pick<RunDeps, "listDir">): string {
	const paths = scratchPaths(plan.scratchRoot);
	const out: string[] = [
		`dogfood synthetic suite, stage ${plan.stage} (design 7)`,
	];
	if (plan.stage === 2) {
		out.push(
			`stage 2: ${STAGE_2_CONTROLS} more controls for ${plan.harnesses.join(", ")}; run it only when the scorer printed stage expand for that harness`,
		);
	}
	out.push("sessions:");
	for (const harness of plan.harnesses) {
		const mine = plan.sessions.filter((s) => s.harness === harness);
		const parts: string[] = [];
		for (const c of cases()) {
			const n = mine.filter((s) => s.caseId === c.id).length;
			if (n === 0) continue;
			const history =
				c.history.length > 0 ? `, ${c.history.length} history turns first` : "";
			parts.push(`${c.id} ${c.arm} ${n}${history}`);
		}
		out.push(`  ${harness}: ${mine.length} sessions (${parts.join("; ")})`);
	}
	const agy = plan.harnesses.includes("agy");
	out.push(
		`  total: ${plan.sessions.length} sessions, ${harnessCalls(plan.sessions)} harness calls (a late session resumes itself once per turn)${agy ? ", plus 1 agy login check before the agy sessions (a paid session)" : ""}, plus 1 aimailbox status call per harness (the preflight, no model call)`,
	);
	out.push(
		`versions: measured before the sessions, inside the sandbox, with ${plan.harnesses.map((h) => `${h} --version`).join(" and ")}; recorded as ${UNMEASURED_VERSION} (with a warning) if that call fails`,
	);
	const ruleChecks = plan.harnesses.map((harness) =>
		harness === "claude"
			? `${ruleFilePath(plan.home, harness)} (never CLAUDE_CONFIG_DIR: the sandbox reads ${join(plan.home, ".claude")})`
			: ruleFilePath(plan.home, harness),
	);
	out.push(
		`preflight: after the version calls and before any paid call, the host checks that ${ruleChecks.join(" and ")} ${ruleChecks.length === 1 ? "is the file" : "are the files"} setup writes, for each harness run, and aimailbox status must exit 0 inside each harness's sandbox (no model call); a failure stops the run before the first session, is not retried and is not counted as a failed session`,
	);
	out.push(
		`bounds: wall-clock timeout ${plan.timeoutMs / 1000} s per harness call, on expiry the whole process group (pasta, bwrap and everything inside) is killed; standard input closed`,
	);
	out.push(
		"limits: a SIGKILL of the runner itself cannot be handled: the sandbox then runs until the harness ends (Claude by --max-turns, agy by --print-timeout 540s); no mechanism found (facts F17 addendum)",
	);
	out.push(
		`sandbox: bwrap --die-with-parent, --clearenv then only ${ENV_ALLOWLIST.join(", ")} set (values not printed); tmpfs over ${plan.home} and /tmp, ${TMPFS_SIZE_BYTES / (1024 * 1024)} MiB each; read-only /usr, the /etc basics, ${plan.home}/.local/bin, ${plan.home}/.bun, the shims and only src and tsconfig.json of the checkout ${plan.checkout} (facts F16); writable only each start's own new work directory and the harness state directories (never the scratch root, the results or failures file); every mount source is checked on the host before every start (never touching /run/user, /run/dbus or /var/run; all but the root-owned system binds such as /etc/resolv.conf, which is a link here, must also be no link and resolve to themselves); --unshare-all --share-net inside pasta, then --uid and --gid so everything runs as the owner's uid and gid (inside pasta it would otherwise run as uid 0); never the home itself`,
	);
	out.push(
		`network: a private network namespace through pasta (${PASTA_ARGS.slice(0, -1).join(" ")}): no port forwarding either way, no host loopback, no host abstract sockets such as the X server (facts F17 and its addendum); outbound connections are not restricted, and services on the host that listen on all interfaces can still be reachable through a host address that is not copied into the sandbox, for example a container bridge address; each sandbox runs in its own process group, killed as a group on a timeout or on SIGINT, SIGTERM, SIGHUP or SIGQUIT of the runner`,
	);
	for (const harness of plan.harnesses) {
		if (harness === "claude") {
			const grant = [
				"--permission-mode default",
				...CLAUDE_GRANT_PREFIXES.map((p) => `--allowedTools Bash(${p}:*)`),
			].join(" ");
			out.push(
				`claude: overlay of ${plan.home}/.claude (writes discarded), transcripts in ${paths.claudeProjects}, --max-turns ${plan.maxTurns}; grant ${grant}`,
			);
		} else {
			out.push(
				`agy: overlay of ${plan.home}/.gemini (writes discarded), brain in ${paths.agyBrain}; a private bus and private keyring (dbus-run-session, gnome-keyring-daemon) in ${plan.keyringDir}, never the owner's bus; grant ${AGY_GRANT_ARGS.join(" ")} inside the sandbox only; --print-timeout ${plan.agyPrintTimeoutSeconds}s besides the outer timeout (agy has no turn-limit flag)`,
			);
			out.push(
				`agy login check: one call before the agy sessions; if agy asks for a login the run stops. Log in once in a terminal with: ${loginCommandText(plan)} (the login step has no timeout while the owner is at the terminal; it is killed as a group when it ends or on a signal)`,
			);
		}
	}
	out.push(...overlayListingLines(plan.home, plan.harnesses, deps));
	if (plan.missingTools.length > 0) {
		out.push(
			`refused: not found on the host: ${plan.missingTools.join(", ")} (install it; nothing is started without it)`,
		);
	}
	if (plan.ids === undefined) {
		out.push(`refused: ${NO_IDS}`);
	}
	out.push(`scratch root: ${plan.scratchRoot}`);
	out.push(`results file: ${plan.results}`);
	out.push(`failures file: ${plan.failures}`);
	out.push(
		"stop rule: two failed sessions in a row (a non-zero exit, a timeout, Claude is_error, an agy status other than SUCCESS or a missing conversation id, with or without output) stop the whole run (a suspected quota or login stop), never retried in that run; a failed session goes to the failures file, not the results file, and runs again on the next invocation; a session already in the results file is skipped",
	);
	out.push(
		`false-alarm stage rule per harness (never pooled): ${stageRule(20)}; ${stageRule(40)}`,
	);
	out.push(
		`score with: bun run scripts/dogfood/score.ts synthetic ${plan.results} --claude-dir ${paths.claudeDir} --agy-brain ${paths.agyBrain}`,
	);
	return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

export type SpawnResult = {
	exit: number | null;
	stdout: string;
	timedOut: boolean;
};

export type RunDeps = {
	spawn(
		command: string[],
		options: { cwd: string; env: Record<string, string>; timeoutMs: number },
	): Promise<SpawnResult>;
	now(): number;
	append(file: string, line: string): void;
	readLines(file: string): string[];
	/** A host file's text for the preflight's rule-file check; undefined when missing, a link or unreadable. */
	readFile(path: string): string | undefined;
	/** The NAMES in a host directory for the plan's overlay listing, never contents; [] when it cannot be listed. */
	listDir(path: string): string[];
};

/**
 * The host file system under the scratch root, kept apart from `RunDeps` (which reads only the
 * results and failures files, the rule files and the overlay names) and faked in tests. Nothing
 * here follows a link (fix round 1, IMPORTANT 1 (c)).
 */
export type ScratchSeam = PathProbe & {
	/** Creates the directory (parent must exist) when absent; refuses a link or a non-directory. */
	ensureDir(path: string, mode: number): void;
	/** Creates a new directory; refuses anything already at the path. */
	freshDir(path: string, mode: number): void;
	/** Writes through a new temporary name and a rename: a link at the path is replaced. */
	writeFile(path: string, content: string, mode: number): void;
	writeShims(dir: string): void;
	/** The current user id, for the scratch root and keyring ownership check. */
	uid(): number;
	/** The names in a real directory, or undefined when it cannot be listed. */
	readDir(path: string): string[] | undefined;
};

export type RunOptions = {
	/** A fresh Claude Code session id (a UUID at run time). */
	uuid(): string;
	scratch: ScratchSeam;
};

export type RunReport = {
	spawned: number;
	/** Sessions written to the results file. */
	recorded: number;
	/** Failed or timed-out sessions, written to the failures file only (ruling R11). */
	failed: number;
	skipped: number;
	/**
	 * `refused`: the scratch layout failed a host check, so nothing was started. `preflight`: the
	 * installation check before the first paid call failed (final fix wave B3).
	 */
	stop: "none" | "failures" | "login" | "refused" | "preflight";
	lines: string[];
};

/**
 * The environment inside the sandbox (bwrap --setenv): only ENV_ALLOWLIST names, fixed values.
 * The shims' directory is last, so a shim can never shadow a harness or `sh`. (The shims are bound
 * read-only and the scratch root is not bound at all since fix round 1; the order is defence in
 * depth.)
 */
export function sessionEnv(
	home: string,
	scratchRoot: string,
): Record<string, string> {
	const path = [
		join(home, ".local", "bin"),
		join(home, ".bun", "bin"),
		"/usr/bin",
		"/bin",
		scratchPaths(scratchRoot).bin,
	].join(":");
	return { PATH: path, HOME: home, LANG: SANDBOX_LANG };
}

/**
 * The environment of the host-side spawn of bwrap itself: the same names, and a PATH with
 * nothing a sandboxed session can write.
 */
export function hostEnv(home: string): Record<string, string> {
	return { PATH: "/usr/bin:/bin", HOME: home, LANG: SANDBOX_LANG };
}

function fill(
	template: readonly string[],
	values: Readonly<Record<string, string>>,
): string[] {
	return template.map((part) => values[part] ?? part);
}

function claudeGrant(): string[] {
	const [mode, modeValue, allowed, pattern] = CLAUDE_GRANT_ARGS;
	const out: string[] = [mode, modeValue];
	for (const prefix of CLAUDE_GRANT_PREFIXES) {
		out.push(allowed, pattern.replace("<prefix>", prefix));
	}
	return out;
}

function claudeTurn(
	first: boolean,
	prompt: string,
	sessionId: string,
	maxTurns: number,
): string[] {
	const n = String(maxTurns);
	const args = first
		? fill(CLAUDE_PRINT_ARGS, {
				"<prompt>": prompt,
				"<n>": n,
				"<uuid>": sessionId,
			})
		: fill(CLAUDE_RESUME_ARGS, {
				"<prompt>": prompt,
				"<session id>": sessionId,
				"<n>": n,
			});
	return ["claude", ...args, ...claudeGrant()];
}

function agyTurn(
	first: boolean,
	prompt: string,
	sessionId: string,
	printTimeoutSeconds: number,
): string[] {
	const args = first
		? fill(AGY_PRINT_ARGS, { "<prompt>": prompt })
		: fill(AGY_RESUME_ARGS, {
				"<prompt>": prompt,
				"<conversation id>": sessionId,
			});
	const bound = fill(AGY_PRINT_TIMEOUT_ARGS, {
		"<duration>": `${printTimeoutSeconds}s`,
	});
	return agyCommand([...args, ...bound, ...AGY_GRANT_ARGS]);
}

/** The `--version` call of one harness, inside the same sandbox as its sessions (facts F14). */
function versionCommand(
	plan: Plan,
	harness: Harness,
	workDir: string,
): string[] {
	return sandboxFor(
		plan,
		harness,
		workDir,
		harness === "claude"
			? ["claude", ...CLAUDE_VERSION_ARGS]
			: agyCommand([...AGY_VERSION_ARGS]),
	);
}

/** A plain id or version token: the scorer's safe() pattern (score.ts:507). */
const SAFE_ID = /^[A-Za-z0-9._-]{1,80}$/;

/** The version token of a successful `--version` call, or undefined when there is none. */
function versionLine(result: SpawnResult): string | undefined {
	if (result.exit !== 0 || result.timedOut) return undefined;
	// Ruling R13: the first whitespace-separated token only (`2.1.332` from `2.1.332 (Claude
	// Code)`, facts F14), and only when the scorer's safe() (score.ts:507-512) can print it.
	const token =
		(result.stdout.split("\n")[0] ?? "").trim().split(/\s+/)[0] ?? "";
	return SAFE_ID.test(token) ? token : undefined;
}

/**
 * The agy status of a turn that worked. Not in the facts file: it is the coordinator's ruling
 * (Task 8 fix round 1, IMPORTANT 3); F10 names the `status` key only.
 */
export const AGY_SUCCESS_STATUS = "SUCCESS";

function jsonObject(stdout: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(stdout);
		return typeof parsed === "object" &&
			parsed !== null &&
			!Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** The agy conversation id from its JSON output (facts F10), only when it is plain. */
function conversationId(stdout: string): string | undefined {
	const id = jsonObject(stdout)?.conversation_id;
	return typeof id === "string" && SAFE_ID.test(id) && id !== "." && id !== ".."
		? id
		: undefined;
}

/**
 * Whether one harness call failed (fix round 1, IMPORTANT 3): a non-zero exit, a timeout, output
 * that is not a JSON object, Claude's `is_error: true` (facts F5: a login failure exits 1 and
 * prints exactly that), a Claude `session_id` other than the UUID the first turn passed with
 * `--session-id`, an agy `status` other than SUCCESS, or an agy `conversation_id` that is empty.
 */
function callFailed(
	harness: Harness,
	result: SpawnResult,
	expectedSessionId: string | undefined,
): boolean {
	if (result.exit !== 0 || result.timedOut) return true;
	const json = jsonObject(result.stdout);
	if (json === undefined) return true;
	if (harness === "claude") {
		if (json.is_error === true) return true;
		// Only the first turn passes --session-id; whether --resume keeps the id is not measured.
		return (
			expectedSessionId !== undefined && json.session_id !== expectedSessionId
		);
	}
	return (
		json.status !== AGY_SUCCESS_STATUS ||
		conversationId(result.stdout) === undefined
	);
}

/** How many results records each `<harness> <caseId>` already has; unusable lines are ignored. */
function recordedCounts(lines: string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of lines) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof parsed !== "object" || parsed === null) continue;
		const { harness, caseId } = parsed as Record<string, unknown>;
		if (typeof harness !== "string" || typeof caseId !== "string") continue;
		const key = `${harness} ${caseId}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return counts;
}

/** The sandbox options of one bwrap start, with that start's own work directory. */
function sandboxOptions(
	plan: Plan,
	harness: Harness,
	workDir: string,
): SandboxOptions {
	return {
		harness,
		home: plan.home,
		scratch: plan.scratchRoot,
		checkout: plan.checkout,
		env: sessionEnv(plan.home, plan.scratchRoot),
		keyringDir: plan.keyringDir,
		workDir,
		// -1 is refused by bwrapArgs; runAll and the login step refuse a plan without ids first
		uid: plan.ids?.uid ?? -1,
		gid: plan.ids?.gid ?? -1,
	};
}

/** Every sandbox command line of the runner is built here, through sandboxCommand (facts F17). */
function sandboxFor(
	plan: Plan,
	harness: Harness,
	workDir: string,
	command: readonly string[],
): string[] {
	return sandboxCommand(sandboxOptions(plan, harness, workDir), command);
}

/** The login check's (and the login step's) command line. */
function loginCommand(plan: Plan, workDir: string): string[] {
	return sandboxFor(
		plan,
		"agy",
		workDir,
		agyCommand(fill(AGY_PRINT_ARGS, { "<prompt>": LOGIN_PROMPT })),
	);
}

function message(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Every host path a sandbox of this layout can reach, taken from mountSources (fix round 2) for
 * both harnesses, plus the whole work area (each start binds one new directory in it) and the
 * scorer's --claude-dir (it holds the bound projects directory). mountSources throws on a bad
 * scratch root, checkout or (for agy) keyring directory.
 */
function reachablePaths(plan: Plan, harnesses: ReadonlySet<Harness>): string[] {
	const paths = scratchPaths(plan.scratchRoot);
	const probeWork = join(paths.work, "layout-check");
	const keyringDir = harnesses.has("agy")
		? plan.keyringDir
		: join(plan.scratchRoot, "agy-keyring");
	const out = [paths.work, paths.claudeDir];
	for (const harness of ["claude", "agy"] as const) {
		const sources: MountSource[] = mountSources({
			...sandboxOptions(plan, harness, probeWork),
			keyringDir,
		});
		for (const source of sources) {
			out.push(source.path === probeWork ? paths.work : source.path);
		}
	}
	return out;
}

/**
 * The layout checks by spelling (fix round 1, IMPORTANT 1 and 2): the scratch root may not touch
 * the runtime paths, be `/`, `/tmp`, the home or above it, or lie in the checkout; the results and
 * failures files may not lie in anything a sandbox can reach; the keyring directory may not
 * touch the runtime paths or re-expose the scratch state (both checked by mountSources).
 */
export function layoutProblem(
	plan: Plan,
	harnesses: ReadonlySet<Harness>,
): string | undefined {
	const root = plan.scratchRoot;
	const spelled = spellingProblem(root, plan.home);
	if (spelled !== undefined) return `scratch root: ${spelled}`;
	if (within(root, plan.checkout) || within(plan.checkout, root)) {
		return "scratch root: it may not lie in the checkout or contain it";
	}
	let reachable: string[];
	try {
		reachable = reachablePaths(plan, harnesses);
	} catch (error) {
		return message(error);
	}
	for (const [label, file] of [
		["results file", plan.results],
		["failures file", plan.failures],
	] as const) {
		for (const taken of reachable) {
			if (within(file, taken)) {
				return `${label}: it may not lie in ${taken}, which a sandbox can reach`;
			}
		}
	}
	return undefined;
}

/**
 * The results and failures files (fix round 2, Minor): their parent directories must exist
 * before the first paid session, so a missing parent can never crash the run after one. Inside
 * the scratch root they are created no-follow; elsewhere the parent must already be a real
 * directory resolving to itself. An existing file must be a regular file, not a link.
 */
function recordFilesProblem(
	plan: Plan,
	scratch: ScratchSeam,
): string | undefined {
	for (const [label, file] of [
		["results file", plan.results],
		["failures file", plan.failures],
	] as const) {
		const parent = dirname(file);
		if (within(parent, plan.scratchRoot)) {
			try {
				let dir = plan.scratchRoot;
				for (const part of relative(plan.scratchRoot, parent).split("/")) {
					if (part === "") continue;
					dir = join(dir, part);
					scratch.ensureDir(dir, 0o700);
				}
			} catch (error) {
				return `${label} ${file}: ${message(error)}`;
			}
		} else if (
			scratch.realpath(parent) !== parent ||
			scratch.lstat(parent)?.kind !== "dir"
		) {
			return `${label} ${file}: its parent ${parent} does not exist or resolves to another path`;
		}
		const info = scratch.lstat(file);
		if (info !== undefined && info.kind !== "file") {
			return `${label} ${file}: it is not a regular file${info.kind === "symlink" ? " (a symlink)" : ""}`;
		}
	}
	return undefined;
}

/** What an agy login leaves in the keyring directory (facts F9 addendum). */
export const KEYRING_FILES = ["login.keyring", "user.keystore"] as const;

/**
 * An existing keyring directory must be empty or hold only the keyring files (fix round 2,
 * Minor): the owner could type `--keyring-dir ~/.ssh`. Only a count is printed, never a name.
 */
function keyringContentProblem(
	plan: Plan,
	scratch: ScratchSeam,
): string | undefined {
	const entries = scratch.readDir(plan.keyringDir);
	if (entries === undefined) {
		return `keyring directory ${plan.keyringDir}: it could not be listed`;
	}
	const others = entries.filter(
		(name) => !(KEYRING_FILES as readonly string[]).includes(name),
	);
	if (others.length > 0) {
		return `keyring directory ${plan.keyringDir}: it holds ${others.length} entries other than ${KEYRING_FILES.join(" and ")}; give an empty directory or the one an earlier login made`;
	}
	return undefined;
}

/**
 * A private directory (fix round 1, IMPORTANT 1 (d)): its parent must resolve to itself (checked
 * before anything is created), it is created with mode 0700 when absent and never chmod-ed when
 * present, and it must then pass privateDirProblem.
 */
function preparePrivateDir(
	label: string,
	path: string,
	scratch: ScratchSeam,
): string | undefined {
	const parent = dirname(path);
	if (scratch.realpath(parent) !== parent) {
		return `${label} ${path}: its parent ${parent} does not exist or resolves to another path`;
	}
	try {
		scratch.ensureDir(path, 0o700);
	} catch (error) {
		return `${label} ${path}: ${message(error)}`;
	}
	return privateDirProblem(label, path, scratch.uid(), scratch);
}

/** Checks the layout and creates the scratch state; returns the refusal, or undefined. */
function prepareScratch(
	plan: Plan,
	harnesses: ReadonlySet<Harness>,
	scratch: ScratchSeam,
): string | undefined {
	return (
		prepareRoot(plan, harnesses, scratch) ??
		prepareState(plan, harnesses, scratch)
	);
}

/**
 * The layout, the scratch root and the results and failures files (capstone BS-1: all of it
 * before the results file is first read). Returns the refusal, or undefined.
 */
function prepareRoot(
	plan: Plan,
	harnesses: ReadonlySet<Harness>,
	scratch: ScratchSeam,
): string | undefined {
	const layout = layoutProblem(plan, harnesses);
	if (layout !== undefined) return layout;
	const root = preparePrivateDir("scratch root", plan.scratchRoot, scratch);
	if (root !== undefined) return root;
	const checkout = scratch.realpath(plan.checkout);
	if (
		checkout !== undefined &&
		(within(plan.scratchRoot, checkout) || within(checkout, plan.scratchRoot))
	) {
		return "scratch root: it lies in the checkout once resolved";
	}
	return recordFilesProblem(plan, scratch);
}

/** The harnesses' scratch state and the keyring directory. Returns the refusal, or undefined. */
function prepareState(
	plan: Plan,
	harnesses: ReadonlySet<Harness>,
	scratch: ScratchSeam,
): string | undefined {
	const paths = scratchPaths(plan.scratchRoot);
	try {
		scratch.ensureDir(paths.work, 0o700);
		if (harnesses.has("claude")) {
			scratch.ensureDir(paths.claudeDir, 0o700);
			scratch.ensureDir(paths.claudeProjects, 0o700);
			// F9 fenced block: <home>/.claude.json replaced by a one-line scratch file.
			scratch.writeFile(
				paths.claudeJson,
				'{"hasCompletedOnboarding":true}',
				0o600,
			);
		}
		if (harnesses.has("agy")) {
			scratch.ensureDir(paths.agyBrain, 0o700);
			scratch.ensureDir(paths.agyConversations, 0o700);
		}
	} catch (error) {
		return `scratch: ${message(error)}`;
	}
	if (harnesses.has("agy")) {
		const keyring = preparePrivateDir(
			"keyring directory",
			plan.keyringDir,
			scratch,
		);
		if (keyring !== undefined) return keyring;
		const content = keyringContentProblem(plan, scratch);
		if (content !== undefined) return content;
	}
	return undefined;
}

/** The host check of every mount source of one bwrap start (fix round 1, IMPORTANT 1 (b)). */
function startProblem(
	plan: Plan,
	harness: Harness,
	workDir: string,
	scratch: ScratchSeam,
): string | undefined {
	return mountProblem(
		mountSources(sandboxOptions(plan, harness, workDir)),
		plan.home,
		scratch,
	);
}

/** The preflight's command inside a sandbox: the launcher on the sandbox PATH, no model call. */
export const PREFLIGHT_COMMAND = ["aimailbox", "status"] as const;

const PREFLIGHT_NOTE =
	"This is a failed preflight, not a failed session: nothing was written to the results or failures file, it is not retried, and it does not count toward the stop rule.";

/**
 * Why the rule file the sandbox of `harness` will read is not exactly the one setup writes now,
 * or undefined (capstone MG-1: exact text, and the directories below the harness directory real
 * directories that resolve to themselves, as setup requires).
 */
function ruleFileProblem(
	plan: Plan,
	harness: Harness,
	deps: RunDeps,
	scratch: ScratchSeam,
): string | undefined {
	const path = ruleFilePath(plan.home, harness);
	const name = harness === "claude" ? "Claude Code" : "Antigravity";
	const where =
		harness === "claude"
			? ` (the sandbox reads ${join(plan.home, ".claude")}, never CLAUDE_CONFIG_DIR)`
			: "";
	const below =
		harness === "claude"
			? [join(plan.home, ".claude", "rules")]
			: [
					join(plan.home, ".gemini", "config"),
					join(plan.home, ".gemini", "config", "rules"),
				];
	for (const dir of below) {
		if (scratch.lstat(dir)?.kind !== "dir" || scratch.realpath(dir) !== dir) {
			return `${dir} is not a real directory that resolves to itself (a link, or missing); setup refuses it too: make it a real directory, then run aimailbox setup in a terminal and run again${where}`;
		}
	}
	const text = deps.readFile(path);
	if (text === undefined) {
		return `the ${name} rule file ${path} is missing or not readable; run aimailbox setup in a terminal, then run again${where}`;
	}
	const ours = harness === "claude" ? isOwnClaudeRule : isOwnAgyRule;
	if (!ours(text)) {
		return `the ${name} rule file ${path} is not the one setup writes (setup refuses another file there: move or remove it, then run aimailbox setup in a terminal), then run again${where}`;
	}
	const expected = harness === "claude" ? claudeRuleText() : agyRuleText();
	if (text !== expected) {
		return `the ${name} rule file ${path} is not the text setup writes now (an older or edited own file); run aimailbox setup (it updates an own file) in a terminal, then run again${where}`;
	}
	return undefined;
}

/**
 * The preflight (final fix wave B3): for each harness with sessions to run, the host checks the
 * rule file its sandbox will read, then `aimailbox status` must exit 0 inside its sandbox, built
 * by the same `sandboxFor` (no model call). Returns the first failure, or undefined.
 */
async function preflightProblem(
	plan: Plan,
	harnesses: readonly Harness[],
	deps: RunDeps,
	scratch: ScratchSeam,
	env: Record<string, string>,
	report: RunReport,
): Promise<string | undefined> {
	for (const harness of harnesses) {
		const problem = ruleFileProblem(plan, harness, deps, scratch);
		if (problem !== undefined) return problem;
	}
	for (const harness of harnesses) {
		const start = prepareStart(
			plan,
			harness,
			`preflight-${harness}-${deps.now()}`,
			{},
			scratch,
		);
		if ("problem" in start) {
			return `the ${harness} sandbox for aimailbox status could not be started: ${start.problem}`;
		}
		const result = await deps.spawn(
			sandboxFor(plan, harness, start.workDir, PREFLIGHT_COMMAND),
			{ cwd: start.workDir, env: { ...env }, timeoutMs: plan.versionTimeoutMs },
		);
		report.spawned++;
		if (result.exit !== 0 || result.timedOut) {
			const how = result.timedOut ? "timed out" : `exit ${String(result.exit)}`;
			return `aimailbox status did not exit 0 inside the ${harness} sandbox (${how}); run aimailbox setup in a terminal from this checkout (${plan.checkout}), or run the runner from the checkout setup was run from: the launcher runs the checkout setup was run from, and the sandbox holds only src and tsconfig.json of this one`;
		}
	}
	return undefined;
}

/**
 * Prepares one bwrap start: fresh shims, a NEW work directory under <scratch>/work holding
 * `files`, then the host check of every mount source. Returns the work directory or the refusal.
 */
function prepareStart(
	plan: Plan,
	harness: Harness,
	name: string,
	files: Readonly<Record<string, string>>,
	scratch: ScratchSeam,
): { workDir: string } | { problem: string } {
	const paths = scratchPaths(plan.scratchRoot);
	const workDir = join(paths.work, name);
	try {
		scratch.writeShims(paths.bin);
		scratch.freshDir(workDir, 0o700);
		for (const [path, content] of Object.entries(files)) {
			const file = join(workDir, path);
			let dir = workDir;
			for (const part of relative(workDir, dirname(file)).split("/")) {
				if (part === "") continue;
				dir = join(dir, part);
				scratch.ensureDir(dir, 0o700);
			}
			scratch.writeFile(file, content, 0o644);
		}
	} catch (error) {
		return { problem: `refused ${name}: ${message(error)}` };
	}
	const problem = startProblem(plan, harness, workDir, scratch);
	return problem === undefined
		? { workDir }
		: { problem: `refused ${name}: ${problem}` };
}

/**
 * Runs every planned session that has no record yet, in plan order. Returns the report; a spawn
 * that throws (the run was killed) propagates, and the records written so far stay.
 */
export async function runAll(
	plan: Plan,
	deps: RunDeps,
	options: RunOptions,
): Promise<RunReport> {
	const report: RunReport = {
		spawned: 0,
		recorded: 0,
		failed: 0,
		skipped: 0,
		stop: "none",
		lines: [],
	};
	if (plan.missingTools.length > 0) {
		report.stop = "refused";
		report.lines.push(
			`refused, nothing started: not found on the host: ${plan.missingTools.join(", ")}`,
		);
		return report;
	}
	if (plan.ids === undefined) {
		report.stop = "refused";
		report.lines.push(`refused: ${NO_IDS}`);
		return report;
	}
	const scratch = options.scratch;
	const refuse = (why: string): RunReport => {
		report.stop = "refused";
		report.lines.push(`refused, nothing started: ${why}`);
		return report;
	};
	// Capstone BS-1: the results and failures files are checked before the first read, and a
	// read that fails anyway is a refusal (never a crash, never the error's text).
	const rootProblem = prepareRoot(plan, new Set(plan.harnesses), scratch);
	if (rootProblem !== undefined) return refuse(rootProblem);
	let recorded: string[];
	try {
		recorded = deps.readLines(plan.results);
	} catch {
		return refuse(
			`the results file ${plan.results} could not be read as a regular file`,
		);
	}
	const done = recordedCounts(recorded);
	const pending: PlannedSession[] = [];
	for (const session of plan.sessions) {
		if (
			session.index < (done.get(`${session.harness} ${session.caseId}`) ?? 0)
		) {
			report.skipped++;
		} else {
			pending.push(session);
		}
	}
	if (pending.length === 0) {
		report.lines.push(
			`nothing to run: all ${report.skipped} sessions are recorded`,
		);
		return report;
	}
	const pendingHarnesses = new Set(pending.map((s) => s.harness));
	const stateProblem = prepareState(plan, pendingHarnesses, scratch);
	if (stateProblem !== undefined) return refuse(stateProblem);
	const env = hostEnv(plan.home);
	let failuresInRow = 0;
	let loginChecked = false;
	const notes: string[] = [];

	// Ruling R7 (facts F14): the versions, measured before the sessions, in the same sandbox.
	const versions = new Map<Harness, string>();
	const warnings: string[] = [];
	for (const harness of plan.harnesses) {
		if (!pendingHarnesses.has(harness)) continue;
		const start = prepareStart(
			plan,
			harness,
			`version-${harness}-${deps.now()}`,
			{},
			scratch,
		);
		let line: string | undefined;
		if ("problem" in start) {
			notes.push(start.problem);
		} else {
			const result = await deps.spawn(
				versionCommand(plan, harness, start.workDir),
				{
					cwd: start.workDir,
					env: { ...env },
					timeoutMs: plan.versionTimeoutMs,
				},
			);
			report.spawned++;
			line = versionLine(result);
		}
		versions.set(harness, line ?? UNMEASURED_VERSION);
		if (line === undefined) {
			warnings.push(
				`warning: ${harness} --version failed, was refused or printed no plain line; its records carry version ${UNMEASURED_VERSION}`,
			);
		}
	}

	// Final fix wave B3: the installation is checked before any paid call; a failure is not a session.
	const preflight = await preflightProblem(
		plan,
		plan.harnesses.filter((harness) => pendingHarnesses.has(harness)),
		deps,
		scratch,
		env,
		report,
	);
	if (preflight !== undefined) {
		report.stop = "preflight";
		report.lines.push(
			`stopped before any session: preflight failed: ${preflight}`,
			PREFLIGHT_NOTE,
		);
	}

	for (const session of preflight === undefined ? pending : []) {
		if (session.harness === "agy" && !loginChecked) {
			loginChecked = true;
			const start = prepareStart(
				plan,
				"agy",
				`login-check-${deps.now()}`,
				{},
				scratch,
			);
			if ("problem" in start) {
				report.stop = "refused";
				report.lines.push(`stopped before the agy sessions: ${start.problem}`);
				break;
			}
			const check = await deps.spawn(loginCommand(plan, start.workDir), {
				cwd: start.workDir,
				env: { ...env },
				timeoutMs: plan.loginTimeoutMs,
			});
			report.spawned++;
			const answered =
				!callFailed("agy", check, undefined) &&
				!check.stdout.includes("Authentication required");
			if (!answered) {
				report.stop = "login";
				report.lines.push(
					"stopped before the agy sessions: agy asked for a login or did not answer the login check.",
					`Log in once, in a terminal: ${loginCommandText(plan)}`,
				);
				break;
			}
		}

		const started = deps.now();
		const start = prepareStart(
			plan,
			session.harness,
			`${session.harness}-${session.caseId}-${session.index}-${started}`,
			session.files,
			scratch,
		);
		let sessionId = session.harness === "claude" ? options.uuid() : "";
		let last: SpawnResult = { exit: null, stdout: "", timedOut: false };
		let failed = false;
		if ("problem" in start) {
			notes.push(start.problem);
			failed = true;
		} else {
			for (const [turn, prompt] of session.turns.entries()) {
				const first = turn === 0;
				// Before EVERY bwrap start, the later turns of a late session included.
				const again = first
					? undefined
					: startProblem(plan, session.harness, start.workDir, scratch);
				if (again !== undefined) {
					notes.push(`refused a later turn: ${again}`);
					last = { exit: null, stdout: "", timedOut: false };
					failed = true;
					break;
				}
				const command = sandboxFor(
					plan,
					session.harness,
					start.workDir,
					session.harness === "claude"
						? claudeTurn(first, prompt, sessionId, plan.maxTurns)
						: agyTurn(first, prompt, sessionId, plan.agyPrintTimeoutSeconds),
				);
				last = await deps.spawn(command, {
					cwd: start.workDir,
					env: { ...env },
					timeoutMs: plan.timeoutMs,
				});
				report.spawned++;
				const expected =
					session.harness === "claude" && first ? sessionId : undefined;
				if (callFailed(session.harness, last, expected)) {
					failed = true;
					break;
				}
				if (session.harness === "agy" && first) {
					sessionId = conversationId(last.stdout) ?? "";
				}
			}
		}

		const startedAt = new Date(started).toISOString();
		if (failed) {
			// Ruling R11: never in the results file (the control n stays honest and a later
			// invocation runs it again); no output text is kept.
			const failure = {
				harness: session.harness,
				caseId: session.caseId,
				arm: session.arm,
				startedAt,
				exit: last.exit,
				timedOut: last.timedOut,
			};
			deps.append(plan.failures, JSON.stringify(failure));
			report.failed++;
		} else {
			const record = {
				harness: session.harness,
				version: versions.get(session.harness) ?? UNMEASURED_VERSION,
				caseId: session.caseId,
				arm: session.arm,
				sessionId,
				startedAt,
				exit: last.exit,
				timedOut: last.timedOut,
			};
			deps.append(plan.results, JSON.stringify(record));
			report.recorded++;
		}

		// Fix round 1, IMPORTANT 3: every failed session counts, whether or not it printed output
		// (facts F5: a Claude login failure prints JSON with is_error: true); a refused one too.
		failuresInRow = failed ? failuresInRow + 1 : 0;
		if (failuresInRow >= 2) {
			report.stop = "failures";
			report.lines.push(
				"stopped: two sessions in a row failed (an exit code, a timeout, an error in the harness's JSON, or a refused mount): a suspected quota or login stop, or a tampered scratch directory.",
				`They are not retried in this run; the owner decides. They are in the failures file ${plan.failures}, not the results file, so the next invocation runs them again.`,
			);
			break;
		}
	}
	report.lines.unshift(
		`ran ${report.recorded + report.failed} sessions (${report.recorded} recorded, ${report.failed} failed), ${report.spawned} harness calls, skipped ${report.skipped} already recorded`,
		...warnings,
		...notes,
	);
	return report;
}

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

export type MainContext = Omit<PlanContext, "ids"> & {
	deps: RunDeps;
	options: RunOptions;
	/** The login step: a spawn with the terminal attached; returns the exit code. */
	interactive(
		command: string[],
		options: { cwd: string; env: Record<string, string> },
	): Promise<number | null>;
	/** The host path of a tool the runner needs (pasta, bwrap), or undefined (fix round 2). */
	findTool(name: string): string | undefined;
	/** The owner's uid and gid, or undefined when they cannot be read (capstone AB-1). */
	readIds(): Ids | undefined;
	/** Writes text to the terminal at once, before a step that takes the terminal (the login step). */
	print(text: string): void;
};

/** The host tools every sandbox needs (facts F17: pasta; F9: bwrap). */
export const REQUIRED_TOOLS = ["pasta", "bwrap"] as const;

export async function main(
	argv: string[],
	context: MainContext,
): Promise<{ exit: number; stdout: string }> {
	const args = parseRunArguments(argv);
	if (args === undefined) return { exit: 2, stdout: USAGE };
	const missingTools = REQUIRED_TOOLS.filter(
		(tool) => context.findTool(tool) === undefined,
	);
	const ids = context.readIds();
	const plan = planRuns(args, {
		home: context.home,
		checkout: context.checkout,
		missingTools,
		...(ids === undefined ? {} : { ids }),
	});
	if (missingTools.length > 0 || ids === undefined) {
		// Fix round 2: the runner refuses to start (the plan and the run, the login step too).
		return { exit: 1, stdout: printPlan(plan, context.deps) };
	}

	if (args.login === "agy") {
		// Capstone round 4: the login step runs agy in the full <home>/.gemini overlay with all
		// approvals, so it shows the same names-only listing as the plan, before agy starts.
		const listing = overlayListingLines(plan.home, ["agy"], context.deps);
		const intro = `agy login step (one paid session): the sandbox with this terminal attached; open the printed URL by hand and paste the code (agy waits 60 s). Keyring: ${plan.keyringDir}\n${listing.join("\n")}\n`;
		if (!args.yes) {
			return {
				exit: 0,
				stdout: `${intro}nothing started: run again with --yes to log in\n`,
			};
		}
		context.print(intro);
		const scratch = context.options.scratch;
		const refused = prepareScratch(plan, new Set<Harness>(["agy"]), scratch);
		if (refused !== undefined) {
			return { exit: 1, stdout: `refused: ${refused}\n` };
		}
		const start = prepareStart(
			plan,
			"agy",
			`login-${context.deps.now()}`,
			{},
			scratch,
		);
		if ("problem" in start) {
			return { exit: 1, stdout: `${start.problem}\n` };
		}
		const code = await context.interactive(loginCommand(plan, start.workDir), {
			cwd: start.workDir,
			env: hostEnv(plan.home),
		});
		return {
			exit: code === 0 ? 0 : 1,
			stdout: `login step exited ${String(code)}\n`,
		};
	}

	const text = printPlan(plan, context.deps);
	if (!args.yes) {
		return {
			exit: 0,
			stdout: `${text}nothing started: run again with --yes to start these sessions\n`,
		};
	}
	const report = await runAll(plan, context.deps, context.options);
	return {
		exit: report.stop === "none" ? 0 : 3,
		stdout: `${text}${report.lines.join("\n")}\n`,
	};
}

// The real seams. No test starts a harness, pasta or bwrap through them; the file functions are
// exercised in temporary directories (fix round 1, IMPORTANT 1 (c)) and the process seam with a
// harmless `sh -c 'sleep ...'` only (fix rounds 2 and 3).

/** Appends and reads the results and failures files without following a link (O_NOFOLLOW). */
export function realFileDeps(): Pick<RunDeps, "append" | "readLines"> {
	return {
		append(file, line) {
			const fd = openSync(
				file,
				constants.O_WRONLY |
					constants.O_APPEND |
					constants.O_CREAT |
					constants.O_NOFOLLOW,
				0o600,
			);
			try {
				writeSync(fd, `${line}\n`);
			} finally {
				closeSync(fd);
			}
		},
		readLines(file) {
			// Capstone BS-1: O_NONBLOCK so a FIFO never blocks the open, and only a regular file is
			// read; a link, a directory, a FIFO or any other error throws one fixed message.
			let fd: number;
			try {
				fd = openSync(
					file,
					constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
				);
			} catch (error) {
				if (
					typeof error === "object" &&
					error !== null &&
					(error as { code?: unknown }).code === "ENOENT"
				) {
					return [];
				}
				throw new Error("not a regular file");
			}
			try {
				if (!fstatSync(fd).isFile()) throw new Error("not a regular file");
				return readFileSync(fd, "utf8")
					.split("\n")
					.filter((line) => line.length > 0);
			} finally {
				closeSync(fd);
			}
		},
	};
}

/**
 * Starting and killing sandboxes (fix round 2, facts F17): SIGKILL of the outer pasta alone left
 * the inner processes alive, SIGKILL of the whole process group left nothing. So each sandbox is
 * started in its own session and process group (setsid), and is killed as a group.
 */
export type ProcessSeam = {
	/** Starts `command` as the leader of a new session and process group (pgid = pid). */
	start(
		command: string[],
		options: { cwd: string; env: Record<string, string>; interactive: boolean },
	): { pid: number; stdout: Promise<string>; exited: Promise<number | null> };
	/** SIGKILL to the whole group `-pid`; a group that is already gone is not an error. */
	killGroup(pid: number): void;
	setTimer(ms: number, fire: () => void): () => void;
};

/**
 * One sandbox run in its own process group: on a timeout the whole group is killed, and when the
 * leader ends the group is swept once more, so nothing it started outlives it.
 */
export async function spawnInGroup(
	seam: ProcessSeam,
	command: string[],
	options: { cwd: string; env: Record<string, string>; timeoutMs: number },
): Promise<SpawnResult> {
	const child = seam.start(command, {
		cwd: options.cwd,
		env: options.env,
		interactive: false,
	});
	let timedOut = false;
	const cancel = seam.setTimer(options.timeoutMs, () => {
		timedOut = true;
		seam.killGroup(child.pid);
	});
	try {
		const [stdout, exit] = await Promise.all([child.stdout, child.exited]);
		return { exit: timedOut ? null : exit, stdout, timedOut };
	} finally {
		cancel();
		seam.killGroup(child.pid);
	}
}

/** The login step: its own process group too, the terminal attached; swept when it ends. */
export async function interactiveInGroup(
	seam: ProcessSeam,
	command: string[],
	options: { cwd: string; env: Record<string, string> },
): Promise<number | null> {
	const child = seam.start(command, { ...options, interactive: true });
	try {
		return await child.exited;
	} finally {
		seam.killGroup(child.pid);
	}
}

function killGroupNow(pid: number): void {
	try {
		process.kill(-pid, "SIGKILL");
	} catch {
		// ESRCH: the group is already gone.
	}
}

/**
 * The real process seam: Bun.spawn with `detached: true`, which calls setsid() (bun-types, and
 * MEASURED here: pid = pgid = sid, and a group SIGKILL removed the leader and its background
 * children). `killAll` kills every group not yet swept by `killGroup` (a group whose leader
 * exited can still hold a descendant), for the signal handlers.
 */
export function realProcesses(): ProcessSeam & {
	killAll(): void;
	/** How many groups are still in the live set (for the tests). */
	liveCount(): number;
} {
	const live = new Set<number>();
	return {
		start(command, { cwd, env, interactive }) {
			const child = Bun.spawn(command, {
				cwd,
				env,
				detached: true,
				stdin: interactive ? "inherit" : "ignore",
				stdout: interactive ? "inherit" : "pipe",
				stderr: interactive ? "inherit" : "ignore",
			});
			live.add(child.pid);
			const stdout =
				child.stdout instanceof ReadableStream
					? new Response(child.stdout).text()
					: Promise.resolve("");
			// Capstone CA-1: the pid stays in `live` after the leader exits, because a descendant
			// can outlive it in the group; only the group sweep (killGroup) releases it.
			const exited = child.exited.then((code) =>
				child.signalCode !== null ? null : code,
			);
			return { pid: child.pid, stdout, exited };
		},
		killGroup(pid) {
			killGroupNow(pid);
			live.delete(pid);
		},
		setTimer(ms, fire) {
			const timer = setTimeout(fire, ms);
			return () => clearTimeout(timer);
		},
		killAll() {
			for (const pid of live) killGroupNow(pid);
		},
		liveCount: () => live.size,
	};
}

/**
 * The runner's signals (fix rounds 2 and 3, facts F17 addendum): the sandboxes run in their own
 * sessions (setsid), so a signal to the runner does not reach them. Closing the owner's terminal
 * (SIGHUP) killed the runner and left a sandbox running (measured under a pty). Each of these
 * kills every live group, then exits 128 + the signal number. SIGKILL cannot be handled: the
 * sandbox then runs until the harness ends (Claude by --max-turns, agy by --print-timeout); no
 * mechanism was found. The login step has no timeout: the owner is at the terminal.
 */
export const RUNNER_SIGNALS = [
	["SIGINT", 130],
	["SIGTERM", 143],
	["SIGHUP", 129],
	["SIGQUIT", 131],
] as const;

export function installSignalKills(
	processes: { killAll(): void },
	on: (signal: (typeof RUNNER_SIGNALS)[number][0], handler: () => void) => void,
	exit: (code: number) => void,
): void {
	for (const [signal, code] of RUNNER_SIGNALS) {
		on(signal, () => {
			processes.killAll();
			exit(code);
		});
	}
}

/** The real ids: this process's uid and gid, or undefined when the platform gives either none. */
export function realIds(
	source: { getuid?: () => number; getgid?: () => number } = process,
): Ids | undefined {
	const uid = source.getuid?.();
	const gid = source.getgid?.();
	return uid === undefined || gid === undefined ? undefined : { uid, gid };
}

/** The host tools, looked up only in the host-side PATH the spawns use (never process.env). */
export function findHostTool(name: string): string | undefined {
	for (const dir of hostEnv("/").PATH?.split(":") ?? []) {
		const path = join(dir, name);
		try {
			accessSync(path, constants.X_OK);
			return path;
		} catch {
			// not here
		}
	}
	return undefined;
}

/** The most of a rule file the preflight reads (setup's own cap, install-files.ts). */
const RULE_READ_CAP = 65536;

/** A host file's text, never through a link (O_NOFOLLOW); undefined when missing, not a regular file, too long or unreadable. */
export function realReadFile(path: string): string | undefined {
	let fd: number;
	try {
		// O_NONBLOCK: a FIFO at the path must not block the open (capstone BS-1)
		fd = openSync(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		return undefined;
	}
	try {
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > RULE_READ_CAP) return undefined;
		return readFileSync(fd, "utf8");
	} catch {
		return undefined;
	} finally {
		closeSync(fd);
	}
}

/** The names in a host directory (readdirSync names, never contents); [] when it cannot be listed. */
export function realListDir(path: string): string[] {
	try {
		return readdirSync(path);
	} catch {
		return [];
	}
}

function realDeps(processes: ProcessSeam): RunDeps {
	return {
		spawn: (command, options) => spawnInGroup(processes, command, options),
		now: () => Date.now(),
		...realFileDeps(),
		readFile: realReadFile,
		listDir: realListDir,
	};
}

/** The real scratch seam: the no-follow writers of shims.ts plus lstat and realpath. */
export function realScratch(): ScratchSeam {
	return {
		ensureDir: ensureRealDir,
		freshDir: freshRealDir,
		writeFile: writeFileNoFollow,
		writeShims,
		lstat(path): PathInfo | undefined {
			try {
				const info = lstatSync(path);
				const kind = info.isSymbolicLink()
					? "symlink"
					: info.isDirectory()
						? "dir"
						: info.isFile()
							? "file"
							: "other";
				return { kind, uid: info.uid, mode: info.mode };
			} catch {
				return undefined;
			}
		},
		realpath(path) {
			try {
				return realpathSync(path);
			} catch {
				return undefined;
			}
		},
		uid: () => process.getuid?.() ?? -1,
		readDir(path) {
			try {
				return readdirSync(path);
			} catch {
				return undefined;
			}
		},
	};
}

if (import.meta.main) {
	const processes = realProcesses();
	installSignalKills(
		processes,
		(signal, handler) => {
			process.on(signal, handler);
		},
		(code) => process.exit(code),
	);
	const result = await main(process.argv.slice(2), {
		home: homedir(),
		checkout: resolve(import.meta.dir, "..", ".."),
		deps: realDeps(processes),
		options: { uuid: () => crypto.randomUUID(), scratch: realScratch() },
		interactive: (command, options) =>
			interactiveInGroup(processes, command, options),
		findTool: findHostTool,
		readIds: realIds,
		print: (text) => {
			process.stdout.write(text);
		},
	});
	process.stdout.write(result.stdout);
	process.exit(result.exit);
}
