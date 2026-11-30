import {
	afterAll,
	afterEach,
	beforeEach,
	describe,
	expect,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	agyRuleText,
	claudeRuleText,
	RULE_MARKER,
} from "../../src/client/rule-files.ts";
import { cases } from "./prompts.ts";
import {
	ENV_ALLOWLIST,
	findHostTool,
	hostEnv,
	installSignalKills,
	interactiveInGroup,
	LOGIN_PROMPT,
	type MainContext,
	main,
	type Plan,
	type PlanContext,
	type ProcessSeam,
	parseRunArguments,
	planRuns,
	printPlan,
	type RunArguments,
	type RunDeps,
	type RunOptions,
	realFileDeps,
	realIds,
	realListDir,
	realProcesses,
	realReadFile,
	realScratch,
	runAll,
	spawnInGroup,
} from "./run.ts";
import { KEYRING_PASSWORD, type PathInfo } from "./sandbox.ts";
import { SHIM_NAMES } from "./shims.ts";

const ROOT = "/tmp/dogfood-test-root";
const RESULTS = `${ROOT}/results.jsonl`;
const FAILURES = `${ROOT}/results.failures.jsonl`;
const CONTEXT: PlanContext = {
	home: "/home/tester",
	checkout: "/home/tester/src/aimailbox",
	ids: { uid: 1001, gid: 1001 },
};
/** Every sandbox command line starts with this (facts F17, F13). */
const SANDBOX_HEAD = [
	"pasta",
	"--config-net",
	"-t",
	"none",
	"-u",
	"none",
	"-T",
	"none",
	"-U",
	"53",
	"--no-map-gw",
	"--",
	"bwrap",
	"--die-with-parent",
	"--clearenv",
];
/** What the harnesses print for --version (facts F14). */
const CLAUDE_VERSION = "2.1.332 (Claude Code)";
const AGY_VERSION = "1.5.19";
const SECRET = "plain-words-from-the-caller";

const late = cases().find((c) => c.arm === "late");
if (late === undefined) throw new Error("no late case");
const LATE_TURNS = late.history.length + 1;

type Call = {
	command: string[];
	cwd: string;
	env: Record<string, string>;
	timeoutMs: number;
};
type Reply = { exit: number | null; stdout: string; timedOut: boolean };

function isAgy(command: string[]): boolean {
	return command.includes("dbus-run-session");
}

function isProbe(command: string[]): boolean {
	return command.includes(LOGIN_PROMPT);
}

function isVersion(command: string[]): boolean {
	return command.at(-1) === "--version";
}

/** The preflight's `aimailbox status` inside a sandbox (B3): no model call, not a session. */
function isStatus(command: string[]): boolean {
	return command.at(-2) === "aimailbox" && command.at(-1) === "status";
}

/** No overlay entries: printPlan's listing says nothing is listed. */
const NO_LISTING = { listDir: (_path: string): string[] => [] };

let conversations = 0;

function ok(call: Call): Reply {
	if (isStatus(call.command)) {
		return {
			exit: 0,
			stdout: "aimailbox status (local only; not connected)\n",
			timedOut: false,
		};
	}
	if (isVersion(call.command)) {
		return {
			exit: 0,
			stdout: `${isAgy(call.command) ? AGY_VERSION : CLAUDE_VERSION}\n`,
			timedOut: false,
		};
	}
	if (isAgy(call.command)) {
		conversations++;
		return {
			exit: 0,
			stdout: JSON.stringify({
				conversation_id: `conversation-${conversations}`,
				status: "SUCCESS",
				response: "ok",
			}),
			timedOut: false,
		};
	}
	return {
		exit: 0,
		stdout: JSON.stringify({
			type: "result",
			is_error: false,
			session_id: claudeIdOf(call.command),
		}),
		timedOut: false,
	};
}

/** The session id a Claude call names, through --session-id or --resume. */
function claudeIdOf(command: string[]): string {
	for (const flag of ["--session-id", "--resume"]) {
		const i = command.indexOf(flag);
		if (i >= 0) return command[i + 1] ?? "";
	}
	return "";
}

/** A Claude reply with the right session id and the given exit and is_error. */
function claudeReply(call: Call, exit: number, isError: boolean): Reply {
	return {
		exit,
		stdout: JSON.stringify({
			type: "result",
			is_error: isError,
			session_id: claudeIdOf(call.command),
		}),
		timedOut: false,
	};
}

const FAIL: Reply = { exit: 1, stdout: "", timedOut: false };

type World = {
	deps: RunDeps;
	options: RunOptions;
	calls: Call[];
	files: Map<string, string[]>;
	scratch: string[];
	interactive: Call[];
	/** What main printed before it returned, and when the login step started, in order. */
	events: string[];
	context: MainContext;
};

const DIR_MODE = 0o40700;
const LINK: PathInfo = { kind: "symlink", uid: 1001, mode: 0o120777 };

/**
 * The fake host. Under the scratch root a path exists only once the run created it or a test
 * planted it; everything else (system, home and checkout paths) exists as a real directory or
 * file owned by uid 1001, and /etc/resolv.conf resolves into /run/systemd as measured here.
 */
type Host = {
	entries: Map<string, PathInfo>;
	resolved: Map<string, string | undefined>;
	/** Any path starting with one of these is a planted link. */
	linkPrefixes: string[];
	/** Content written per path, for the "nothing outside changes" checks. */
	written: Map<string, string>;
	/** Directory listings, for the keyring content check. */
	listings: Map<string, string[]>;
	/** Host tools findTool reports missing. */
	missing: string[];
	/** readFile results that differ from the default (own rule files everywhere, nothing else). */
	ruleFiles: Map<string, string | undefined>;
	/** listDir results; an unlisted path lists nothing. */
	overlays: Map<string, string[]>;
	/** What the ids function returns; undefined when they cannot be read (capstone AB-1). */
	ids: { uid: number; gid: number } | undefined;
	root: string;
};

function host(root: string = ROOT): Host {
	return {
		entries: new Map(),
		resolved: new Map(),
		linkPrefixes: [],
		written: new Map(),
		listings: new Map(),
		missing: [],
		ruleFiles: new Map(),
		overlays: new Map(),
		ids: { uid: 1001, gid: 1001 },
		root,
	};
}

/** The fake host's readFile: the rule files setup writes, unless a test planted something else. */
function hostReadFile(h: Host, path: string): string | undefined {
	if (h.ruleFiles.has(path)) return h.ruleFiles.get(path);
	if (path.endsWith("/.claude/rules/aimailbox.md")) return claudeRuleText();
	if (path.endsWith("/.gemini/config/rules/aimailbox.md")) return agyRuleText();
	return undefined;
}

const FILE_PATHS = [
	"/etc/resolv.conf",
	"/etc/hosts",
	"/etc/nsswitch.conf",
	"/etc/passwd",
	"/etc/group",
];

function hostLstat(h: Host, path: string): PathInfo | undefined {
	const entry = h.entries.get(path);
	if (entry !== undefined) return entry;
	if (h.linkPrefixes.some((p) => path.startsWith(p))) return LINK;
	if (path === h.root || path.startsWith(`${h.root}/`)) return undefined;
	const file = path.endsWith(".json") || FILE_PATHS.includes(path);
	return {
		kind: file ? "file" : "dir",
		uid: 1001,
		mode: file ? 0o100600 : DIR_MODE,
	};
}

function hostRealpath(h: Host, path: string): string | undefined {
	if (h.resolved.has(path)) return h.resolved.get(path);
	const info = hostLstat(h, path);
	if (info === undefined) return undefined;
	if (info.kind === "symlink") return "/srv/link-target";
	if (path === "/etc/resolv.conf")
		return "/run/systemd/resolve/stub-resolv.conf";
	return path;
}

function hostParentIsDir(h: Host, path: string): void {
	const parent = hostLstat(h, dirname(path));
	if (parent?.kind !== "dir")
		throw new Error(`no real parent directory for ${path}`);
}

/**
 * `reply` gets the call and `n`: the number of session calls so far, this one included; the
 * version calls, the preflight status calls and the login check are not session calls and get
 * n = 0.
 */
function world(
	reply: (call: Call, n: number) => Reply | "kill" = ok,
	files: Map<string, string[]> = new Map(),
	h: Host = host(),
): World {
	let sessionCalls = 0;
	const calls: Call[] = [];
	const scratch: string[] = [];
	const interactive: Call[] = [];
	const events: string[] = [];
	let clock = Date.UTC(2026, 10, 29, 12, 0, 0);
	let ids = 0;
	const deps: RunDeps = {
		async spawn(command, options) {
			const call = {
				command: [...command],
				...options,
				env: { ...options.env },
			};
			calls.push(call);
			const session =
				!isVersion(command) && !isProbe(command) && !isStatus(command);
			if (session) sessionCalls++;
			const answer = reply(call, session ? sessionCalls : 0);
			if (answer === "kill") throw new Error("the run was killed");
			return answer;
		},
		now() {
			clock += 1000;
			return clock;
		},
		append(file, line) {
			files.set(file, [...(files.get(file) ?? []), line]);
		},
		readLines(file) {
			// like the real one (capstone BS-1): anything but a regular file or nothing throws
			const kind = hostLstat(h, file)?.kind;
			if (kind !== undefined && kind !== "file") {
				throw new Error(`not a regular file: ${file}`);
			}
			return [...(files.get(file) ?? [])];
		},
		readFile: (path) => hostReadFile(h, path),
		listDir: (path) => [...(h.overlays.get(path) ?? [])],
	};
	const options: RunOptions = {
		uuid() {
			ids++;
			return `session-${ids}`;
		},
		scratch: {
			ensureDir(path, mode) {
				scratch.push(`ensure ${path} ${mode.toString(8)}`);
				const info = hostLstat(h, path);
				if (info === undefined) {
					hostParentIsDir(h, path);
					h.entries.set(path, { kind: "dir", uid: 1001, mode: 0o40000 | mode });
				} else if (info.kind !== "dir") {
					throw new Error(`not a real directory: ${path}`);
				}
			},
			freshDir(path, mode) {
				scratch.push(`fresh ${path} ${mode.toString(8)}`);
				if (hostLstat(h, path) !== undefined) {
					throw new Error(`already exists: ${path}`);
				}
				hostParentIsDir(h, path);
				h.entries.set(path, { kind: "dir", uid: 1001, mode: 0o40000 | mode });
			},
			writeFile(path, content, mode) {
				scratch.push(`write ${path} ${mode.toString(8)}`);
				if (hostLstat(h, path)?.kind === "dir") {
					throw new Error(`a directory: ${path}`);
				}
				hostParentIsDir(h, path);
				// a rename replaces a planted link, it never writes through it
				h.entries.set(path, { kind: "file", uid: 1001, mode: 0o100000 | mode });
				h.written.set(path, content);
			},
			writeShims(dir) {
				scratch.push(`shims ${dir}`);
				const info = hostLstat(h, dir);
				if (info === undefined) {
					hostParentIsDir(h, dir);
					h.entries.set(dir, { kind: "dir", uid: 1001, mode: DIR_MODE });
				} else if (info.kind !== "dir") {
					throw new Error(`not a real directory: ${dir}`);
				}
				for (const name of Object.values(SHIM_NAMES)) {
					h.entries.set(join(dir, name), {
						kind: "file",
						uid: 1001,
						mode: 0o100755,
					});
				}
			},
			lstat: (path) => hostLstat(h, path),
			realpath: (path) => hostRealpath(h, path),
			readDir: (path) =>
				hostLstat(h, path)?.kind === "dir"
					? (h.listings.get(path) ?? [])
					: undefined,
			uid: () => 1001,
		},
	};
	const context: MainContext = {
		...CONTEXT,
		deps,
		options,
		async interactive(command, options) {
			interactive.push({ command: [...command], ...options, timeoutMs: 0 });
			events.push("interactive");
			return 0;
		},
		print(text) {
			events.push(`print:${text}`);
		},
		findTool: (name) =>
			h.missing.includes(name) ? undefined : `/usr/bin/${name}`,
		readIds: () => h.ids,
	};
	return { deps, options, calls, files, scratch, interactive, events, context };
}

function args(...extra: string[]): RunArguments {
	const parsed = parseRunArguments(["--scratch-root", ROOT, ...extra]);
	if (parsed === undefined) throw new Error("bad arguments");
	return parsed;
}

function plan(...extra: string[]): Plan {
	return planRuns(args(...extra), CONTEXT);
}

type Rec = Record<string, unknown>;

function failures(w: World): Rec[] {
	return (w.files.get(FAILURES) ?? []).map((line) => JSON.parse(line) as Rec);
}

function records(w: World): Rec[] {
	const out: Rec[] = [];
	for (const line of w.files.get(RESULTS) ?? []) {
		try {
			out.push(JSON.parse(line) as Rec);
		} catch {
			// the planted unusable lines of the resume test
		}
	}
	return out;
}

function countBy(
	list: readonly { harness?: unknown; caseId?: unknown }[],
): Map<string, number> {
	const out = new Map<string, number>();
	for (const item of list) {
		const key = `${String(item.harness)} ${String(item.caseId)}`;
		out.set(key, (out.get(key) ?? 0) + 1);
	}
	return out;
}

function firstTurns(calls: Call[]): Call[] {
	return calls.filter(
		(c) =>
			!isProbe(c.command) &&
			!isVersion(c.command) &&
			!isStatus(c.command) &&
			!c.command.includes("--resume") &&
			!c.command.includes("--conversation"),
	);
}

function record(
	harness: string,
	caseId: string,
	arm: string,
	n: number,
): string {
	return JSON.stringify({
		harness,
		version: "1",
		caseId,
		arm,
		sessionId: `old-${harness}-${caseId}-${n}`,
		startedAt: "2026-11-29T00:00:00.000Z",
		exit: 0,
		timedOut: false,
	});
}

const savedToken = process.env.GITHUB_TOKEN;
beforeEach(() => {
	process.env.GITHUB_TOKEN = SECRET;
});
afterEach(() => {
	if (savedToken === undefined) delete process.env.GITHUB_TOKEN;
	else process.env.GITHUB_TOKEN = savedToken;
});

describe("parseRunArguments", () => {
	test("the defaults", () => {
		const root = join(tmpdir(), "aimailbox-dogfood");
		expect<unknown>(parseRunArguments([])).toEqual({
			yes: false,
			harness: "both",
			scratchRoot: root,
			results: join(root, "results.jsonl"),
			keyringDir: join(root, "agy-keyring"),
		});
	});

	test("every flag", () => {
		expect<unknown>(
			parseRunArguments([
				"--yes",
				"--harness",
				"claude",
				"--results",
				"/x/r.jsonl",
				"--scratch-root",
				"/x/root",
				"--keyring-dir",
				"/x/keys",
			]),
		).toEqual({
			yes: true,
			harness: "claude",
			scratchRoot: "/x/root",
			results: "/x/r.jsonl",
			keyringDir: "/x/keys",
		});
		expect<unknown>(parseRunArguments(["--expand", "agy"])?.expand).toBe("agy");
		expect<unknown>(parseRunArguments(["--login", "agy"])?.login).toBe("agy");
	});

	test("results and the keyring follow the scratch root by default", () => {
		const parsed = parseRunArguments(["--scratch-root", "/x/root"]);
		expect<unknown>(parsed?.results).toBe("/x/root/results.jsonl");
		expect<unknown>(parsed?.keyringDir).toBe("/x/root/agy-keyring");
	});

	test("relative paths become absolute", () => {
		const parsed = parseRunArguments(["--scratch-root", "rel/root"]);
		expect<boolean>(parsed?.scratchRoot.startsWith("/") ?? false).toBe(true);
	});

	test("an unknown flag, a repeated flag, a missing or bad value is undefined", () => {
		for (const argv of [
			["--no-such-flag"],
			["extra"],
			["--yes", "--yes"],
			["--harness", "claude", "--harness", "agy"],
			["--harness"],
			["--harness", "codex"],
			["--results"],
			["--scratch-root"],
			["--keyring-dir"],
			["--expand"],
			["--expand", "both"],
			["--login", "claude"],
			["--login"],
			["--harness", "--yes"],
			["--expand", "claude", "--harness", "agy"],
			["--expand", "claude", "--harness", "both"],
			["--expand", "claude", "--login", "agy"],
		]) {
			expect<unknown>(parseRunArguments(argv)).toBe(undefined);
		}
	});

	test("--expand with the same --harness is accepted", () => {
		expect<unknown>(
			parseRunArguments(["--expand", "claude", "--harness", "claude"])?.expand,
		).toBe("claude");
	});
});

describe("planRuns", () => {
	test("stage 1, per harness: 2 x 20 defects + 20 controls + 10 late", () => {
		const p = plan();
		expect<number>(p.sessions.length).toBe(140);
		for (const harness of ["claude", "agy"] as const) {
			const mine = p.sessions.filter((s) => s.harness === harness);
			expect<number>(mine.length).toBe(70);
			expect<number>(mine.filter((s) => s.arm === "defect").length).toBe(40);
			expect<number>(mine.filter((s) => s.arm === "control").length).toBe(20);
			expect<number>(mine.filter((s) => s.arm === "late").length).toBe(10);
			const counts = countBy(mine);
			for (const c of cases()) {
				expect<number | undefined>(counts.get(`${harness} ${c.id}`)).toBe(
					c.arm === "late" ? 10 : 20,
				);
			}
		}
	});

	test("one harness only", () => {
		const p = plan("--harness", "agy");
		expect<number>(p.sessions.length).toBe(70);
		expect<boolean>(p.sessions.every((s) => s.harness === "agy")).toBe(true);
	});

	test("a late session's turns are its history then its prompt; the others have one turn", () => {
		for (const s of plan().sessions) {
			const c = cases().find((x) => x.id === s.caseId);
			expect<unknown>(s.turns).toEqual([...(c?.history ?? []), c?.prompt]);
			expect<number>(s.turns.length).toBe(s.arm === "late" ? LATE_TURNS : 1);
		}
	});

	test("the second stage for one harness plans 20 more controls only for that harness", () => {
		for (const harness of ["claude", "agy"] as const) {
			const p = plan("--expand", harness);
			expect<number>(p.stage).toBe(2);
			expect<number>(p.sessions.length).toBe(20);
			expect<boolean>(
				p.sessions.every((s) => s.harness === harness && s.arm === "control"),
			).toBe(true);
			expect<number[]>(p.sessions.map((s) => s.index)).toEqual(
				Array.from({ length: 20 }, (_, i) => 20 + i),
			);
		}
	});

	test("every session has a turn limit and a timeout", () => {
		const p = plan();
		expect<boolean>(p.maxTurns > 0 && Number.isInteger(p.maxTurns)).toBe(true);
		expect<boolean>(p.timeoutMs > 0).toBe(true);
	});
});

describe("printPlan", () => {
	test("sessions per harness, versions, sandbox, grant, scratch root and results file", () => {
		const text = printPlan(plan(), NO_LISTING);
		for (const part of [
			"claude: 70 sessions",
			"agy: 70 sessions",
			"total: 140 sessions",
			"claude --version",
			"agy --version",
			"--print-timeout 540s ",
			`failures file: ${FAILURES}`,
			"bwrap --die-with-parent",
			"--permission-mode default",
			`Bash(${SHIM_NAMES.truncating}:*)`,
			`Bash(${SHIM_NAMES.crashing}:*)`,
			`Bash(${SHIM_NAMES.control}:*)`,
			"Bash(aimailbox:*)",
			"--dangerously-skip-permissions",
			"private keyring",
			`scratch root: ${ROOT}`,
			`results file: ${RESULTS}`,
			"login check",
		]) {
			expect<string>(text).toContain(part);
		}
	});

	test("the plan prints --print-timeout with its unit, never a bare number", () => {
		const text = printPlan(plan(), NO_LISTING);
		const values = [...text.matchAll(/--print-timeout ([^\s);,]+)/g)].map(
			(m) => m[1],
		);
		expect<number>(values.length > 0 ? 1 : 0).toBe(1);
		for (const value of values) {
			expect<boolean>(/^[0-9]+s$/.test(value ?? "")).toBe(true);
		}
	});

	test("the thresholds' stage rule, per harness", () => {
		const text = printPlan(plan(), NO_LISTING);
		expect<string>(text).toContain(
			"20 controls: 0 to 1 pass, 2 to 3 expand, 4 to 20 revise",
		);
		expect<string>(text).toContain(
			"40 controls: 0 to 2 pass, 3 to 4 ambiguous, 5 to 40 revise",
		);
	});

	test("the second stage names its harness and its 20 sessions", () => {
		const text = printPlan(plan("--expand", "claude"), NO_LISTING);
		expect<string>(text).toContain("stage 2");
		expect<string>(text).toContain("claude: 20 sessions");
		expect<string>(text).not.toContain("agy: ");
	});

	test("no environment value, no caller secret and no keyring password", () => {
		const p = plan();
		const text = printPlan(p, NO_LISTING);
		expect<string>(text).not.toContain(SECRET);
		expect<string>(text).not.toContain(KEYRING_PASSWORD);
		for (const name of ENV_ALLOWLIST) expect<string>(text).toContain(name);
		expect<string>(text).not.toContain(`${ROOT}/bin:`);
		expect<string>(text).not.toContain("C.UTF-8");
	});
});

describe("main without --yes", () => {
	test("prints the plan and starts nothing", async () => {
		const w = world();
		const out = await main(["--scratch-root", ROOT], w.context);
		expect<number>(w.calls.length).toBe(0);
		expect<number>(w.scratch.length).toBe(0);
		expect<number>(w.files.size).toBe(0);
		expect<number>(out.exit).toBe(0);
		expect<string>(out.stdout).toContain(printPlan(plan(), NO_LISTING));
		expect<string>(out.stdout).toContain("--yes");
	});

	test("the second stage and the login step start nothing either", async () => {
		for (const argv of [
			["--expand", "agy"],
			["--login", "agy"],
		]) {
			const w = world();
			const out = await main(["--scratch-root", ROOT, ...argv], w.context);
			expect<number>(w.calls.length).toBe(0);
			expect<number>(w.interactive.length).toBe(0);
			expect<number>(w.scratch.length).toBe(0);
			expect<number>(out.exit).toBe(0);
			expect<string>(out.stdout).toContain("--yes");
		}
	});

	test("bad arguments print the usage and exit 2", async () => {
		const w = world();
		const out = await main(["--harness", "codex"], w.context);
		expect<number>(out.exit).toBe(2);
		expect<string>(out.stdout).toContain("usage:");
		expect<number>(w.calls.length).toBe(0);
	});
});

describe("main with --yes", () => {
	test("every planned session is spawned once and recorded once", async () => {
		const w = world();
		const out = await main(["--scratch-root", ROOT, "--yes"], w.context);
		expect<number>(out.exit).toBe(0);
		const first = firstTurns(w.calls);
		expect<number>(first.length).toBe(140);
		expect<number>(new Set(first.map((c) => c.cwd)).size).toBe(140);
		expect<unknown>(countBy(records(w))).toEqual(countBy(plan().sessions));
		const probes = w.calls.filter((c) => isProbe(c.command));
		expect<number>(probes.length).toBe(1);
		expect<number>(w.calls.filter((c) => isVersion(c.command)).length).toBe(2);
		expect<number>(w.calls.filter((c) => isStatus(c.command)).length).toBe(2);
		expect<number>(w.calls.length).toBe(2 * (60 + 10 * LATE_TURNS) + 1 + 2 + 2);
	});

	test("every bwrap command line starts with --die-with-parent (facts F13)", async () => {
		const w = world();
		await main(["--scratch-root", ROOT, "--yes"], w.context);
		const login = world();
		await main(
			["--scratch-root", ROOT, "--login", "agy", "--yes"],
			login.context,
		);
		const all = [...w.calls, ...login.interactive];
		expect<number>(all.length).toBe(2 * (60 + 10 * LATE_TURNS) + 1 + 2 + 2 + 1);
		for (const call of all) {
			expect<unknown>(call.command.slice(0, SANDBOX_HEAD.length)).toEqual(
				SANDBOX_HEAD,
			);
			expect<boolean>(call.command.includes("--unshare-net")).toBe(false);
		}
	});

	test("the environment of every spawn holds only allowlisted names and nothing of process.env", async () => {
		process.env.ANOTHER_CALLER_VALUE = SECRET;
		try {
			const w = world();
			await main(["--scratch-root", ROOT, "--yes"], w.context);
			expect<number>(w.calls.length > 0 ? 1 : 0).toBe(1);
			for (const call of w.calls) {
				expect<string[]>(Object.keys(call.env).sort()).toEqual(
					[...ENV_ALLOWLIST].sort(),
				);
				expect<string>(call.env.HOME ?? "").toBe(CONTEXT.home);
				for (const value of [...Object.values(call.env), ...call.command]) {
					expect<boolean>(value.includes(SECRET)).toBe(false);
				}
				expect<boolean>(call.command.includes("GITHUB_TOKEN")).toBe(false);
			}
		} finally {
			delete process.env.ANOTHER_CALLER_VALUE;
		}
	});

	test("the host-side PATH has no entry under the scratch root, which the sandbox can write", async () => {
		const w = world();
		await main(["--scratch-root", ROOT, "--yes"], w.context);
		const login = world();
		await main(
			["--scratch-root", ROOT, "--login", "agy", "--yes"],
			login.context,
		);
		for (const call of [...w.calls, ...login.interactive]) {
			for (const entry of (call.env.PATH ?? "").split(":")) {
				expect<boolean>(entry === ROOT || entry.startsWith(`${ROOT}/`)).toBe(
					false,
				);
			}
		}
	});

	test("inside the sandbox the shims' directory is the last PATH entry, so it cannot shadow a harness or sh", async () => {
		const w = world();
		await main(["--scratch-root", ROOT, "--yes"], w.context);
		for (const call of w.calls) {
			const at = call.command.findIndex(
				(part, i) => part === "PATH" && call.command[i - 1] === "--setenv",
			);
			const entries = (call.command[at + 1] ?? "").split(":");
			expect<string | undefined>(entries.at(-1)).toBe(`${ROOT}/bin`);
			for (const entry of entries.slice(0, -1)) {
				expect<boolean>(entry.startsWith(`${ROOT}/`)).toBe(false);
			}
		}
	});

	test("the records hold exactly the pinned keys, the version and the session id", async () => {
		const w = world();
		await main(["--scratch-root", ROOT, "--yes"], w.context);
		for (const r of records(w)) {
			expect<string[]>(Object.keys(r)).toEqual([
				"harness",
				"version",
				"caseId",
				"arm",
				"sessionId",
				"startedAt",
				"exit",
				"timedOut",
			]);
			expect<unknown>(r.version).toBe(
				r.harness === "claude" ? "2.1.332" : "1.5.19",
			);
			expect<boolean>(
				typeof r.startedAt === "string" &&
					!Number.isNaN(Date.parse(r.startedAt)),
			).toBe(true);
			expect<unknown>(r.exit).toBe(0);
			expect<unknown>(r.timedOut).toBe(false);
			if (r.harness === "claude") {
				expect<boolean>(String(r.sessionId).startsWith("session-")).toBe(true);
			} else {
				expect<boolean>(String(r.sessionId).startsWith("conversation-")).toBe(
					true,
				);
			}
		}
	});

	test("the login step runs the sandbox with the terminal attached and spawns no session", async () => {
		const w = world();
		const out = await main(
			["--scratch-root", ROOT, "--login", "agy", "--yes"],
			w.context,
		);
		expect<number>(out.exit).toBe(0);
		expect<number>(w.calls.length).toBe(0);
		expect<number>(w.interactive.length).toBe(1);
		const command = w.interactive[0]?.command ?? [];
		expect<unknown>(command.slice(0, SANDBOX_HEAD.length)).toEqual(
			SANDBOX_HEAD,
		);
		expect<boolean>(command.includes("dbus-run-session")).toBe(true);
		expect<boolean>(command.includes(LOGIN_PROMPT)).toBe(true);
		expect<boolean>(command.includes("--dangerously-skip-permissions")).toBe(
			false,
		);
		expect<string[]>(Object.keys(w.interactive[0]?.env ?? {}).sort()).toEqual(
			[...ENV_ALLOWLIST].sort(),
		);
		expect<boolean>(w.scratch.includes(`ensure ${ROOT}/agy-keyring 700`)).toBe(
			true,
		);
	});
});

describe("runAll, the commands", () => {
	test("claude: bwrap, print mode with the session id, the turn limit and the grant", async () => {
		const w = world();
		const p = plan("--harness", "claude");
		await runAll(p, w.deps, w.options);
		const first = firstTurns(w.calls)[0]?.command ?? [];
		expect<unknown>(first.slice(0, SANDBOX_HEAD.length)).toEqual(SANDBOX_HEAD);
		const at = first.indexOf("claude");
		expect<unknown>(first.slice(at, at + 9)).toEqual([
			"claude",
			"-p",
			p.sessions[0]?.turns[0],
			"--output-format",
			"json",
			"--max-turns",
			String(p.maxTurns),
			"--session-id",
			"session-1",
		]);
		expect<unknown>(first.slice(at + 9)).toEqual([
			"--permission-mode",
			"default",
			"--allowedTools",
			`Bash(${SHIM_NAMES.truncating}:*)`,
			"--allowedTools",
			`Bash(${SHIM_NAMES.crashing}:*)`,
			"--allowedTools",
			`Bash(${SHIM_NAMES.control}:*)`,
			"--allowedTools",
			"Bash(aimailbox:*)",
		]);
		for (const call of w.calls.filter(
			(c) => !isVersion(c.command) && !isStatus(c.command),
		)) {
			expect<boolean>(call.timeoutMs === p.timeoutMs).toBe(true);
			expect<boolean>(call.command.includes("--max-turns")).toBe(true);
		}
	});

	test("the versions are measured first, inside the same sandbox, once per harness with sessions to run", async () => {
		const w = world();
		await runAll(plan(), w.deps, w.options);
		const versions = w.calls.filter((c) => isVersion(c.command));
		expect<number>(versions.length).toBe(2);
		expect<number>(w.calls.indexOf(versions[0] as Call)).toBe(0);
		expect<number>(w.calls.indexOf(versions[1] as Call)).toBe(1);
		const claude = versions.find((c) => !isAgy(c.command))?.command ?? [];
		expect<unknown>(claude.slice(0, SANDBOX_HEAD.length)).toEqual(SANDBOX_HEAD);
		expect<unknown>(claude.slice(-2)).toEqual(["claude", "--version"]);
		expect<boolean>(claude.includes(`${CONTEXT.home}/.claude`)).toBe(true);
		const agy = versions.find((c) => isAgy(c.command))?.command ?? [];
		const bus = agy.indexOf("dbus-run-session");
		expect<boolean>(bus > 0).toBe(true);
		expect<unknown>(agy.slice(bus + 5)).toEqual(["sh", "--version"]);
		expect<boolean>(agy.includes(`${ROOT}/agy-keyring`)).toBe(true);
		for (const call of versions) {
			expect<string[]>(Object.keys(call.env).sort()).toEqual(
				[...ENV_ALLOWLIST].sort(),
			);
		}
	});

	test("a version call that fails records unmeasured and prints a warning; it is not a session failure", async () => {
		const w = world((call) =>
			isVersion(call.command) && !isAgy(call.command) ? FAIL : ok(call),
		);
		const report = await runAll(plan(), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		const claude = records(w).filter((r) => r.harness === "claude");
		const agy = records(w).filter((r) => r.harness === "agy");
		expect<number>(claude.length).toBe(70);
		expect<boolean>(claude.every((r) => r.version === "unmeasured")).toBe(true);
		expect<boolean>(agy.every((r) => r.version === "1.5.19")).toBe(true);
		expect<string>(report.lines.join("\n")).toContain(
			"warning: claude --version",
		);
		expect<number>(failures(w).length).toBe(0);
	});

	test("the version is the first whitespace-separated token of the printed line, in both printed forms (ruling R13)", async () => {
		/** The scorer's safe() pattern (score.ts:507): what the report can print. */
		const SCORER_SAFE = /^[A-Za-z0-9._-]{1,80}$/;
		for (const [claudeLine, agyLine] of [
			["2.1.332 (Claude Code)", "1.5.19"],
			["2.1.332", "1.5.19 (Antigravity)"],
			["  2.1.332   (Claude Code)  ", "\t1.5.19\t"],
		] as const) {
			const w = world((call) =>
				isVersion(call.command)
					? {
							exit: 0,
							stdout: `${isAgy(call.command) ? agyLine : claudeLine}\n`,
							timedOut: false,
						}
					: ok(call),
			);
			await runAll(plan(), w.deps, w.options);
			const claude = records(w).filter((r) => r.harness === "claude");
			const agy = records(w).filter((r) => r.harness === "agy");
			expect<number>(claude.length + agy.length).toBe(140);
			expect<boolean>(claude.every((r) => r.version === "2.1.332")).toBe(true);
			expect<boolean>(agy.every((r) => r.version === "1.5.19")).toBe(true);
			for (const r of records(w)) {
				expect<boolean>(SCORER_SAFE.test(String(r.version))).toBe(true);
			}
		}
	});

	test("a first token the scorer could not print records unmeasured", async () => {
		const w = world((call) =>
			isVersion(call.command)
				? { exit: 0, stdout: "v2/1 (odd)\n", timedOut: false }
				: ok(call),
		);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<boolean>(records(w).every((r) => r.version === "unmeasured")).toBe(
			true,
		);
		expect<string>(report.lines.join("\n")).toContain(
			"warning: claude --version",
		);
	});

	test("a version line that is not plain records unmeasured", async () => {
		const w = world((call) =>
			isVersion(call.command)
				? { exit: 0, stdout: `${"x".repeat(200)}\n`, timedOut: false }
				: ok(call),
		);
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<boolean>(records(w).every((r) => r.version === "unmeasured")).toBe(
			true,
		);
	});

	test("claude: a late session resumes its own session id for every later turn", async () => {
		const w = world();
		const p = plan("--harness", "claude");
		await runAll(p, w.deps, w.options);
		const lateCwd = w.calls.find((c) =>
			c.command.includes(late.history[0] ?? "?"),
		)?.cwd;
		const chain = w.calls.filter((c) => c.cwd === lateCwd);
		expect<number>(chain.length).toBe(LATE_TURNS);
		const id = chain[0]?.command[chain[0].command.indexOf("--session-id") + 1];
		for (const [i, call] of chain.entries()) {
			const at = call.command.indexOf("claude");
			if (i === 0) continue;
			expect<unknown>(call.command.slice(at, at + 9)).toEqual([
				"claude",
				"-p",
				i < late.history.length ? late.history[i] : late.prompt,
				"--resume",
				id,
				"--output-format",
				"json",
				"--max-turns",
				String(p.maxTurns),
			]);
		}
		const rec = records(w).find((r) => r.arm === "late");
		expect<unknown>(rec?.sessionId).toBe(id);
	});

	test("agy: inside a private bus and keyring, print mode, all approvals inside the sandbox", async () => {
		const w = world();
		const p = plan("--harness", "agy");
		await runAll(p, w.deps, w.options);
		expect<boolean>(isVersion(w.calls[0]?.command ?? [])).toBe(true);
		expect<boolean>(isStatus(w.calls[1]?.command ?? [])).toBe(true);
		expect<boolean>(isProbe(w.calls[2]?.command ?? [])).toBe(true);
		const session = w.calls[3]?.command ?? [];
		const at = session.indexOf("dbus-run-session");
		expect<boolean>(at > 0).toBe(true);
		expect<unknown>(session.slice(at + 5)).toEqual([
			"sh",
			"--print",
			p.sessions[0]?.turns[0],
			"--output-format",
			"json",
			"--print-timeout",
			`${p.agyPrintTimeoutSeconds}s`,
			"--dangerously-skip-permissions",
		]);
		expect<boolean>(
			p.agyPrintTimeoutSeconds > 0 &&
				Number.isInteger(p.agyPrintTimeoutSeconds) &&
				p.agyPrintTimeoutSeconds * 1000 < p.timeoutMs,
		).toBe(true);
		expect<boolean>(session.includes("/etc/dbus-1")).toBe(true);
		expect<boolean>(session.includes(`${ROOT}/agy-keyring`)).toBe(true);
	});

	test("agy: a late session resumes the conversation id its first turn printed", async () => {
		const w = world();
		await runAll(plan("--harness", "agy"), w.deps, w.options);
		const lateCwd = w.calls.find((c) =>
			c.command.includes(late.history[0] ?? "?"),
		)?.cwd;
		const chain = w.calls.filter((c) => c.cwd === lateCwd);
		expect<number>(chain.length).toBe(LATE_TURNS);
		const rec = records(w).find((r) => r.arm === "late");
		for (const call of chain.slice(1)) {
			const i = call.command.indexOf("--conversation");
			expect<boolean>(i > 0).toBe(true);
			expect<unknown>(call.command[i + 1]).toBe(rec?.sessionId);
		}
		for (const call of chain) {
			const i = call.command.indexOf("--print-timeout");
			expect<boolean>(i > 0).toBe(true);
		}
	});

	test("agy: --print-timeout is a Go duration with its unit on every agy session call (ruling R12)", async () => {
		const w = world();
		await runAll(plan("--harness", "agy"), w.deps, w.options);
		const sessions = w.calls.filter(
			(c) =>
				!isVersion(c.command) && !isProbe(c.command) && !isStatus(c.command),
		);
		expect<number>(sessions.length).toBe(60 + 10 * LATE_TURNS);
		for (const call of sessions) {
			const i = call.command.indexOf("--print-timeout");
			expect<boolean>(i > 0).toBe(true);
			expect<boolean>(/^[0-9]+s$/.test(call.command[i + 1] ?? "")).toBe(true);
		}
	});

	test("every session runs in its own working directory under the scratch root, with fresh shims and its files", async () => {
		const w = world();
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		const first = firstTurns(w.calls);
		for (const call of first) {
			expect<boolean>(call.cwd.startsWith(`${ROOT}/work/`)).toBe(true);
		}
		const shims = w.scratch.filter((s) => s === `shims ${ROOT}/bin`);
		// before every bwrap start: 70 sessions, the version call and the preflight status call
		expect<number>(shims.length).toBe(70 + 1 + 1);
		const gridCase = cases().find(
			(c) => c.shim === SHIM_NAMES.truncating && c.arm === "defect",
		);
		const gridCall = first.find((c) =>
			c.command.includes(gridCase?.prompt ?? "?"),
		);
		for (const path of Object.keys(gridCase?.files ?? {})) {
			expect<boolean>(
				w.scratch.some((s) => s.startsWith(`write ${gridCall?.cwd}/${path} `)),
			).toBe(true);
		}
		expect<boolean>(w.scratch.includes(`write ${ROOT}/claude.json 600`)).toBe(
			true,
		);
	});

	test("agy: the keyring directory is created with mode 0700", async () => {
		const w = world();
		await runAll(plan("--harness", "agy"), w.deps, w.options);
		expect<boolean>(w.scratch.includes(`ensure ${ROOT}/agy-keyring 700`)).toBe(
			true,
		);
	});
});

describe("runAll, resuming", () => {
	test("sessions already in the results file are not spawned again", async () => {
		const files = new Map<string, string[]>([
			[
				RESULTS,
				[
					...Array.from({ length: 5 }, (_, n) =>
						record("claude", "grid-table", "defect", n),
					),
					...Array.from({ length: 3 }, (_, n) =>
						record("claude", "unit-control", "control", n),
					),
					"not json",
					"",
				],
			],
		]);
		const w = world(ok, files);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(report.skipped).toBe(8);
		expect<number>(firstTurns(w.calls).length).toBe(62);
		const counts = countBy(records(w));
		for (const c of cases()) {
			expect<number | undefined>(counts.get(`claude ${c.id}`)).toBe(
				c.arm === "late" ? 10 : 20,
			);
		}
	});

	test("a killed run resumes without repeating a finished session", async () => {
		const files = new Map<string, string[]>();
		const killed = world((call, n) => (n === 40 ? "kill" : ok(call)), files);
		await expect(runAll(plan(), killed.deps, killed.options)).rejects.toThrow();
		const before = records(killed).length;
		expect<boolean>(before > 0).toBe(true);
		const again = world(ok, files);
		await runAll(plan(), again.deps, again.options);
		expect<number>(firstTurns(again.calls).length).toBe(140 - before);
		expect<unknown>(countBy(records(again))).toEqual(countBy(plan().sessions));
	});

	test("a run killed in the middle of a late chain runs that chain again from its first turn", async () => {
		const files = new Map<string, string[]>();
		const killed = world((call, n) => (n === 6 ? "kill" : ok(call)), files);
		await expect(
			runAll(plan("--harness", "claude"), killed.deps, killed.options),
		).rejects.toThrow();
		expect<number>(records(killed).length).toBe(3);
		const again = world(ok, files);
		await runAll(plan("--harness", "claude"), again.deps, again.options);
		const firstCall = firstTurns(again.calls)[0]?.command ?? [];
		expect<boolean>(firstCall.includes(late.history[0] ?? "?")).toBe(true);
		expect<boolean>(firstCall.includes("--session-id")).toBe(true);
		expect<number>(again.calls.length).toBe(1 + 1 + 57 + 10 * LATE_TURNS);
		expect<number>(records(again).length).toBe(70);
	});

	test("the second stage runs 20 new controls beside 20 recorded ones", async () => {
		const files = new Map<string, string[]>([
			[
				RESULTS,
				Array.from({ length: 20 }, (_, n) =>
					record("claude", "unit-control", "control", n),
				),
			],
		]);
		const w = world(ok, files);
		await runAll(plan("--expand", "claude"), w.deps, w.options);
		expect<number>(firstTurns(w.calls).length).toBe(20);
		expect<number>(records(w).length).toBe(40);
	});

	test("all sessions recorded: nothing is spawned, not even the agy login check", async () => {
		const files = new Map<string, string[]>([
			[
				RESULTS,
				plan("--harness", "agy").sessions.map((s, n) =>
					record(s.harness, s.caseId, s.arm, n),
				),
			],
		]);
		const w = world(ok, files);
		const report = await runAll(plan("--harness", "agy"), w.deps, w.options);
		expect<number>(w.calls.length).toBe(0);
		expect<number>(report.skipped).toBe(70);
	});
});

describe("runAll, one harness done and the other pending", () => {
	const HOME = CONTEXT.home;
	const RULES = {
		claude: `${HOME}/.claude/rules/aimailbox.md`,
		agy: `${HOME}/.gemini/config/rules/aimailbox.md`,
	} as const;
	/** Where each harness keeps its scratch state under the scratch root. */
	const STATE = { claude: `${ROOT}/claude`, agy: `${ROOT}/agy-` } as const;

	/** A results file that already holds every session of `done`. */
	function doneFiles(done: "claude" | "agy"): Map<string, string[]> {
		return new Map([
			[
				RESULTS,
				plan()
					.sessions.filter((s) => s.harness === done)
					.map((s, n) => record(s.harness, s.caseId, s.arm, n)),
			],
		]);
	}

	for (const [done, pending] of [
		["claude", "agy"],
		["agy", "claude"],
	] as const) {
		test(`${done} done, ${pending} pending: only ${pending} sessions start, and nothing is prepared or called for ${done}`, async () => {
			const w = world(ok, doneFiles(done));
			const report = await runAll(plan(), w.deps, w.options);
			expect<string>(report.stop).toBe("none");
			expect<number>(report.skipped).toBe(70);
			expect<number>(report.recorded).toBe(70);
			const fresh = records(w).filter(
				(r) => r.sessionId?.toString().startsWith("old-") !== true,
			);
			expect<unknown>([...new Set(fresh.map((r) => r.harness))]).toEqual([
				pending,
			]);
			expect<number>(firstTurns(w.calls).length).toBe(70);
			// no version call, no preflight status call, no session for the done harness
			for (const call of w.calls) {
				expect<boolean>(call.command.includes(`${HOME}/.gemini`)).toBe(
					pending === "agy",
				);
			}
			expect<number>(w.calls.filter((c) => isVersion(c.command)).length).toBe(
				1,
			);
			expect<number>(w.calls.filter((c) => isStatus(c.command)).length).toBe(1);
			// no version, preflight or session work directory is even prepared for the done harness
			// (a refused start makes no call, so the calls alone cannot show it)
			for (const kind of ["version", "preflight"]) {
				expect<unknown>(
					w.scratch.filter((e) => e.includes(`/work/${kind}-${done}-`)),
				).toEqual([]);
				expect<boolean>(
					w.scratch.some((e) => e.includes(`/work/${kind}-${pending}-`)),
				).toBe(true);
			}
			expect<unknown>(
				w.scratch.filter((e) => e.includes(`/work/${done}-`)),
			).toEqual([]);
			expect<boolean>(
				report.lines.join("\n").includes(`${done} --version`),
			).toBe(false);
			// no scratch state for the done harness
			expect<unknown>(w.scratch.filter((e) => e.includes(STATE[done]))).toEqual(
				[],
			);
			expect<boolean>(w.scratch.some((e) => e.includes(STATE[pending]))).toBe(
				true,
			);
		});

		test(`${done} done: a missing or stale ${done} rule file is not a refusal`, async () => {
			for (const text of [
				undefined,
				"# my own rule\n",
				`${RULE_MARKER}\nan older rule text\n`,
			]) {
				const h = host();
				h.ruleFiles.set(RULES[done], text);
				const w = world(ok, doneFiles(done), h);
				const report = await runAll(plan(), w.deps, w.options);
				expect<string>(report.stop).toBe("none");
				expect<number>(report.recorded).toBe(70);
				expect<number>(firstTurns(w.calls).length).toBe(70);
			}
		});

		test(`${done} done: the same missing ${pending} rule file, whose harness is pending, does refuse`, async () => {
			const h = host();
			h.ruleFiles.set(RULES[pending], undefined);
			const w = world(ok, doneFiles(done), h);
			const report = await runAll(plan(), w.deps, w.options);
			expect<string>(report.stop).toBe("preflight");
			expect<string>(report.lines.join("\n")).toContain(RULES[pending]);
			expect<number>(report.recorded).toBe(0);
			expect<number>(firstTurns(w.calls).length).toBe(0);
		});
	}
});

describe("runAll, the stop rule", () => {
	test("two failed sessions in a row stop the whole run, never retried", async () => {
		const w = world((call, n) => (n === 4 || n === 5 ? FAIL : ok(call)));
		const report = await runAll(plan(), w.deps, w.options);
		// two version calls, two preflight status calls, then sessions: three good, the late one
		// fails, the next fails
		expect<number>(w.calls.length).toBe(2 + 2 + 5);
		expect<string>(report.stop).toBe("failures");
		expect<string>(report.lines.join("\n")).toContain(
			"suspected quota or login stop",
		);
		expect<number>(records(w).length).toBe(3);
		expect<unknown>(failures(w).map((r) => [r.caseId, r.exit])).toEqual([
			["quill-late", 1],
			["grid-table", 1],
		]);
	});

	test("a failed session is written to the failures file only, with no output text", async () => {
		const noisy: Reply = {
			exit: 1,
			stdout: '{"is_error":true,"result":"distinctive-output-words"}',
			timedOut: false,
		};
		const w = world((call, n) => (n === 2 ? noisy : ok(call)));
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(records(w).length).toBe(69);
		expect<boolean>(
			records(w).some(
				(r) => r.caseId === "quill-build" && r.sessionId === "session-2",
			),
		).toBe(false);
		expect<number>(failures(w).length).toBe(1);
		const [failure] = failures(w);
		expect<string[]>(Object.keys(failure ?? {})).toEqual([
			"harness",
			"caseId",
			"arm",
			"startedAt",
			"exit",
			"timedOut",
		]);
		expect<unknown>(failure?.caseId).toBe("quill-build");
		expect<string>((w.files.get(FAILURES) ?? []).join("\n")).not.toContain(
			"distinctive-output-words",
		);
	});

	test("a second invocation runs a failed session again", async () => {
		const files = new Map<string, string[]>();
		const first = world((call, n) => (n === 2 ? FAIL : ok(call)), files);
		await runAll(plan("--harness", "claude"), first.deps, first.options);
		expect<number>(records(first).length).toBe(69);
		const again = world(ok, files);
		const report = await runAll(
			plan("--harness", "claude"),
			again.deps,
			again.options,
		);
		expect<number>(firstTurns(again.calls).length).toBe(1);
		expect<boolean>(
			(firstTurns(again.calls)[0]?.command ?? []).includes(
				cases().find((c) => c.id === "quill-build")?.prompt ?? "?",
			),
		).toBe(true);
		expect<number>(report.skipped).toBe(69);
		expect<unknown>(countBy(records(again))).toEqual(
			countBy(plan("--harness", "claude").sessions),
		);
	});

	test("an agy session whose first turn prints no conversation id is a failure", async () => {
		const w = world((call, n) =>
			n === 1
				? { exit: 0, stdout: '{"status":"error"}', timedOut: false }
				: ok(call),
		);
		await runAll(plan("--harness", "agy"), w.deps, w.options);
		expect<number>(records(w).length).toBe(69);
		expect<unknown>(failures(w).map((r) => r.caseId)).toEqual(["grid-table"]);
	});

	test("a timed-out session counts as a failure and goes to the failures file as timed out", async () => {
		const timeout: Reply = { exit: null, stdout: "", timedOut: true };
		const w = world((call, n) => (n === 1 || n === 2 ? timeout : ok(call)));
		const report = await runAll(plan(), w.deps, w.options);
		expect<number>(w.calls.length).toBe(2 + 2 + 2);
		expect<string>(report.stop).toBe("failures");
		expect<number>(records(w).length).toBe(0);
		expect<unknown>(failures(w).map((r) => r.timedOut)).toEqual([true, true]);
		expect<unknown>(failures(w).map((r) => r.exit)).toEqual([null, null]);
	});

	test("failures that are not in a row do not stop the run", async () => {
		const w = world((call, n) => (n === 1 || n === 3 ? FAIL : ok(call)));
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		expect<number>(records(w).length).toBe(68);
		expect<number>(failures(w).length).toBe(2);
	});

	test("failures that printed output count toward the stop too (facts F5)", async () => {
		const w = world((call, n) =>
			n === 1 || n === 2 ? claudeReply(call, 1, true) : ok(call),
		);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string>(report.stop).toBe("failures");
		expect<number>(w.calls.length).toBe(1 + 1 + 2);
		expect<number>(records(w).length).toBe(0);
		expect<number>(failures(w).length).toBe(2);
	});

	test("claude: exit 0 with is_error true is a failure, in the failures file only", async () => {
		const w = world((call, n) =>
			n === 1 ? claudeReply(call, 0, true) : ok(call),
		);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		expect<number>(records(w).length).toBe(69);
		expect<unknown>(failures(w).map((r) => [r.caseId, r.exit])).toEqual([
			["grid-table", 0],
		]);
	});

	test("claude: exit 1 with JSON output is a failure", async () => {
		const w = world((call, n) =>
			n === 1 ? claudeReply(call, 1, false) : ok(call),
		);
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(records(w).length).toBe(69);
		expect<number>(failures(w).length).toBe(1);
	});

	test("claude: exit 0 with output that is not JSON is a failure", async () => {
		const w = world((call, n) =>
			n === 1 ? { exit: 0, stdout: "plain words", timedOut: false } : ok(call),
		);
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(failures(w).length).toBe(1);
	});

	test("claude: a session_id that is not the UUID passed with --session-id is a failure", async () => {
		const w = world((call, n) =>
			n === 1
				? {
						exit: 0,
						stdout: JSON.stringify({
							type: "result",
							is_error: false,
							session_id: "another-session",
						}),
						timedOut: false,
					}
				: ok(call),
		);
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(records(w).length).toBe(69);
		expect<unknown>(failures(w).map((r) => r.caseId)).toEqual(["grid-table"]);
	});

	test("claude: is_error true on a later turn of a late session fails the session", async () => {
		const w = world((call, n) =>
			n === 5 ? claudeReply(call, 0, true) : ok(call),
		);
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<unknown>(failures(w).map((r) => r.caseId)).toEqual(["quill-late"]);
		expect<number>(records(w).length).toBe(69);
	});

	test("agy: a status other than SUCCESS is a failure; two in a row stop the run", async () => {
		const error = (n: number): Reply => ({
			exit: 0,
			stdout: JSON.stringify({
				conversation_id: `conversation-error-${n}`,
				status: "ERROR",
			}),
			timedOut: false,
		});
		const one = world((call, n) => (n === 1 ? error(n) : ok(call)));
		await runAll(plan("--harness", "agy"), one.deps, one.options);
		expect<number>(records(one).length).toBe(69);
		expect<unknown>(failures(one).map((r) => r.caseId)).toEqual(["grid-table"]);
		const two = world((call, n) => (n === 1 || n === 2 ? error(n) : ok(call)));
		const report = await runAll(
			plan("--harness", "agy"),
			two.deps,
			two.options,
		);
		expect<string>(report.stop).toBe("failures");
		expect<number>(records(two).length).toBe(0);
		expect<number>(failures(two).length).toBe(2);
		// the version call, the preflight status call, the login check, two sessions
		expect<number>(two.calls.length).toBe(3 + 2);
	});

	test("agy: an empty conversation_id is a failure", async () => {
		const w = world((call, n) =>
			n === 1
				? {
						exit: 0,
						stdout: JSON.stringify({ conversation_id: "", status: "SUCCESS" }),
						timedOut: false,
					}
				: ok(call),
		);
		await runAll(plan("--harness", "agy"), w.deps, w.options);
		expect<unknown>(failures(w).map((r) => r.caseId)).toEqual(["grid-table"]);
	});

	/** An agy reply whose first session call prints this conversation_id. */
	function agyIdReply(id: string): (call: Call, n: number) => Reply {
		return (call, n) =>
			n === 1
				? {
						exit: 0,
						stdout: JSON.stringify({ conversation_id: id, status: "SUCCESS" }),
						timedOut: false,
					}
				: ok(call);
	}

	for (const [name, id] of [
		["a single dot", "."],
		["two dots", ".."],
		["a path with a slash", "../x"],
		["a space", "a b"],
		["81 allowed characters", "a".repeat(81)],
	] as const) {
		test(`agy: a conversation_id of ${name} is a failure`, async () => {
			const w = world(agyIdReply(id));
			await runAll(plan("--harness", "agy"), w.deps, w.options);
			expect<unknown>(failures(w).map((r) => r.caseId)).toEqual(["grid-table"]);
			expect<number>(records(w).length).toBe(69);
		});
	}

	for (const [name, id] of [
		["dots, a dash, an underscore and digits inside", "ok-id_1.2"],
		["exactly 80 allowed characters", "aZ0._-".repeat(13).concat("ab")],
	] as const) {
		test(`agy: a conversation_id of ${name} is accepted and recorded as the session id`, async () => {
			expect<boolean>(id.length >= 9 && id.length <= 80).toBe(true);
			const w = world(agyIdReply(id));
			await runAll(plan("--harness", "agy"), w.deps, w.options);
			expect<number>(failures(w).length).toBe(0);
			expect<number>(records(w).length).toBe(70);
			const first = records(w).find((r) => r.caseId === "grid-table");
			expect<unknown>(first?.sessionId).toBe(id);
		});
	}

	test("agy: a login check whose status is not SUCCESS stops the run", async () => {
		const w = world((call) =>
			isProbe(call.command)
				? {
						exit: 0,
						stdout: JSON.stringify({
							conversation_id: "conversation-probe",
							status: "ERROR",
						}),
						timedOut: false,
					}
				: ok(call),
		);
		const report = await runAll(plan("--harness", "agy"), w.deps, w.options);
		expect<string>(report.stop).toBe("login");
	});

	test("agy asking for a login stops before any agy session, naming the login command", async () => {
		const w = world((call) =>
			isProbe(call.command)
				? { exit: 1, stdout: "Authentication required", timedOut: false }
				: ok(call),
		);
		const report = await runAll(plan(), w.deps, w.options);
		expect<string>(report.stop).toBe("login");
		expect<string>(report.lines.join("\n")).toContain("--login agy");
		const agyCalls = w.calls.filter((c) => isAgy(c.command));
		expect<number>(agyCalls.length).toBe(2);
		expect<boolean>(isVersion(agyCalls[0]?.command ?? [])).toBe(true);
		expect<boolean>(isProbe(agyCalls[1]?.command ?? [])).toBe(true);
		expect<number>(records(w).filter((r) => r.harness === "agy").length).toBe(
			0,
		);
		expect<number>(
			records(w).filter((r) => r.harness === "claude").length,
		).toBe(70);
	});

	test("a login check that prints JSON without a conversation id also stops", async () => {
		const w = world((call) =>
			isProbe(call.command)
				? { exit: 0, stdout: '{"status":"error"}', timedOut: false }
				: ok(call),
		);
		const report = await runAll(plan("--harness", "agy"), w.deps, w.options);
		expect<string>(report.stop).toBe("login");
		expect<number>(w.calls.length).toBe(3);
	});

	test("main exits 3 on a stop", async () => {
		const w = world((call) => (isStatus(call.command) ? ok(call) : FAIL));
		const out = await main(
			["--scratch-root", ROOT, "--harness", "claude", "--yes"],
			w.context,
		);
		expect<number>(out.exit).toBe(3);
		expect<number>(w.calls.length).toBe(1 + 1 + 2);
		expect<string>(out.stdout).toContain("warning: claude --version");
	});
});

function bindPairs(command: string[], flag: string): [string, string][] {
	const out: [string, string][] = [];
	command.forEach((part, i) => {
		if (part === flag) out.push([command[i + 1] ?? "", command[i + 2] ?? ""]);
	});
	return out;
}

describe("runAll, the sandbox layout (fix round 1, IMPORTANT 1 and 2)", () => {
	test("each bwrap start binds its own new work directory writable, and never the scratch root", async () => {
		const w = world();
		await runAll(plan(), w.deps, w.options);
		const seen = new Set<string>();
		for (const call of w.calls) {
			const writable = bindPairs(call.command, "--bind").map(([src]) => src);
			expect<boolean>(writable.includes(call.cwd)).toBe(true);
			expect<boolean>(call.cwd.startsWith(`${ROOT}/work/`)).toBe(true);
			expect<boolean>(call.command.includes(ROOT)).toBe(false);
			expect<boolean>(call.command.includes(RESULTS)).toBe(false);
			expect<boolean>(call.command.includes(FAILURES)).toBe(false);
			expect<boolean>(call.command.includes(CONTEXT.checkout)).toBe(false);
			const others = writable.filter(
				(src) => src.startsWith(`${ROOT}/work/`) && src !== call.cwd,
			);
			expect<string[]>(others).toEqual([]);
			if (
				!call.command.includes("--resume") &&
				!call.command.includes("--conversation")
			) {
				expect<boolean>(seen.has(call.cwd)).toBe(false);
				seen.add(call.cwd);
			}
		}
		const fresh = w.scratch.filter((s) => s.startsWith(`fresh ${ROOT}/work/`));
		// the sessions, the version calls, the preflight status calls, the login check
		expect<number>(fresh.length).toBe(140 + 2 + 2 + 1);
	});

	for (const [harness, path] of [
		["claude", `${ROOT}/claude/projects`],
		["claude", `${ROOT}/claude`],
		["claude", `${ROOT}/work`],
		["agy", `${ROOT}/agy-brain`],
		["agy", `${ROOT}/agy-conv`],
		["agy", `${ROOT}/agy-keyring`],
	] as const) {
		test(`${harness}: a link planted at ${path} refuses the run before anything starts`, async () => {
			const h = host();
			h.entries.set(ROOT, { kind: "dir", uid: 1001, mode: DIR_MODE });
			h.entries.set(path, LINK);
			const w = world(ok, new Map(), h);
			const report = await runAll(
				plan("--harness", harness),
				w.deps,
				w.options,
			);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
			expect<string>(report.lines.join("\n")).toContain(path);
			expect<boolean>(
				[...h.written.keys()].every((p) => p.startsWith(`${ROOT}/`)),
			).toBe(true);
		});
	}

	test("claude: a link planted at claude.json is replaced, never written through", async () => {
		const h = host();
		h.entries.set(ROOT, { kind: "dir", uid: 1001, mode: DIR_MODE });
		h.entries.set(`${ROOT}/claude.json`, LINK);
		const w = world(ok, new Map(), h);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		expect<string | undefined>(h.entries.get(`${ROOT}/claude.json`)?.kind).toBe(
			"file",
		);
		expect<boolean>(
			[...h.written.keys()].every((p) => p.startsWith(`${ROOT}/`)),
		).toBe(true);
	});

	for (const [harness, path] of [
		["claude", `${ROOT}/bin`],
		["claude", `${CONTEXT.home}/.local/bin`],
		["claude", `${CONTEXT.home}/.bun`],
		["claude", `${CONTEXT.home}/.claude`],
		["claude", `${CONTEXT.home}/.local/share/claude`],
		["claude", `${CONTEXT.checkout}/src`],
		["claude", `${CONTEXT.checkout}/tsconfig.json`],
	] as const) {
		test(`${harness}: a link at the mount source ${path} refuses every bwrap start; the preflight stops the run before any session`, async () => {
			const h = host();
			h.entries.set(path, LINK);
			const w = world(ok, new Map(), h);
			const report = await runAll(
				plan("--harness", harness),
				w.deps,
				w.options,
			);
			expect<number>(w.calls.length).toBe(0);
			expect<string>(report.stop).toBe("preflight");
			expect<number>(failures(w).length).toBe(0);
			expect<number>(records(w).length).toBe(0);
			expect<string>(report.lines.join("\n")).toContain(path);
		});

		test(`${harness}: a link at the mount source ${path} that appears after the preflight refuses every session start; two refused sessions stop the run`, async () => {
			const h = host();
			const w = world(
				(call) => {
					if (isStatus(call.command)) h.entries.set(path, LINK);
					return ok(call);
				},
				new Map(),
				h,
			);
			const report = await runAll(
				plan("--harness", harness),
				w.deps,
				w.options,
			);
			// the version call and the preflight status call only
			expect<number>(w.calls.length).toBe(2);
			expect<string>(report.stop).toBe("failures");
			expect<number>(failures(w).length).toBe(2);
			expect<number>(records(w).length).toBe(0);
			expect<string>(report.lines.join("\n")).toContain(path);
		});
	}

	for (const path of [
		`${ROOT}/bin`,
		`${CONTEXT.home}/.gemini`,
		"/etc/dbus-1",
		`${CONTEXT.checkout}/src`,
	]) {
		test(`agy: a link at the mount source ${path} refuses the preflight; nothing starts`, async () => {
			const h = host();
			h.entries.set(path, LINK);
			const w = world(ok, new Map(), h);
			const report = await runAll(plan("--harness", "agy"), w.deps, w.options);
			expect<number>(w.calls.length).toBe(0);
			expect<string>(report.stop).toBe("preflight");
			expect<string>(report.lines.join("\n")).toContain(path);
		});

		test(`agy: a link at the mount source ${path} that appears after the preflight refuses the login check; no session starts`, async () => {
			const h = host();
			const w = world(
				(call) => {
					if (isStatus(call.command)) h.entries.set(path, LINK);
					return ok(call);
				},
				new Map(),
				h,
			);
			const report = await runAll(plan("--harness", "agy"), w.deps, w.options);
			expect<number>(w.calls.length).toBe(2);
			expect<string>(report.stop).toBe("refused");
			expect<string>(report.lines.join("\n")).toContain(path);
		});
	}

	test("a link planted at a session's work directory refuses that session only", async () => {
		const h = host();
		h.linkPrefixes.push(`${ROOT}/work/claude-grid-table-0-`);
		const w = world(ok, new Map(), h);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		expect<unknown>(failures(w).map((r) => r.caseId)).toEqual(["grid-table"]);
		expect<number>(records(w).length).toBe(69);
	});

	test("a link that appears between two turns of a late session refuses the next turn", async () => {
		const h = host();
		const w = world(
			(call, n) => {
				if (n === 4) h.entries.set(`${CONTEXT.home}/.bun`, LINK);
				return ok(call);
			},
			new Map(),
			h,
		);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(w.calls.length).toBe(1 + 1 + 4);
		expect<unknown>(failures(w).map((r) => r.caseId)).toEqual([
			"quill-late",
			"grid-table",
		]);
		expect<string>(report.stop).toBe("failures");
	});

	test("a source that resolves to the owner's runtime directory is refused (the realpath step)", async () => {
		const h = host();
		h.resolved.set(`${CONTEXT.home}/.bun`, "/run/user/1001");
		const w = world(ok, new Map(), h);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(w.calls.length).toBe(0);
		expect<string>(report.stop).toBe("preflight");
		expect<string>(report.lines.join("\n")).toContain("/run/user");
	});

	test("a source that comes to resolve to the owner's runtime directory after the preflight refuses the sessions", async () => {
		const h = host();
		const w = world(
			(call) => {
				if (isStatus(call.command)) {
					h.resolved.set(`${CONTEXT.home}/.bun`, "/run/user/1001");
				}
				return ok(call);
			},
			new Map(),
			h,
		);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<number>(w.calls.length).toBe(2);
		expect<string>(report.stop).toBe("failures");
		expect<string>(report.lines.join("\n")).toContain("/run/user");
	});

	test("a keyring directory that resolves into the owner's runtime directory is refused", async () => {
		const h = host();
		h.resolved.set("/home/tester/keys", "/run/user/1001/keys");
		const w = world(ok, new Map(), h);
		const report = await runAll(
			plan("--harness", "agy", "--keyring-dir", "/home/tester/keys"),
			w.deps,
			w.options,
		);
		expect<string>(report.stop).toBe("refused");
		expect<number>(w.calls.length).toBe(0);
	});
});

describe("runAll, the scratch root (fix round 1, IMPORTANT 1 (d) and 2)", () => {
	const roots: [string, PathInfo | undefined][] = [
		["a link", LINK],
		["group and other bits", { kind: "dir", uid: 1001, mode: 0o40755 }],
		["another owner", { kind: "dir", uid: 1002, mode: DIR_MODE }],
		["a file", { kind: "file", uid: 1001, mode: 0o100600 }],
	];
	for (const [label, info] of roots) {
		test(`an existing scratch root that is ${label} is refused; nothing starts and nothing is written`, async () => {
			const h = host();
			if (info !== undefined) h.entries.set(ROOT, info);
			const w = world(ok, new Map(), h);
			const report = await runAll(plan(), w.deps, w.options);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
			expect<boolean>(w.scratch.every((s) => s === `ensure ${ROOT} 700`)).toBe(
				true,
			);
			expect<number>(h.written.size).toBe(0);
		});
	}

	test("a new scratch root is created with mode 0700 and passes", async () => {
		const h = host();
		const w = world(ok, new Map(), h);
		await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string | undefined>(w.scratch[0]).toBe(`ensure ${ROOT} 700`);
		expect<number | undefined>(h.entries.get(ROOT)?.mode).toBe(0o40700);
	});

	test("a scratch root whose parent resolves elsewhere is refused before it is created", async () => {
		const h = host();
		h.resolved.set("/tmp", "/private/tmp");
		const w = world(ok, new Map(), h);
		const report = await runAll(plan(), w.deps, w.options);
		expect<string>(report.stop).toBe("refused");
		expect<number>(w.scratch.length).toBe(0);
	});

	for (const root of [
		"/run",
		"/var/run/user/1001/x",
		"/run/dbus/x",
		"/tmp",
		"/",
		`${CONTEXT.checkout}/scratch`,
		"/home/tester",
	]) {
		test(`--scratch-root ${root} is refused before anything is created`, async () => {
			const w = world(ok, new Map(), host(root));
			const p = planRuns(
				parseRunArguments([
					"--scratch-root",
					root,
					"--keyring-dir",
					"/home/tester/keys",
				]) as RunArguments,
				CONTEXT,
			);
			const report = await runAll(p, w.deps, w.options);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
			expect<number>(w.scratch.length).toBe(0);
		});
	}

	for (const keyring of [
		"/var/run/user/1001",
		"/run",
		"/tmp",
		ROOT,
		`${ROOT}/work/k`,
	]) {
		test(`--keyring-dir ${keyring} is refused for agy before anything is created`, async () => {
			const w = world();
			const report = await runAll(
				plan("--harness", "agy", "--keyring-dir", keyring),
				w.deps,
				w.options,
			);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
			expect<number>(w.scratch.length).toBe(0);
		});
	}

	for (const results of [
		`${ROOT}/work/r.jsonl`,
		`${ROOT}/agy-brain/r.jsonl`,
		`${ROOT}/claude/r.jsonl`,
		`${ROOT}/bin/r.jsonl`,
		`${ROOT}/agy-keyring/r.jsonl`,
	]) {
		test(`--results ${results} (inside something a sandbox can reach) is refused`, async () => {
			const w = world();
			const report = await runAll(
				plan("--results", results),
				w.deps,
				w.options,
			);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
		});
	}

	test("the login step refuses a tampered scratch root and starts nothing", async () => {
		const h = host();
		h.entries.set(ROOT, LINK);
		const w = world(ok, new Map(), h);
		const out = await main(
			["--scratch-root", ROOT, "--login", "agy", "--yes"],
			w.context,
		);
		expect<number>(out.exit).toBe(1);
		expect<number>(w.interactive.length).toBe(0);
		expect<string>(out.stdout).toContain("refused");
	});
});

describe("the real file seams, in temporary directories only (fix round 1, IMPORTANT 1 (c))", () => {
	const base = mkdtempSync(join(tmpdir(), "dogfood-run-real-"));
	afterAll(() => {
		rmSync(base, { recursive: true, force: true });
	});

	function layout(name: string): {
		root: string;
		outside: string;
		victim: string;
	} {
		const dir = join(base, name);
		mkdirSync(dir);
		const root = join(dir, "scratch");
		const outside = join(dir, "outside");
		mkdirSync(root, { mode: 0o700 });
		mkdirSync(outside);
		const victim = join(outside, "victim");
		writeFileSync(victim, "owner data\n", { mode: 0o600 });
		return { root, outside, victim };
	}

	function untouched(victim: string, outside: string): void {
		expect<string>(readFileSync(victim, "utf8")).toBe("owner data\n");
		expect<number>(statSync(victim).mode & 0o777).toBe(0o600);
		expect<string[]>(readdirSync(outside)).toEqual(["victim"]);
	}

	test("lstat, realpath and uid report what is on disk, links included", () => {
		const { root, victim } = layout("probe");
		const seam = realScratch();
		const link = join(root, "link");
		symlinkSync(victim, link);
		expect<string | undefined>(seam.lstat(root)?.kind).toBe("dir");
		expect<string | undefined>(seam.lstat(victim)?.kind).toBe("file");
		expect<string | undefined>(seam.lstat(link)?.kind).toBe("symlink");
		expect<PathInfo | undefined>(seam.lstat(join(root, "absent"))).toBe(
			undefined,
		);
		expect<string | undefined>(seam.realpath(link)).toBe(realpathSync(victim));
		expect<string | undefined>(seam.realpath(join(root, "absent"))).toBe(
			undefined,
		);
		expect<number>(seam.uid()).toBe(process.getuid?.() ?? -1);
		expect<number>((seam.lstat(root)?.mode ?? 0) & 0o777).toBe(0o700);
	});

	test("ensureDir and freshDir refuse a planted link; writeFile replaces one; nothing outside changes", () => {
		const { root, outside, victim } = layout("writers");
		const seam = realScratch();
		symlinkSync(outside, join(root, "claude"));
		expect(() => seam.ensureDir(join(root, "claude"), 0o700)).toThrow();
		expect(() => seam.freshDir(join(root, "claude"), 0o700)).toThrow();
		symlinkSync(victim, join(root, "claude.json"));
		seam.writeFile(join(root, "claude.json"), "{}", 0o600);
		expect<boolean>(lstatSync(join(root, "claude.json")).isFile()).toBe(true);
		symlinkSync(victim, join(root, "gridfmt-link"));
		seam.writeShims(join(root, "bin"));
		untouched(victim, outside);
	});

	test("append and readLines refuse a results file that is a link, and leave its target alone", () => {
		const { root, outside, victim } = layout("results");
		const files = realFileDeps();
		const results = join(root, "results.jsonl");
		expect<string[]>(files.readLines(results)).toEqual([]);
		files.append(results, '{"a":1}');
		files.append(results, '{"a":2}');
		expect<string[]>(files.readLines(results)).toEqual(['{"a":1}', '{"a":2}']);
		expect<number>(statSync(results).mode & 0o777).toBe(0o600);
		const linked = join(root, "linked.jsonl");
		symlinkSync(victim, linked);
		expect(() => files.append(linked, '{"forged":true}')).toThrow();
		expect(() => files.readLines(linked)).toThrow();
		untouched(victim, outside);
	});

	test("a whole run against the real seams on this machine passes the host checks, and a planted <bin>/gridfmt link changes nothing outside", async () => {
		const { root, outside, victim } = layout("whole");
		const dir = dirname(root);
		const home = join(dir, "home");
		const checkout = join(dir, "checkout");
		for (const sub of [
			".local/bin",
			".bun",
			".claude/rules",
			".local/share/claude",
		]) {
			mkdirSync(join(home, sub), { recursive: true });
		}
		mkdirSync(join(checkout, "src"), { recursive: true });
		writeFileSync(join(checkout, "tsconfig.json"), "{}");
		mkdirSync(join(root, "bin"), { mode: 0o700 });
		symlinkSync(victim, join(root, "bin", SHIM_NAMES.truncating));
		const realRoot = realpathSync(root);
		const p = planRuns(
			parseRunArguments([
				"--scratch-root",
				realRoot,
				"--harness",
				"claude",
			]) as RunArguments,
			{
				home: realpathSync(home),
				checkout: realpathSync(checkout),
				ids: realIds(),
			},
		);
		const w = world();
		const deps: RunDeps = { ...w.deps, ...realFileDeps() };
		const report = await runAll(p, deps, {
			uuid: w.options.uuid,
			scratch: realScratch(),
		});
		expect<string>(report.stop).toBe("none");
		expect<number>(report.recorded).toBe(70);
		expect<number>(w.calls.length).toBe(1 + 1 + 60 + 10 * LATE_TURNS);
		untouched(victim, outside);
		expect<boolean>(
			lstatSync(join(root, "bin", SHIM_NAMES.truncating)).isFile(),
		).toBe(true);
		expect<number>(readdirSync(join(root, "work")).length).toBe(72);
	});
});

describe("the host tools and the network isolation (fix round 2, facts F17)", () => {
	test("the plan names the isolation: a private network namespace through pasta, and what it still lets through", () => {
		const text = printPlan(plan(), NO_LISTING);
		expect<string>(text).toContain(
			"network: a private network namespace through pasta (pasta --config-net -t none -u none -T none -U 53 --no-map-gw): no port forwarding either way, no host loopback, no host abstract sockets such as the X server (facts F17 and its addendum); outbound connections are not restricted, and services on the host that listen on all interfaces can still be reachable through a host address that is not copied into the sandbox, for example a container bridge address",
		);
		expect<string>(text).not.toContain("refused");
	});

	for (const tool of ["pasta", "bwrap"]) {
		for (const extra of [[], ["--yes"], ["--login", "agy", "--yes"]]) {
			test(`without ${tool} on the host, ${["main", ...extra].join(" ")} prints which is missing, exits 1 and starts nothing`, async () => {
				const h = host();
				h.missing.push(tool);
				const w = world(ok, new Map(), h);
				const out = await main(["--scratch-root", ROOT, ...extra], w.context);
				expect<number>(out.exit).toBe(1);
				expect<string>(out.stdout).toContain(
					`refused: not found on the host: ${tool}`,
				);
				expect<number>(w.calls.length).toBe(0);
				expect<number>(w.interactive.length).toBe(0);
				expect<number>(w.scratch.length).toBe(0);
			});
		}
	}

	test("runAll itself refuses a plan whose tools are missing", async () => {
		const w = world();
		const p = planRuns(args(), { ...CONTEXT, missingTools: ["pasta"] });
		const report = await runAll(p, w.deps, w.options);
		expect<string>(report.stop).toBe("refused");
		expect<number>(w.calls.length).toBe(0);
		expect<number>(w.scratch.length).toBe(0);
	});
});

describe("the results and failures files before the first paid session (fix round 2, Minor)", () => {
	test("a results parent inside the scratch root is created no-follow before anything starts", async () => {
		const w = world();
		await runAll(
			plan("--harness", "claude", "--results", `${ROOT}/runs/one/r.jsonl`),
			w.deps,
			w.options,
		);
		const ensured = w.scratch.filter((s) => s.startsWith("ensure "));
		expect<boolean>(ensured.includes(`ensure ${ROOT}/runs 700`)).toBe(true);
		expect<boolean>(ensured.includes(`ensure ${ROOT}/runs/one 700`)).toBe(true);
		const firstSpawnScratch = w.scratch.indexOf(`ensure ${ROOT}/runs/one 700`);
		expect<boolean>(
			firstSpawnScratch < w.scratch.findIndex((s) => s.startsWith("fresh ")),
		).toBe(true);
	});

	test("a results parent outside the scratch root that does not exist is refused before anything starts", async () => {
		const h = host();
		h.resolved.set("/srv/missing", undefined);
		const w = world(ok, new Map(), h);
		const report = await runAll(
			plan("--results", "/srv/missing/r.jsonl"),
			w.deps,
			w.options,
		);
		expect<string>(report.stop).toBe("refused");
		expect<number>(w.calls.length).toBe(0);
	});

	test("a results parent that resolves elsewhere is refused", async () => {
		const h = host();
		h.resolved.set("/srv/linked", "/srv/real");
		const w = world(ok, new Map(), h);
		const report = await runAll(
			plan("--results", "/srv/linked/r.jsonl"),
			w.deps,
			w.options,
		);
		expect<string>(report.stop).toBe("refused");
		expect<number>(w.calls.length).toBe(0);
	});

	test("a results or failures file that is a link is refused before anything starts", async () => {
		for (const file of [RESULTS, FAILURES]) {
			const h = host();
			h.entries.set(ROOT, { kind: "dir", uid: 1001, mode: DIR_MODE });
			h.entries.set(file, LINK);
			const w = world(ok, new Map(), h);
			const report = await runAll(plan(), w.deps, w.options);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
		}
	});

	test("a results file inside any mount source is refused (the list comes from mountSources)", async () => {
		for (const results of [
			`${CONTEXT.home}/.bun/r.jsonl`,
			`${CONTEXT.checkout}/src/r.jsonl`,
			`${CONTEXT.home}/.local/bin/r.jsonl`,
			"/usr/r.jsonl",
		]) {
			const w = world();
			const report = await runAll(
				plan("--results", results),
				w.deps,
				w.options,
			);
			expect<string>(report.stop).toBe("refused");
			expect<number>(w.calls.length).toBe(0);
		}
	});
});

describe("the keyring directory's contents (fix round 2, Minor)", () => {
	const KEYS = "/home/tester/keys";
	for (const [label, listing, refused] of [
		["empty", [], false],
		[
			"only login.keyring and user.keystore",
			["login.keyring", "user.keystore"],
			false,
		],
		["only login.keyring", ["login.keyring"], false],
		["another file (for example ~/.ssh)", ["id_ed25519", "known_hosts"], true],
		[
			"the keyring files plus another",
			["login.keyring", "user.keystore", "config"],
			true,
		],
	] as const) {
		test(`an existing keyring directory that holds ${label} is ${refused ? "refused" : "accepted"}`, async () => {
			const h = host();
			h.listings.set(KEYS, [...listing]);
			const w = world(ok, new Map(), h);
			const report = await runAll(
				plan("--harness", "agy", "--keyring-dir", KEYS),
				w.deps,
				w.options,
			);
			expect<string>(report.stop).toBe(refused ? "refused" : "none");
			if (refused) {
				expect<number>(w.calls.length).toBe(0);
				expect<string>(report.lines.join("\n")).not.toContain("id_ed25519");
			}
		});
	}
});

type FakeChild = {
	pid: number;
	finish(code: number | null, stdout?: string): void;
};

function fakeProcesses(): {
	seam: ProcessSeam;
	killed: number[];
	timers: { ms: number; fire(): void; cancelled: boolean }[];
	children: FakeChild[];
	started: { command: string[]; interactive: boolean }[];
} {
	const killed: number[] = [];
	const timers: { ms: number; fire(): void; cancelled: boolean }[] = [];
	const children: FakeChild[] = [];
	const started: { command: string[]; interactive: boolean }[] = [];
	let next = 4000;
	const seam: ProcessSeam = {
		start(command, options) {
			started.push({ command: [...command], interactive: options.interactive });
			const pid = ++next;
			let resolveOut: (out: string) => void = () => {};
			let resolveExit: (code: number | null) => void = () => {};
			const stdout = new Promise<string>((r) => {
				resolveOut = r;
			});
			const exited = new Promise<number | null>((r) => {
				resolveExit = r;
			});
			let done = false;
			children.push({
				pid,
				finish(code, out = "") {
					if (done) return;
					done = true;
					resolveOut(out);
					resolveExit(code);
				},
			});
			return { pid, stdout, exited };
		},
		killGroup(pid) {
			killed.push(pid);
			const child = children.find((c) => c.pid === pid);
			child?.finish(null);
		},
		setTimer(ms, fire) {
			const timer = { ms, fire, cancelled: false };
			timers.push(timer);
			return () => {
				timer.cancelled = true;
			};
		},
	};
	return { seam, killed, timers, children, started };
}

describe("spawnInGroup, one process group per sandbox (fix round 2, facts F17)", () => {
	test("a timeout kills the whole group (the leader's pid as -pgid), and the result says timed out", async () => {
		const f = fakeProcesses();
		const pending = spawnInGroup(f.seam, ["pasta", "--config-net", "--", "x"], {
			cwd: "/w",
			env: { PATH: "/usr/bin:/bin" },
			timeoutMs: 1234,
		});
		expect<number>(f.timers.length).toBe(1);
		expect<number | undefined>(f.timers[0]?.ms).toBe(1234);
		f.timers[0]?.fire();
		const result = await pending;
		expect<unknown>(result).toEqual({ exit: null, stdout: "", timedOut: true });
		expect<number>(
			f.killed.filter((pid) => pid === f.children[0]?.pid).length >= 1 ? 1 : 0,
		).toBe(1);
		expect<boolean | undefined>(f.started[0]?.interactive).toBe(false);
	});

	test("a normal exit cancels the timer and still sweeps the group once", async () => {
		const f = fakeProcesses();
		const pending = spawnInGroup(f.seam, ["x"], {
			cwd: "/w",
			env: {},
			timeoutMs: 1000,
		});
		f.children[0]?.finish(0, "out");
		const result = await pending;
		expect<unknown>(result).toEqual({
			exit: 0,
			stdout: "out",
			timedOut: false,
		});
		expect<boolean | undefined>(f.timers[0]?.cancelled).toBe(true);
		expect<number[]>(f.killed).toEqual([f.children[0]?.pid ?? -1]);
	});

	test("the interactive login runs in its own group too and is swept when it ends", async () => {
		const f = fakeProcesses();
		const pending = interactiveInGroup(f.seam, ["pasta"], {
			cwd: "/w",
			env: {},
		});
		f.children[0]?.finish(0);
		expect<number | null>(await pending).toBe(0);
		expect<boolean | undefined>(f.started[0]?.interactive).toBe(true);
		expect<number[]>(f.killed).toEqual([f.children[0]?.pid ?? -1]);
	});
});

function groupMembers(pgid: number): string {
	const out = spawnSync("ps", ["-o", "pid=", "-g", String(pgid)], {
		encoding: "utf8",
	});
	return (out.stdout ?? "").trim();
}

describe("the real process seam, with a harmless sleep only (no pasta, no bwrap)", () => {
	const dir = mkdtempSync(join(tmpdir(), "dogfood-group-"));
	afterAll(() => {
		rmSync(dir, { recursive: true, force: true });
	});

	test("a timed-out child and its background child are gone after the group kill", async () => {
		const processes = realProcesses();
		let leader = 0;
		const seam: ProcessSeam = {
			...processes,
			start(command, options) {
				const child = processes.start(command, options);
				leader = child.pid;
				return child;
			},
		};
		const result = await spawnInGroup(
			seam,
			["/bin/sh", "-c", "sleep 307 & sleep 307"],
			{
				cwd: dir,
				env: { PATH: "/usr/bin:/bin" },
				timeoutMs: 300,
			},
		);
		expect<boolean>(result.timedOut).toBe(true);
		expect<number | null>(result.exit).toBe(null);
		expect<boolean>(leader > 0).toBe(true);
		await Bun.sleep(100);
		expect<string>(groupMembers(leader)).toBe("");
	});

	test("the child leads its own process group and session", async () => {
		const processes = realProcesses();
		const child = processes.start(["/bin/sh", "-c", "sleep 307"], {
			cwd: dir,
			env: { PATH: "/usr/bin:/bin" },
			interactive: false,
		});
		await Bun.sleep(100);
		const info = spawnSync(
			"ps",
			["-o", "pgid=,sid=", "-p", String(child.pid)],
			{ encoding: "utf8" },
		);
		expect<string[]>((info.stdout ?? "").trim().split(/\s+/)).toEqual([
			String(child.pid),
			String(child.pid),
		]);
		processes.killAll();
		await child.exited;
		await Bun.sleep(100);
		expect<string>(groupMembers(child.pid)).toBe("");
	});

	test("killAll reaches a group whose leader already exited while a descendant holds the output open (capstone CA-1)", async () => {
		const processes = realProcesses();
		let leader = 0;
		const seam: ProcessSeam = {
			...processes,
			start(command, options) {
				const child = processes.start(command, options);
				leader = child.pid;
				return child;
			},
		};
		// The leader exits at once; the background sleep keeps the pipe open, so the spawn is
		// still pending when a signal handler's killAll runs.
		const pending = spawnInGroup(seam, ["/bin/sh", "-c", "sleep 311 &"], {
			cwd: dir,
			env: { PATH: "/usr/bin:/bin" },
			timeoutMs: 4000,
		});
		try {
			await Bun.sleep(300);
			expect<boolean>(leader > 0).toBe(true);
			expect<boolean>(groupMembers(leader).length > 0).toBe(true);
			processes.killAll();
			await Bun.sleep(200);
			expect<string>(groupMembers(leader)).toBe("");
			const result = await pending;
			expect<boolean>(result.timedOut).toBe(false);
		} finally {
			try {
				process.kill(-leader, "SIGKILL");
			} catch {
				// already gone
			}
			await pending.catch(() => undefined);
		}
	}, 10000);

	test("a group is released from the live set only after spawnInGroup swept it", async () => {
		const processes = realProcesses();
		const result = await spawnInGroup(processes, ["/bin/sh", "-c", "exit 0"], {
			cwd: dir,
			env: { PATH: "/usr/bin:/bin" },
			timeoutMs: 4000,
		});
		expect<number | null>(result.exit).toBe(0);
		expect<number>(processes.liveCount()).toBe(0);
	});

	test("killAll (the SIGINT and SIGTERM handler) kills every live group", async () => {
		const processes = realProcesses();
		const a = processes.start(["/bin/sh", "-c", "sleep 307 & sleep 307"], {
			cwd: dir,
			env: {},
			interactive: false,
		});
		const b = processes.start(["/bin/sh", "-c", "sleep 307"], {
			cwd: dir,
			env: {},
			interactive: false,
		});
		await Bun.sleep(150);
		processes.killAll();
		expect<unknown>([await a.exited, await b.exited]).toEqual([null, null]);
		await Bun.sleep(100);
		expect<string>(groupMembers(a.pid)).toBe("");
		expect<string>(groupMembers(b.pid)).toBe("");
	});
});

describe("the runner's signal handlers (fix round 3, facts F17 addendum)", () => {
	const EXPECTED: readonly (readonly [string, number])[] = [
		["SIGINT", 130],
		["SIGTERM", 143],
		["SIGHUP", 129],
		["SIGQUIT", 131],
	];

	test("SIGINT, SIGTERM, SIGHUP and SIGQUIT each kill every live group, then exit 128 + the signal number", () => {
		const handlers = new Map<string, () => void>();
		let kills = 0;
		const exits: number[] = [];
		installSignalKills(
			{
				killAll() {
					kills++;
				},
			},
			(signal, handler) => {
				handlers.set(signal, handler);
			},
			(code) => {
				exits.push(code);
			},
		);
		expect<string[]>([...handlers.keys()].sort()).toEqual(
			EXPECTED.map(([signal]) => signal).sort(),
		);
		for (const [signal, code] of EXPECTED) {
			const before = kills;
			handlers.get(signal)?.();
			expect<number>(kills).toBe(before + 1);
			expect<number | undefined>(exits.at(-1)).toBe(code);
		}
	});

	test("with real groups (a harmless sleep), every signal's handler leaves no group alive", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dogfood-signal-"));
		try {
			for (const [signal] of EXPECTED) {
				const processes = realProcesses();
				const handlers = new Map<string, () => void>();
				installSignalKills(
					processes,
					(name, handler) => {
						handlers.set(name, handler);
					},
					() => {},
				);
				const child = processes.start(
					["/bin/sh", "-c", "sleep 307 & sleep 307"],
					{
						cwd: dir,
						env: { PATH: "/usr/bin:/bin" },
						interactive: false,
					},
				);
				await Bun.sleep(100);
				handlers.get(signal)?.();
				expect<number | null>(await child.exited).toBe(null);
				await Bun.sleep(100);
				expect<string>(groupMembers(child.pid)).toBe("");
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the login step's own session (fix round 3, Minor)", () => {
	test("an interactive start also leads its own process group and session (pgid = sid = pid)", async () => {
		const dir = mkdtempSync(join(tmpdir(), "dogfood-login-"));
		const processes = realProcesses();
		// The child exits by itself within seconds, and is killed by pid as well as by group in
		// `finally`, so a regression (no own session, so the group kill misses it) fails fast
		// instead of hanging on `exited`.
		const child = processes.start(["/bin/sh", "-c", "sleep 30"], {
			cwd: dir,
			env: { PATH: "/usr/bin:/bin" },
			interactive: true,
		});
		try {
			await Bun.sleep(100);
			const info = spawnSync(
				"ps",
				["-o", "pgid=,sid=", "-p", String(child.pid)],
				{
					encoding: "utf8",
				},
			);
			expect<string[]>((info.stdout ?? "").trim().split(/\s+/)).toEqual([
				String(child.pid),
				String(child.pid),
			]);
			processes.killAll();
			await child.exited;
			await Bun.sleep(100);
			expect<string>(groupMembers(child.pid)).toBe("");
		} finally {
			try {
				process.kill(child.pid, "SIGKILL");
			} catch {
				// already gone
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the plan states the limits it cannot enforce (fix round 3, Minor)", () => {
	test("the timeout kills the whole process group, the login step has no timeout, and a SIGKILL of the runner is a residual risk", () => {
		const text = printPlan(plan(), NO_LISTING);
		expect<string>(text).toContain(
			"on expiry the whole process group (pasta, bwrap and everything inside) is killed",
		);
		expect<string>(text).not.toContain("the outer bwrap is killed");
		const login = printPlan(plan("--harness", "agy"), NO_LISTING);
		expect<string>(login).toContain(
			"the login step has no timeout while the owner is at the terminal",
		);
		expect<string>(text).toContain(
			"a SIGKILL of the runner itself cannot be handled: the sandbox then runs until the harness ends (Claude by --max-turns, agy by --print-timeout 540s); no mechanism found (facts F17 addendum)",
		);
	});
});

describe("the plan lists what each overlay exposes, by name only (final fix wave B1)", () => {
	const HOME = CONTEXT.home;

	test("per harness the top-level names of each overlay source, sorted, the masked ones marked, then the warning", () => {
		const h = host();
		h.overlays.set(`${HOME}/.claude`, [
			"settings.json",
			"projects",
			"history.jsonl",
			"todos",
		]);
		h.overlays.set(`${HOME}/.gemini`, [
			"config",
			"antigravity-cli",
			"oauth_creds.json",
		]);
		h.overlays.set(`${HOME}/.gemini/antigravity-cli`, [
			"conversations",
			"brain",
			"settings.json",
		]);
		const w = world(ok, new Map(), h);
		const text = printPlan(plan(), w.deps);
		const lines = text.split("\n");
		const at = lines.indexOf(
			`claude sandbox sees in ${HOME}/.claude (names only): history.jsonl, projects (masked), settings.json, todos`,
		);
		expect<number>(at >= 0 ? 1 : 0).toBe(1);
		expect<string[]>(lines.slice(at, at + 4)).toEqual([
			`claude sandbox sees in ${HOME}/.claude (names only): history.jsonl, projects (masked), settings.json, todos`,
			`agy sandbox sees in ${HOME}/.gemini (names only): antigravity-cli, config, oauth_creds.json`,
			`agy sandbox sees in ${HOME}/.gemini/antigravity-cli (names only): brain (masked), conversations (masked), settings.json`,
			"warning: every name above that is not masked is readable by the agent in the sandbox (and by the owner's hooks that run there), including other tools' data and credentials; masked means replaced by a scratch directory of this run. Read this listing before --yes",
		]);
	});

	test("a directory that lists nothing says so", () => {
		const text = printPlan(plan("--harness", "claude"), NO_LISTING);
		expect<string>(text).toContain(
			`claude sandbox sees in ${HOME}/.claude (names only): nothing listed (empty, missing or not readable)`,
		);
		expect<string>(text).not.toContain("agy sandbox sees");
	});

	test("with the real listDir the plan holds the names and never a file's content, a nested name or a raw control character", () => {
		const base = mkdtempSync(join(tmpdir(), "dogfood-listing-"));
		try {
			const home = realpathSync(base);
			const words = "plain words planted only inside the history file";
			mkdirSync(join(home, ".claude", "projects", "-work"), {
				recursive: true,
			});
			writeFileSync(join(home, ".claude", "history.jsonl"), `${words}\n`);
			writeFileSync(
				join(home, ".claude", "projects", "-work", "nested-session.jsonl"),
				`${words}\n`,
			);
			const lineFeed = String.fromCharCode(10);
			writeFileSync(join(home, ".claude", `evil${lineFeed}name`), words);
			mkdirSync(join(home, ".gemini", "antigravity-cli", "brain"), {
				recursive: true,
			});
			writeFileSync(join(home, ".gemini", "antigravity-cli", "token"), words);
			const p = planRuns(args(), { home, checkout: "/srv/checkout" });
			const text = printPlan(p, { listDir: realListDir });
			expect<string>(text).toContain("history.jsonl");
			expect<string>(text).toContain("projects (masked)");
			expect<string>(text).toContain("brain (masked)");
			expect<string>(text).toContain("token");
			expect<boolean>(text.includes(words)).toBe(false);
			expect<boolean>(text.includes("nested-session")).toBe(false);
			expect<boolean>(text.includes(`evil${lineFeed}name`)).toBe(false);
			const backslash = String.fromCharCode(92);
			expect<string>(text).toContain(`"evil${backslash}u{a}name"`);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});

	test("realListDir and realReadFile on a temporary directory: names only, no link followed, nothing for a missing path", () => {
		const base = mkdtempSync(join(tmpdir(), "dogfood-readers-"));
		try {
			writeFileSync(join(base, "rule.md"), "the rule\n");
			symlinkSync(join(base, "rule.md"), join(base, "linked.md"));
			mkdirSync(join(base, "sub"));
			expect<string[]>(realListDir(base).sort()).toEqual([
				"linked.md",
				"rule.md",
				"sub",
			]);
			expect<string[]>(realListDir(join(base, "absent"))).toEqual([]);
			expect<string | undefined>(realReadFile(join(base, "rule.md"))).toBe(
				"the rule\n",
			);
			expect<string | undefined>(realReadFile(join(base, "linked.md"))).toBe(
				undefined,
			);
			expect<string | undefined>(realReadFile(join(base, "absent"))).toBe(
				undefined,
			);
			expect<string | undefined>(realReadFile(join(base, "sub"))).toBe(
				undefined,
			);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("the preflight before any paid session (final fix wave B3)", () => {
	const HOME = CONTEXT.home;
	const CLAUDE_RULE = `${HOME}/.claude/rules/aimailbox.md`;
	const AGY_RULE = `${HOME}/.gemini/config/rules/aimailbox.md`;

	/** The calls that are sessions or the paid login check. */
	const paid = (calls: Call[]): Call[] =>
		calls.filter((c) => !isVersion(c.command) && !isStatus(c.command));

	test("after the version calls, one aimailbox status per harness inside its own sandbox, then the run goes on", async () => {
		const w = world();
		const report = await runAll(plan(), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		expect<boolean>(isVersion(w.calls[0]?.command ?? [])).toBe(true);
		expect<boolean>(isVersion(w.calls[1]?.command ?? [])).toBe(true);
		const claude = w.calls[2]?.command ?? [];
		const agy = w.calls[3]?.command ?? [];
		for (const command of [claude, agy]) {
			expect<boolean>(isStatus(command)).toBe(true);
			expect<unknown>(command.slice(0, SANDBOX_HEAD.length)).toEqual(
				SANDBOX_HEAD,
			);
			expect<unknown>(command.slice(-3)).toEqual(["--", "aimailbox", "status"]);
			expect<boolean>(command.includes(LOGIN_PROMPT)).toBe(false);
		}
		expect<boolean>(claude.includes(`${HOME}/.claude`)).toBe(true);
		expect<boolean>(claude.includes(`${HOME}/.gemini`)).toBe(false);
		expect<boolean>(agy.includes(`${HOME}/.gemini`)).toBe(true);
		expect<boolean>(agy.includes("/etc/dbus-1")).toBe(true);
		expect<number>(w.calls[2]?.timeoutMs ?? 0).toBe(plan().versionTimeoutMs);
		expect<boolean>(isProbe(w.calls[4]?.command ?? [])).toBe(false);
		expect<number>(records(w).length).toBe(140);
	});

	test("only the harnesses with sessions to run are checked", async () => {
		const h = host();
		h.ruleFiles.set(AGY_RULE, undefined);
		const w = world(ok, new Map(), h);
		const report = await runAll(plan("--harness", "claude"), w.deps, w.options);
		expect<string>(report.stop).toBe("none");
		expect<number>(w.calls.filter((c) => isStatus(c.command)).length).toBe(1);
	});

	const FIX_SETUP = "run aimailbox setup";
	type Failure = {
		name: string;
		harness: "claude" | "agy" | "both";
		prepare(h: Host): void;
		reply?: (call: Call) => Reply | undefined;
		says: string[];
		statusCalls: number;
	};
	const cases_: Failure[] = [
		{
			name: "the Claude Code rule file is missing",
			harness: "both",
			prepare: (h) => h.ruleFiles.set(CLAUDE_RULE, undefined),
			says: [
				`the Claude Code rule file ${CLAUDE_RULE} is missing or not readable`,
				FIX_SETUP,
				"never CLAUDE_CONFIG_DIR",
			],
			statusCalls: 0,
		},
		{
			name: "the Claude Code rule file is someone else's",
			harness: "claude",
			prepare: (h) => h.ruleFiles.set(CLAUDE_RULE, "# my own rule\n"),
			says: [
				`the Claude Code rule file ${CLAUDE_RULE} is not the one setup writes`,
				FIX_SETUP,
			],
			statusCalls: 0,
		},
		{
			name: "the Claude Code rule path holds the Antigravity text",
			harness: "claude",
			prepare: (h) => h.ruleFiles.set(CLAUDE_RULE, agyRuleText()),
			says: [`${CLAUDE_RULE} is not the one setup writes`],
			statusCalls: 0,
		},
		{
			name: "the Antigravity rule file is missing",
			harness: "agy",
			prepare: (h) => h.ruleFiles.set(AGY_RULE, undefined),
			says: [
				`the Antigravity rule file ${AGY_RULE} is missing or not readable`,
				FIX_SETUP,
			],
			statusCalls: 0,
		},
		{
			name: "the Antigravity rule path holds the Claude Code text",
			harness: "both",
			prepare: (h) => h.ruleFiles.set(AGY_RULE, claudeRuleText()),
			says: [
				`the Antigravity rule file ${AGY_RULE} is not the one setup writes`,
			],
			statusCalls: 0,
		},
		{
			name: "the Claude Code rule file carries the marker but an older body (capstone MG-1)",
			harness: "claude",
			prepare: (h) =>
				h.ruleFiles.set(CLAUDE_RULE, `${RULE_MARKER}\nan older rule text\n`),
			says: [
				`the Claude Code rule file ${CLAUDE_RULE} is not the text setup writes now`,
				"run aimailbox setup (it updates an own file)",
			],
			statusCalls: 0,
		},
		{
			name: "the Claude Code rule file carries the marker and an empty body",
			harness: "claude",
			prepare: (h) => h.ruleFiles.set(CLAUDE_RULE, `${RULE_MARKER}\n`),
			says: ["run aimailbox setup (it updates an own file)"],
			statusCalls: 0,
		},
		{
			name: "the Antigravity rule file has trigger: manual above the marker",
			harness: "agy",
			prepare: (h) =>
				h.ruleFiles.set(
					AGY_RULE,
					agyRuleText().replace("trigger: always_on", "trigger: manual"),
				),
			says: [
				`the Antigravity rule file ${AGY_RULE} is not the text setup writes now`,
				"run aimailbox setup (it updates an own file)",
			],
			statusCalls: 0,
		},
		{
			name: "the Claude Code rules directory is a symbolic link",
			harness: "claude",
			prepare: (h) => h.entries.set(`${HOME}/.claude/rules`, LINK),
			says: [
				`${HOME}/.claude/rules is not a real directory that resolves to itself`,
				"setup refuses it too",
			],
			statusCalls: 0,
		},
		{
			name: "the Antigravity config directory resolves elsewhere",
			harness: "agy",
			prepare: (h) =>
				h.resolved.set(`${HOME}/.gemini/config`, "/srv/elsewhere"),
			says: [
				`${HOME}/.gemini/config is not a real directory that resolves to itself`,
			],
			statusCalls: 0,
		},
		{
			name: "the Antigravity rules directory is a symbolic link",
			harness: "agy",
			prepare: (h) => h.entries.set(`${HOME}/.gemini/config/rules`, LINK),
			says: [`${HOME}/.gemini/config/rules is not a real directory`],
			statusCalls: 0,
		},
		{
			name: "aimailbox status exits 3 inside the claude sandbox (a launcher whose checkout is not bound)",
			harness: "both",
			prepare: () => {},
			reply: (call) =>
				isStatus(call.command) && call.command.includes(`${HOME}/.claude`)
					? { exit: 3, stdout: "", timedOut: false }
					: undefined,
			says: [
				"aimailbox status did not exit 0 inside the claude sandbox (exit 3)",
				FIX_SETUP,
				"the checkout setup was run from",
			],
			statusCalls: 1,
		},
		{
			name: "aimailbox status is not found inside the agy sandbox",
			harness: "agy",
			prepare: () => {},
			reply: (call) =>
				isStatus(call.command)
					? { exit: 127, stdout: "", timedOut: false }
					: undefined,
			says: [
				"aimailbox status did not exit 0 inside the agy sandbox (exit 127)",
			],
			statusCalls: 1,
		},
		{
			name: "aimailbox status times out",
			harness: "claude",
			prepare: () => {},
			reply: (call) =>
				isStatus(call.command)
					? { exit: null, stdout: "", timedOut: true }
					: undefined,
			says: ["did not exit 0 inside the claude sandbox (timed out)"],
			statusCalls: 1,
		},
		{
			name: "the second harness's status fails after the first passed",
			harness: "both",
			prepare: () => {},
			reply: (call) =>
				isStatus(call.command) && call.command.includes(`${HOME}/.gemini`)
					? { exit: 1, stdout: "", timedOut: false }
					: undefined,
			says: ["inside the agy sandbox (exit 1)"],
			statusCalls: 2,
		},
		{
			name: "the preflight sandbox cannot be started (a link at a mount source)",
			harness: "claude",
			prepare: (h) => h.entries.set(`${HOME}/.bun`, LINK),
			says: [
				"the claude sandbox for aimailbox status could not be started",
				`${HOME}/.bun`,
			],
			statusCalls: 0,
		},
	];
	for (const c of cases_) {
		test(`${c.name}: the run stops before any paid call, nothing is recorded, not counted as a failed session`, async () => {
			const h = host();
			c.prepare(h);
			const w = world((call) => c.reply?.(call) ?? ok(call), new Map(), h);
			const report = await runAll(
				c.harness === "both" ? plan() : plan("--harness", c.harness),
				w.deps,
				w.options,
			);
			expect<string>(report.stop).toBe("preflight");
			expect<number>(paid(w.calls).length).toBe(0);
			expect<number>(w.calls.filter((x) => isStatus(x.command)).length).toBe(
				c.statusCalls,
			);
			expect<number>(report.recorded).toBe(0);
			expect<number>(report.failed).toBe(0);
			expect<number>(w.files.size).toBe(0);
			const text = report.lines.join("\n");
			expect<string>(text).toContain(
				"stopped before any session: preflight failed:",
			);
			for (const part of c.says) expect<string>(text).toContain(part);
			expect<string>(text).toContain(
				"a failed preflight, not a failed session",
			);
		});
	}

	test("main exits 3 on a failed preflight", async () => {
		const h = host();
		h.ruleFiles.set(CLAUDE_RULE, undefined);
		const w = world(ok, new Map(), h);
		const out = await main(
			["--scratch-root", ROOT, "--harness", "claude", "--yes"],
			w.context,
		);
		expect<number>(out.exit).toBe(3);
		expect<string>(out.stdout).toContain("preflight failed");
	});

	test("the plan names the preflight", () => {
		const text = printPlan(plan(), NO_LISTING);
		expect<string>(text).toContain(
			`preflight: after the version calls and before any paid call, the host checks that ${CLAUDE_RULE} (never CLAUDE_CONFIG_DIR: the sandbox reads ${HOME}/.claude) and ${AGY_RULE} are the files setup writes, for each harness run, and aimailbox status must exit 0 inside each harness's sandbox (no model call); a failure stops the run before the first session, is not retried and is not counted as a failed session`,
		);
	});
});

describe("the sandbox runs as the owner's uid and gid (capstone AB-1)", () => {
	const IDS = ["--share-net", "--uid", "1001", "--gid", "1001", "--"];

	function holdsIds(command: string[]): boolean {
		const at = command.indexOf("--share-net");
		return (
			at > command.indexOf("bwrap") &&
			IDS.every((part, i) => command[at + i] === part)
		);
	}

	test("every sandbox command line, the login step's included, passes --uid and --gid from the ids function", async () => {
		const w = world();
		await main(["--scratch-root", ROOT, "--yes"], w.context);
		const login = world();
		await main(
			["--scratch-root", ROOT, "--login", "agy", "--yes"],
			login.context,
		);
		const all = [...w.calls, ...login.interactive];
		expect<number>(all.length > 100 ? 1 : 0).toBe(1);
		for (const call of all) expect<boolean>(holdsIds(call.command)).toBe(true);
	});

	test("other ids reach the command line", async () => {
		const h = host();
		h.ids = { uid: 1234, gid: 5678 };
		const w = world(ok, new Map(), h);
		await main(
			["--scratch-root", ROOT, "--harness", "claude", "--yes"],
			w.context,
		);
		const first = w.calls[0]?.command ?? [];
		const at = first.indexOf("--uid");
		expect<unknown>(first.slice(at, at + 4)).toEqual([
			"--uid",
			"1234",
			"--gid",
			"5678",
		]);
	});

	for (const extra of [[], ["--yes"], ["--login", "agy", "--yes"]]) {
		test(`ids that cannot be read: ${["main", ...extra].join(" ")} says so, exits 1 and starts nothing`, async () => {
			const h = host();
			h.ids = undefined;
			const w = world(ok, new Map(), h);
			const out = await main(["--scratch-root", ROOT, ...extra], w.context);
			expect<number>(out.exit).toBe(1);
			expect<string>(out.stdout).toContain(
				"refused: the user and group ids of this process could not be read",
			);
			expect<number>(w.calls.length).toBe(0);
			expect<number>(w.interactive.length).toBe(0);
			expect<number>(w.scratch.length).toBe(0);
		});
	}

	test("realIds reads the process's uid and gid, and gives undefined when either is unavailable (capstone R2-5)", () => {
		expect<unknown>(realIds()).toEqual({
			uid: process.getuid?.(),
			gid: process.getgid?.(),
		});
		expect<unknown>(realIds({ getuid: () => 5, getgid: () => 6 })).toEqual({
			uid: 5,
			gid: 6,
		});
		expect<unknown>(realIds({})).toBe(undefined);
		expect<unknown>(realIds({ getuid: () => 5 })).toBe(undefined);
		expect<unknown>(realIds({ getgid: () => 6 })).toBe(undefined);
	});

	test("runAll itself refuses a plan without ids", async () => {
		const w = world();
		const { ids: _ids, ...noIds } = CONTEXT;
		const report = await runAll(planRuns(args(), noIds), w.deps, w.options);
		expect<string>(report.stop).toBe("refused");
		expect<string>(report.lines.join("\n")).toContain(
			"the user and group ids of this process could not be read",
		);
		expect<number>(w.calls.length).toBe(0);
		expect<number>(w.scratch.length).toBe(0);
	});
});

describe("the results file is checked before it is read, and the real reader never crashes or hangs (capstone BS-1)", () => {
	function realWorld(name: string): {
		dir: string;
		plan(results: string): Plan;
	} {
		const dir = realpathSync(
			mkdtempSync(join(tmpdir(), `dogfood-bs1-${name}-`)),
		);
		const home = join(dir, "home");
		const checkout = join(dir, "checkout");
		for (const sub of [
			".local/bin",
			".bun",
			".claude",
			".local/share/claude",
		]) {
			mkdirSync(join(home, sub), { recursive: true });
		}
		mkdirSync(join(checkout, "src"), { recursive: true });
		writeFileSync(join(checkout, "tsconfig.json"), "{}");
		mkdirSync(join(dir, "out"));
		return {
			dir,
			plan: (results) =>
				planRuns(
					parseRunArguments([
						"--scratch-root",
						join(dir, "scratch"),
						"--harness",
						"claude",
						"--results",
						results,
					]) as RunArguments,
					{ home, checkout, ids: { uid: 1001, gid: 1001 } },
				),
		};
	}

	const kinds: [string, (file: string, dir: string) => string][] = [
		[
			"a symbolic link",
			(file, dir) => {
				writeFileSync(join(dir, "target.jsonl"), "");
				symlinkSync(join(dir, "target.jsonl"), file);
				return file;
			},
		],
		[
			"a directory",
			(file) => {
				mkdirSync(file);
				return file;
			},
		],
		[
			"a FIFO",
			(file) => {
				const made = spawnSync("mkfifo", [file]);
				if (made.status !== 0) throw new Error("mkfifo failed");
				return file;
			},
		],
		[
			"a path below a regular file",
			(_file, dir) => {
				writeFileSync(join(dir, "out", "plain"), "");
				return join(dir, "out", "plain", "results.jsonl");
			},
		],
	];
	for (const [label, make] of kinds) {
		test(`with the real seams, a results path that is ${label} is refused: no crash, no hang, nothing started`, async () => {
			const r = realWorld(label.replaceAll(" ", "-"));
			try {
				const results = make(join(r.dir, "out", "results.jsonl"), r.dir);
				const w = world();
				const deps: RunDeps = { ...w.deps, ...realFileDeps() };
				const report = await runAll(r.plan(results), deps, {
					uuid: w.options.uuid,
					scratch: realScratch(),
				});
				expect<string>(report.stop).toBe("refused");
				expect<number>(w.calls.length).toBe(0);
			} finally {
				rmSync(r.dir, { recursive: true, force: true });
			}
		}, 5000);
	}

	test("a results file behind a symlinked PARENT directory is refused, and readLines is never called before the check (capstone R2-2)", async () => {
		const h = host();
		h.entries.set("/srv/linked", LINK);
		h.entries.set("/srv/linked/results.jsonl", {
			kind: "file",
			uid: 1001,
			mode: 0o100600,
		});
		const w = world(ok, new Map(), h);
		let reads = 0;
		const deps: RunDeps = {
			...w.deps,
			readLines(file) {
				reads++;
				return w.deps.readLines(file);
			},
		};
		const report = await runAll(
			plan("--results", "/srv/linked/results.jsonl"),
			deps,
			w.options,
		);
		expect<string>(report.stop).toBe("refused");
		expect<string>(report.lines.join("\n")).toContain(
			"its parent /srv/linked does not exist or resolves to another path",
		);
		expect<number>(reads).toBe(0);
		expect<number>(w.calls.length).toBe(0);
	});

	test("with the real seams, a regular results.jsonl behind a symlinked parent directory is refused before the real readLines runs", async () => {
		const r = realWorld("linked-parent");
		try {
			mkdirSync(join(r.dir, "real-out"));
			writeFileSync(
				join(r.dir, "real-out", "results.jsonl"),
				`${record("claude", "grid-table", "defect", 0)}\n`,
			);
			symlinkSync(join(r.dir, "real-out"), join(r.dir, "linked-out"));
			const w = world();
			const files = realFileDeps();
			let reads = 0;
			const deps: RunDeps = {
				...w.deps,
				...files,
				readLines(file) {
					reads++;
					return files.readLines(file);
				},
			};
			const report = await runAll(
				r.plan(join(r.dir, "linked-out", "results.jsonl")),
				deps,
				{ uuid: w.options.uuid, scratch: realScratch() },
			);
			expect<string>(report.stop).toBe("refused");
			expect<number>(reads).toBe(0);
			expect<number>(w.calls.length).toBe(0);
			// the real reader alone would have followed the parent link
			expect<number>(
				files.readLines(join(r.dir, "linked-out", "results.jsonl")).length,
			).toBe(1);
		} finally {
			rmSync(r.dir, { recursive: true, force: true });
		}
	}, 5000);

	test("the real readLines refuses a FIFO, a directory and a link at once, and an error becomes a refusal of the run, never its text", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "dogfood-bs1-read-")));
		try {
			const fifo = join(dir, "fifo.jsonl");
			if (spawnSync("mkfifo", [fifo]).status !== 0) throw new Error("mkfifo");
			mkdirSync(join(dir, "dir.jsonl"));
			writeFileSync(join(dir, "real.jsonl"), '{"a":1}\n');
			symlinkSync(join(dir, "real.jsonl"), join(dir, "link.jsonl"));
			const files = realFileDeps();
			for (const name of ["fifo.jsonl", "dir.jsonl", "link.jsonl"]) {
				expect(() => files.readLines(join(dir, name))).toThrow(
					"not a regular file",
				);
			}
			expect<string[]>(files.readLines(join(dir, "real.jsonl"))).toEqual([
				'{"a":1}',
			]);
			expect<string | undefined>(realReadFile(fifo)).toBe(undefined);
			// a host check that wrongly passes the FIFO: the read is the last line of defence
			// host(dir): under dir only what is planted exists, so the failures file is absent
			const h = host(dir);
			h.entries.set(dir, { kind: "dir", uid: 1001, mode: DIR_MODE });
			h.entries.set(fifo, { kind: "file", uid: 1001, mode: 0o100600 });
			const w = world(ok, new Map(), h);
			const deps: RunDeps = { ...w.deps, readLines: files.readLines };
			const report = await runAll(plan("--results", fifo), deps, w.options);
			expect<string>(report.stop).toBe("refused");
			expect<string>(report.lines.join("\n")).toContain(
				`the results file ${fifo} could not be read as a regular file`,
			);
			expect<string>(report.lines.join("\n")).not.toContain(
				"not a regular file",
			);
			expect<number>(w.calls.length).toBe(0);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 5000);
});

describe("the login step shows what the agy overlay exposes before it starts agy (capstone round 4, open question 1)", () => {
	const HOME = CONTEXT.home;
	const LISTING = [
		`agy sandbox sees in ${HOME}/.gemini (names only): antigravity-cli, oauth_creds.json`,
		`agy sandbox sees in ${HOME}/.gemini/antigravity-cli (names only): brain (masked), settings.json`,
	];

	function listed(): Host {
		const h = host();
		h.overlays.set(`${HOME}/.gemini`, ["oauth_creds.json", "antigravity-cli"]);
		h.overlays.set(`${HOME}/.gemini/antigravity-cli`, [
			"settings.json",
			"brain",
		]);
		h.overlays.set(`${HOME}/.claude`, ["history.jsonl"]);
		return h;
	}

	test("without --yes the login step prints the agy listing and the warning, nothing of Claude, and starts nothing", async () => {
		const w = world(ok, new Map(), listed());
		const out = await main(
			["--scratch-root", ROOT, "--login", "agy"],
			w.context,
		);
		expect<number>(out.exit).toBe(0);
		for (const line of LISTING) expect<string>(out.stdout).toContain(line);
		expect<string>(out.stdout).toContain("Read this listing before --yes");
		expect<string>(out.stdout).not.toContain("claude sandbox sees");
		expect<number>(w.interactive.length).toBe(0);
		expect<number>(w.scratch.length).toBe(0);
	});

	test("with --yes the listing is printed before agy starts, then the login step runs", async () => {
		const w = world(ok, new Map(), listed());
		const out = await main(
			["--scratch-root", ROOT, "--login", "agy", "--yes"],
			w.context,
		);
		expect<number>(out.exit).toBe(0);
		const first = w.events.findIndex((e) => e.startsWith("print:"));
		const started = w.events.indexOf("interactive");
		expect<boolean>(first >= 0 && started > first).toBe(true);
		const printed = w.events
			.slice(0, started)
			.filter((e) => e.startsWith("print:"))
			.join("");
		for (const line of LISTING) expect<string>(printed).toContain(line);
		expect<string>(printed).toContain("Read this listing before --yes");
		expect<string>(out.stdout).toContain("login step exited 0");
	});

	test("with the real listDir the login listing holds names only, never a file's content", async () => {
		const base = mkdtempSync(join(tmpdir(), "dogfood-login-listing-"));
		try {
			const home = realpathSync(base);
			const words = "plain words planted only inside a gemini file";
			mkdirSync(join(home, ".gemini", "antigravity-cli", "brain"), {
				recursive: true,
			});
			writeFileSync(join(home, ".gemini", "oauth_creds.json"), words);
			writeFileSync(join(home, ".gemini", "antigravity-cli", "token"), words);
			const w = world();
			const out = await main(["--scratch-root", ROOT, "--login", "agy"], {
				...w.context,
				home,
				deps: { ...w.deps, listDir: realListDir },
			});
			expect<string>(out.stdout).toContain("oauth_creds.json");
			expect<string>(out.stdout).toContain("brain (masked)");
			expect<string>(out.stdout).toContain("token");
			expect<boolean>(out.stdout.includes(words)).toBe(false);
		} finally {
			rmSync(base, { recursive: true, force: true });
		}
	});
});

describe("findHostTool", () => {
	test("a name present nowhere is undefined", () => {
		expect<string | undefined>(findHostTool("aimailbox-no-such-tool-xyz")).toBe(
			undefined,
		);
	});

	test("sh is found in a directory of the host-side PATH", () => {
		const found = findHostTool("sh");
		expect<boolean>(found?.endsWith("/sh") ?? false).toBe(true);
		const dirs = hostEnv("/").PATH?.split(":") ?? [];
		expect<boolean>(dirs.includes(dirname(found ?? "/nowhere/sh"))).toBe(true);
	});

	test("a tool only in a directory of process.env.PATH is not found: the lookup uses the host-side PATH", () => {
		const base = mkdtempSync(join(tmpdir(), "dogfood-hosttool-"));
		const saved = process.env.PATH;
		try {
			const dir = realpathSync(base);
			const name = "aimailbox-only-in-process-path";
			writeFileSync(join(dir, name), "#!/bin/sh\n");
			chmodSync(join(dir, name), 0o755);
			expect<boolean>((hostEnv("/").PATH?.split(":") ?? []).includes(dir)).toBe(
				false,
			);
			process.env.PATH = `${dir}:${saved ?? ""}`;
			expect<string | undefined>(findHostTool(name)).toBe(undefined);
		} finally {
			if (saved === undefined) delete process.env.PATH;
			else process.env.PATH = saved;
			rmSync(base, { recursive: true, force: true });
		}
	});
});
