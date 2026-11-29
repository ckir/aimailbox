import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./prompts.ts";
import {
	ENV_ALLOWLIST,
	LOGIN_PROMPT,
	type MainContext,
	main,
	type Plan,
	type PlanContext,
	parseRunArguments,
	planRuns,
	printPlan,
	type RunArguments,
	type RunDeps,
	type RunOptions,
	runAll,
} from "./run.ts";
import { KEYRING_PASSWORD } from "./sandbox.ts";
import { SHIM_NAMES } from "./shims.ts";

const ROOT = "/tmp/dogfood-test-root";
const RESULTS = `${ROOT}/results.jsonl`;
const FAILURES = `${ROOT}/results.failures.jsonl`;
const CONTEXT: PlanContext = {
	home: "/home/tester",
	checkout: "/home/tester/src/aimailbox",
};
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

let conversations = 0;

function ok(call: Call): Reply {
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
	context: MainContext;
};

/**
 * `reply` gets the call and `n`: the number of session calls so far, this one included; the
 * version calls and the login check are not session calls and get n = 0.
 */
function world(
	reply: (call: Call, n: number) => Reply | "kill" = ok,
	files: Map<string, string[]> = new Map(),
): World {
	let sessionCalls = 0;
	const calls: Call[] = [];
	const scratch: string[] = [];
	const interactive: Call[] = [];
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
			const session = !isVersion(command) && !isProbe(command);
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
			return [...(files.get(file) ?? [])];
		},
	};
	const options: RunOptions = {
		uuid() {
			ids++;
			return `session-${ids}`;
		},
		scratch: {
			mkdir(path, mode) {
				scratch.push(`mkdir ${path} ${mode.toString(8)}`);
			},
			writeFile(path, _content, mode) {
				scratch.push(`write ${path} ${mode.toString(8)}`);
			},
			writeShims(dir) {
				scratch.push(`shims ${dir}`);
			},
		},
	};
	const context: MainContext = {
		...CONTEXT,
		deps,
		options,
		async interactive(command, options) {
			interactive.push({ command: [...command], ...options, timeoutMs: 0 });
			return 0;
		},
	};
	return { deps, options, calls, files, scratch, interactive, context };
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
		const text = printPlan(plan());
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
		const text = printPlan(plan());
		const values = [...text.matchAll(/--print-timeout (\S+)/g)].map(
			(m) => m[1],
		);
		expect<number>(values.length > 0 ? 1 : 0).toBe(1);
		for (const value of values) {
			expect<boolean>(/^[0-9]+s$/.test(value ?? "")).toBe(true);
		}
	});

	test("the thresholds' stage rule, per harness", () => {
		const text = printPlan(plan());
		expect<string>(text).toContain(
			"20 controls: 0 to 1 pass, 2 to 3 expand, 4 to 20 revise",
		);
		expect<string>(text).toContain(
			"40 controls: 0 to 2 pass, 3 to 4 ambiguous, 5 to 40 revise",
		);
	});

	test("the second stage names its harness and its 20 sessions", () => {
		const text = printPlan(plan("--expand", "claude"));
		expect<string>(text).toContain("stage 2");
		expect<string>(text).toContain("claude: 20 sessions");
		expect<string>(text).not.toContain("agy: ");
	});

	test("no environment value, no caller secret and no keyring password", () => {
		const p = plan();
		const text = printPlan(p);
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
		expect<string>(out.stdout).toContain(printPlan(plan()));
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
		expect<number>(w.calls.length).toBe(2 * (60 + 10 * LATE_TURNS) + 1 + 2);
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
		expect<number>(all.length).toBe(2 * (60 + 10 * LATE_TURNS) + 1 + 2 + 1);
		for (const call of all) {
			expect<unknown>(call.command.slice(0, 3)).toEqual([
				"bwrap",
				"--die-with-parent",
				"--clearenv",
			]);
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
		expect<string | undefined>(command[0]).toBe("bwrap");
		expect<boolean>(command.includes("dbus-run-session")).toBe(true);
		expect<boolean>(command.includes(LOGIN_PROMPT)).toBe(true);
		expect<boolean>(command.includes("--dangerously-skip-permissions")).toBe(
			false,
		);
		expect<string[]>(Object.keys(w.interactive[0]?.env ?? {}).sort()).toEqual(
			[...ENV_ALLOWLIST].sort(),
		);
		expect<boolean>(w.scratch.includes(`mkdir ${ROOT}/agy-keyring 700`)).toBe(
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
		expect<string | undefined>(first[0]).toBe("bwrap");
		expect<string | undefined>(first[1]).toBe("--die-with-parent");
		expect<string | undefined>(first[2]).toBe("--clearenv");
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
		for (const call of w.calls.filter((c) => !isVersion(c.command))) {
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
		expect<unknown>(claude.slice(0, 3)).toEqual([
			"bwrap",
			"--die-with-parent",
			"--clearenv",
		]);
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
		expect<boolean>(isProbe(w.calls[1]?.command ?? [])).toBe(true);
		const session = w.calls[2]?.command ?? [];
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
			(c) => !isVersion(c.command) && !isProbe(c.command),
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
		expect<number>(shims.length).toBe(70);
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
		expect<boolean>(w.scratch.includes(`mkdir ${ROOT}/agy-keyring 700`)).toBe(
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
		expect<number>(again.calls.length).toBe(1 + 57 + 10 * LATE_TURNS);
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

describe("runAll, the stop rule", () => {
	test("two failed sessions in a row stop the whole run, never retried", async () => {
		const w = world((call, n) => (n === 4 || n === 5 ? FAIL : ok(call)));
		const report = await runAll(plan(), w.deps, w.options);
		// two version calls, then sessions: three good, the late one fails, the next fails
		expect<number>(w.calls.length).toBe(2 + 5);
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
		expect<number>(w.calls.length).toBe(2 + 2);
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
		expect<number>(w.calls.length).toBe(1 + 2);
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
		expect<number>(two.calls.length).toBe(2 + 2);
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
		expect<number>(w.calls.length).toBe(2);
	});

	test("main exits 3 on a stop", async () => {
		const w = world(() => FAIL);
		const out = await main(
			["--scratch-root", ROOT, "--harness", "claude", "--yes"],
			w.context,
		);
		expect<number>(out.exit).toBe(3);
		expect<number>(w.calls.length).toBe(1 + 2);
		expect<string>(out.stdout).toContain("warning: claude --version");
	});
});
