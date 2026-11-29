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

import {
	appendFileSync,
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Case, cases } from "./prompts.ts";
import { agyCommand, bwrapArgs, scratchPaths } from "./sandbox.ts";
import type { Harness } from "./score.ts";
import { SHIM_NAMES, writeShims } from "./shims.ts";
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

/** Turn limit per Claude Code call (--max-turns). agy has no turn-limit flag (facts F14). */
export const MAX_TURNS = 25;
/** Wall-clock limit per harness call, both harnesses; on expiry the outer bwrap is killed (F13). */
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
};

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

/** The plan as text: counts, versions, sandbox, grant, paths and the stage rule; no environment values. */
export function printPlan(plan: Plan): string {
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
		`  total: ${plan.sessions.length} sessions, ${harnessCalls(plan.sessions)} harness calls (a late session resumes itself once per turn)${agy ? ", plus 1 agy login check before the agy sessions (a paid session)" : ""}`,
	);
	out.push(
		`versions: measured before the sessions, inside the sandbox, with ${plan.harnesses.map((h) => `${h} --version`).join(" and ")}; recorded as ${UNMEASURED_VERSION} (with a warning) if that call fails`,
	);
	out.push(
		`bounds: wall-clock timeout ${plan.timeoutMs / 1000} s per harness call, on expiry the outer bwrap is killed; standard input closed`,
	);
	out.push(
		`sandbox: bwrap --die-with-parent, --clearenv then only ${ENV_ALLOWLIST.join(", ")} set (values not printed); tmpfs over ${plan.home} and /tmp; read-only /usr, the /etc basics, ${plan.home}/.local/bin, ${plan.home}/.bun and the checkout ${plan.checkout}; the scratch root writable; --unshare-all --share-net; never the home itself, never /run/user`,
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
				`agy login check: one call before the agy sessions; if agy asks for a login the run stops. Log in once in a terminal with: ${loginCommandText(plan)}`,
			);
		}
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
};

/** File writes under the scratch root, kept apart from `RunDeps` and faked in tests. */
export type ScratchSeam = {
	/** Creates the directory and its parents, and sets its mode. */
	mkdir(path: string, mode: number): void;
	writeFile(path: string, content: string, mode: number): void;
	writeShims(dir: string): void;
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
	stop: "none" | "failures" | "login";
	lines: string[];
};

/**
 * The environment inside the sandbox (bwrap --setenv): only ENV_ALLOWLIST names, fixed values.
 * The shims' directory is last: the scratch root is writable from inside, so a file a session
 * leaves there must never shadow a harness or `sh` for the next session.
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
function versionCommand(plan: Plan, harness: Harness): string[] {
	return [
		...sandboxFor(plan, harness),
		...(harness === "claude"
			? ["claude", ...CLAUDE_VERSION_ARGS]
			: agyCommand([...AGY_VERSION_ARGS])),
	];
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

function sandboxFor(plan: Plan, harness: Harness): string[] {
	return [
		"bwrap",
		...bwrapArgs({
			harness,
			home: plan.home,
			scratch: plan.scratchRoot,
			checkout: plan.checkout,
			env: sessionEnv(plan.home, plan.scratchRoot),
			keyringDir: plan.keyringDir,
		}),
	];
}

/** The login check's (and the login step's) command line. */
function loginCommand(plan: Plan): string[] {
	return [
		...sandboxFor(plan, "agy"),
		...agyCommand(fill(AGY_PRINT_ARGS, { "<prompt>": LOGIN_PROMPT })),
	];
}

function prepareScratch(
	plan: Plan,
	harnesses: ReadonlySet<Harness>,
	scratch: ScratchSeam,
): void {
	const paths = scratchPaths(plan.scratchRoot);
	scratch.mkdir(plan.scratchRoot, 0o700);
	scratch.mkdir(paths.work, 0o700);
	if (harnesses.has("claude")) {
		scratch.mkdir(paths.claudeProjects, 0o700);
		// F9 fenced block: <home>/.claude.json replaced by a one-line scratch file.
		scratch.writeFile(
			paths.claudeJson,
			'{"hasCompletedOnboarding":true}',
			0o600,
		);
	}
	if (harnesses.has("agy")) {
		scratch.mkdir(paths.agyBrain, 0o700);
		scratch.mkdir(paths.agyConversations, 0o700);
		scratch.mkdir(plan.keyringDir, 0o700);
	}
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
	const done = recordedCounts(deps.readLines(plan.results));
	const pending: PlannedSession[] = [];
	let skipped = 0;
	for (const session of plan.sessions) {
		if (
			session.index < (done.get(`${session.harness} ${session.caseId}`) ?? 0)
		) {
			skipped++;
		} else {
			pending.push(session);
		}
	}
	const report: RunReport = {
		spawned: 0,
		recorded: 0,
		failed: 0,
		skipped,
		stop: "none",
		lines: [],
	};
	if (pending.length === 0) {
		report.lines.push(`nothing to run: all ${skipped} sessions are recorded`);
		return report;
	}
	const pendingHarnesses = new Set(pending.map((s) => s.harness));
	prepareScratch(plan, pendingHarnesses, options.scratch);
	const paths = scratchPaths(plan.scratchRoot);
	const env = hostEnv(plan.home);
	let failuresInRow = 0;
	let loginChecked = false;

	// Ruling R7 (facts F14): the versions, measured before the sessions, in the same sandbox.
	const versions = new Map<Harness, string>();
	const warnings: string[] = [];
	for (const harness of plan.harnesses) {
		if (!pendingHarnesses.has(harness)) continue;
		const result = await deps.spawn(versionCommand(plan, harness), {
			cwd: plan.scratchRoot,
			env: { ...env },
			timeoutMs: plan.versionTimeoutMs,
		});
		report.spawned++;
		const line = versionLine(result);
		versions.set(harness, line ?? UNMEASURED_VERSION);
		if (line === undefined) {
			warnings.push(
				`warning: ${harness} --version failed or printed no plain line; its records carry version ${UNMEASURED_VERSION}`,
			);
		}
	}

	for (const session of pending) {
		if (session.harness === "agy" && !loginChecked) {
			loginChecked = true;
			const check = await deps.spawn(loginCommand(plan), {
				cwd: plan.scratchRoot,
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
		const cwd = join(
			paths.work,
			`${session.harness}-${session.caseId}-${session.index}-${started}`,
		);
		options.scratch.writeShims(paths.bin);
		options.scratch.mkdir(cwd, 0o700);
		for (const [path, content] of Object.entries(session.files)) {
			const file = join(cwd, path);
			options.scratch.mkdir(dirname(file), 0o700);
			options.scratch.writeFile(file, content, 0o644);
		}

		let sessionId = session.harness === "claude" ? options.uuid() : "";
		let last: SpawnResult = { exit: null, stdout: "", timedOut: false };
		let failed = false;
		for (const [turn, prompt] of session.turns.entries()) {
			const first = turn === 0;
			const command = [
				...sandboxFor(plan, session.harness),
				...(session.harness === "claude"
					? claudeTurn(first, prompt, sessionId, plan.maxTurns)
					: agyTurn(first, prompt, sessionId, plan.agyPrintTimeoutSeconds)),
			];
			last = await deps.spawn(command, {
				cwd,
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
		// (facts F5: a Claude login failure prints JSON with is_error: true).
		failuresInRow = failed ? failuresInRow + 1 : 0;
		if (failuresInRow >= 2) {
			report.stop = "failures";
			report.lines.push(
				"stopped: two sessions in a row failed (an exit code, a timeout or an error in the harness's JSON): a suspected quota or login stop.",
				`They are not retried in this run; the owner decides. They are in the failures file ${plan.failures}, not the results file, so the next invocation runs them again.`,
			);
			break;
		}
	}
	report.lines.unshift(
		`ran ${report.recorded + report.failed} sessions (${report.recorded} recorded, ${report.failed} failed), ${report.spawned} harness calls, skipped ${report.skipped} already recorded`,
		...warnings,
	);
	return report;
}

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

export type MainContext = PlanContext & {
	deps: RunDeps;
	options: RunOptions;
	/** The login step: a spawn with the terminal attached; returns the exit code. */
	interactive(
		command: string[],
		options: { cwd: string; env: Record<string, string> },
	): Promise<number | null>;
};

export async function main(
	argv: string[],
	context: MainContext,
): Promise<{ exit: number; stdout: string }> {
	const args = parseRunArguments(argv);
	if (args === undefined) return { exit: 2, stdout: USAGE };
	const plan = planRuns(args, context);

	if (args.login === "agy") {
		const intro = `agy login step (one paid session): the sandbox with this terminal attached; open the printed URL by hand and paste the code (agy waits 60 s). Keyring: ${plan.keyringDir}\n`;
		if (!args.yes) {
			return {
				exit: 0,
				stdout: `${intro}nothing started: run again with --yes to log in\n`,
			};
		}
		prepareScratch(plan, new Set<Harness>(["agy"]), context.options.scratch);
		const code = await context.interactive(loginCommand(plan), {
			cwd: plan.scratchRoot,
			env: hostEnv(plan.home),
		});
		return {
			exit: code === 0 ? 0 : 1,
			stdout: `${intro}login step exited ${String(code)}\n`,
		};
	}

	const text = printPlan(plan);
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

// The real seams. Never exercised by the tests.

function realDeps(): RunDeps {
	return {
		async spawn(command, { cwd, env, timeoutMs }) {
			const child = Bun.spawn(command, {
				cwd,
				env,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			});
			let timedOut = false;
			const timer = setTimeout(() => {
				timedOut = true;
				child.kill("SIGKILL");
			}, timeoutMs);
			const stdout = await new Response(child.stdout).text();
			const code = await child.exited;
			clearTimeout(timer);
			return {
				exit: timedOut || child.signalCode !== null ? null : code,
				stdout,
				timedOut,
			};
		},
		now: () => Date.now(),
		append(file, line) {
			mkdirSync(dirname(file), { recursive: true });
			appendFileSync(file, `${line}\n`);
		},
		readLines(file) {
			if (!existsSync(file)) return [];
			return readFileSync(file, "utf8")
				.split("\n")
				.filter((line) => line.length > 0);
		},
	};
}

function realScratch(): ScratchSeam {
	return {
		mkdir(path, mode) {
			mkdirSync(path, { recursive: true, mode });
			chmodSync(path, mode);
		},
		writeFile(path, content, mode) {
			writeFileSync(path, content, { mode });
			chmodSync(path, mode);
		},
		writeShims,
	};
}

if (import.meta.main) {
	const result = await main(process.argv.slice(2), {
		home: homedir(),
		checkout: resolve(import.meta.dir, "..", ".."),
		deps: realDeps(),
		options: { uuid: () => crypto.randomUUID(), scratch: realScratch() },
		async interactive(command, { cwd, env }) {
			const child = Bun.spawn(command, {
				cwd,
				env,
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
			});
			return await child.exited;
		},
	});
	process.stdout.write(result.stdout);
	process.exit(result.exit);
}
