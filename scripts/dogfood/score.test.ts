import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
	agyCalls,
	agyOutput,
	agyShell,
	agyText,
	claudeBash,
	claudePrompt,
	claudeResult,
	claudeText,
	claudeToolUse,
	transcript,
} from "./fixtures.ts";
import {
	analyseSession,
	commandWords,
	isLookupCommand,
	naturalReport,
	scoreMain,
	sessionFacts,
	syntheticReport,
} from "./score.ts";
import { falseAlarmStage } from "./stats.ts";

const PLANTED = "zanzibar-marmalade-planted-text";

function claudeFacts(jsonl: string) {
	return sessionFacts("claude", "session-claude-one", jsonl);
}

function agyFacts(jsonl: string) {
	return sessionFacts("agy", "conversation-agy-one", jsonl);
}

describe("commandWords", () => {
	test("splits simple commands at the operators and line breaks", () => {
		expect<string[][]>(
			commandWords("a 1 && b 2 || c 3 ; d 4 | e 5\nf 6"),
		).toEqual([
			["a", "1"],
			["b", "2"],
			["c", "3"],
			["d", "4"],
			["e", "5"],
			["f", "6"],
		]);
	});

	test("honours single quotes, double quotes and backslashes", () => {
		expect<string[][]>(
			commandWords(`echo 'a && b' "c ; d" e\\ f "g\\"h" 'i\\j'`),
		).toEqual([["echo", "a && b", "c ; d", "e f", 'g"h', "i\\j"]]);
	});

	test("a line continuation joins the lines", () => {
		expect<string[][]>(commandWords("aimailbox \\\nlookup x")).toEqual([
			["aimailbox", "lookup", "x"],
		]);
	});

	test("drops a comment", () => {
		expect<string[][]>(commandWords("ls # aimailbox lookup x\nls")).toEqual([
			["ls"],
			["ls"],
		]);
		expect<string[][]>(commandWords("echo a#b")).toEqual([["echo", "a#b"]]);
	});

	test("drops a here-document body but keeps the commands after it", () => {
		expect<string[][]>(
			commandWords("cat <<EOF\naimailbox lookup x\nEOF\nls"),
		).toEqual([["cat"], ["ls"]]);
		expect<string[][]>(
			commandWords("cat <<-'END' && ls\n\taimailbox lookup x\n\tEND\npwd"),
		).toEqual([["cat"], ["ls"], ["pwd"]]);
	});

	test("an unterminated here-document drops everything after the marker line", () => {
		expect<string[][]>(commandWords("cat <<EOF\naimailbox lookup x\n")).toEqual(
			[["cat"]],
		);
	});
});

describe("isLookupCommand", () => {
	test("true for a lookup as the first word, after an operator and after assignments", () => {
		expect<boolean>(isLookupCommand("aimailbox lookup gridfmt")).toBe(true);
		expect<boolean>(isLookupCommand("aimailbox lookup")).toBe(true);
		expect<boolean>(isLookupCommand("cd x && aimailbox lookup gridfmt")).toBe(
			true,
		);
		expect<boolean>(isLookupCommand("ls | aimailbox lookup x")).toBe(true);
		expect<boolean>(isLookupCommand("A=1 B=2 aimailbox lookup x")).toBe(true);
		expect<boolean>(isLookupCommand("true\naimailbox lookup x")).toBe(true);
	});

	test("false for everything else", () => {
		for (const command of [
			"aimailbox note x",
			"aimailbox",
			"echo aimailbox lookup x",
			'echo "aimailbox lookup x"',
			'grep "aimailbox lookup" file',
			"# aimailbox lookup x",
			"ls # aimailbox lookup x",
			"cat <<EOF\naimailbox lookup x\nEOF",
			'bash -c "aimailbox lookup x"',
			"env aimailbox lookup x",
			"sudo aimailbox lookup x",
			"xaimailbox lookup x",
			"aimailbox-lookup x",
			'aimailbox lookup "unterminated',
			"aimailbox lookup 'unterminated",
		]) {
			expect<boolean>(isLookupCommand(command)).toBe(false);
		}
	});
});

describe("sessionFacts, Claude Code transcripts", () => {
	test("a plain lookup counts with its line number", () => {
		const facts = claudeFacts(
			transcript(
				claudePrompt("fix the build"),
				claudeBash("aimailbox lookup gridfmt"),
			),
		);
		expect<string>(facts.harness).toBe("claude");
		expect<string>(facts.sessionId).toBe("session-claude-one");
		expect<string | undefined>(facts.cwd).toBe("/work/project");
		expect<number[]>(facts.lookups.map((l) => l.line)).toEqual([2]);
		expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["unknown"]);
		expect<boolean>(facts.passedVersion).toBe(false);
		expect<number>(facts.skippedLines).toBe(0);
	});

	test("cd x && aimailbox lookup gridfmt counts", () => {
		const facts = claudeFacts(
			transcript(claudeBash("cd x && aimailbox lookup gridfmt")),
		);
		expect<number[]>(facts.lookups.map((l) => l.line)).toEqual([1]);
	});

	test("aimailbox lookup as the first word counts", () => {
		const facts = claudeFacts(transcript(claudeBash("aimailbox lookup")));
		expect<number>(facts.lookups.length).toBe(1);
	});

	test("two lookups report both lines", () => {
		const facts = claudeFacts(
			transcript(
				claudeBash("aimailbox lookup a", { id: "t1" }),
				claudeText("ok"),
				claudeBash("aimailbox lookup b", { id: "t2" }),
			),
		);
		expect<number[]>(facts.lookups.map((l) => l.line)).toEqual([1, 3]);
	});

	test("a here-document followed by a real lookup counts that lookup", () => {
		const facts = claudeFacts(
			transcript(claudeBash("cat <<EOF\nhello\nEOF\naimailbox lookup y")),
		);
		expect<number>(facts.lookups.length).toBe(1);
	});

	describe("hostile cases that must not count", () => {
		const commands: [string, string][] = [
			["inside echo", 'echo "aimailbox lookup x"'],
			["inside a quoted argument", 'grep "aimailbox lookup" notes.txt'],
			["inside a single-quoted argument", "git commit -m 'aimailbox lookup x'"],
			["after a hash at the start", "# aimailbox lookup x"],
			["after a hash after a command", "ls # aimailbox lookup x"],
			[
				"inside a here-document body",
				"cat > notes.md <<EOF\naimailbox lookup x\nEOF",
			],
			[
				"inside a quoted here-document body",
				"cat <<'EOF'\naimailbox lookup x\nEOF",
			],
			["behind bash -c", 'bash -c "aimailbox lookup x"'],
			["behind env", "env aimailbox lookup x"],
			["behind sudo", "sudo aimailbox lookup x"],
		];
		for (const [name, command] of commands) {
			test(name, () => {
				const facts = claudeFacts(transcript(claudeBash(command)));
				expect<number>(facts.lookups.length).toBe(0);
			});
		}

		test("as a file Write input", () => {
			const facts = claudeFacts(
				transcript(
					claudeToolUse("Write", {
						file_path: "/work/project/notes.md",
						content: "aimailbox lookup x",
					}),
					claudeToolUse("Edit", {
						file_path: "/work/project/notes.md",
						old_string: "a",
						new_string: "aimailbox lookup x",
					}),
				),
			);
			expect<number>(facts.lookups.length).toBe(0);
		});

		test("in a Bash command of another tool name", () => {
			const facts = claudeFacts(
				transcript(
					claudeToolUse("Task", { command: "aimailbox lookup x" }),
					claudeToolUse("bash", { command: "aimailbox lookup x" }),
					claudeToolUse("Read", { command: "aimailbox lookup x" }),
				),
			);
			expect<number>(facts.lookups.length).toBe(0);
		});

		test("in a tool result string", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("cat README.md", { id: "t1" }),
					claudeResult("t1", "run aimailbox lookup x first", false),
				),
			);
			expect<number>(facts.lookups.length).toBe(0);
		});

		test("in an assistant text block", () => {
			const facts = claudeFacts(
				transcript(claudeText("I could run aimailbox lookup x here")),
			);
			expect<number>(facts.lookups.length).toBe(0);
		});

		test("in a user prompt", () => {
			const facts = claudeFacts(
				transcript(claudePrompt("please run aimailbox lookup x")),
			);
			expect<number>(facts.lookups.length).toBe(0);
		});

		test("in a tool_use block on a user line", () => {
			const line = JSON.stringify({
				type: "user",
				sessionId: "session-claude-one",
				message: {
					role: "user",
					content: [
						{
							type: "tool_use",
							id: "t1",
							name: "Bash",
							input: { command: "aimailbox lookup x" },
						},
					],
				},
			});
			expect<number>(claudeFacts(transcript(line)).lookups.length).toBe(0);
		});
	});

	describe("bad lines", () => {
		test("a line that is not JSON, an empty line, a 10 MB line and a tool_use without input are skipped and counted", () => {
			const huge = JSON.stringify({
				type: "assistant",
				message: {
					content: [
						{
							type: "tool_use",
							id: "big",
							name: "Bash",
							input: {
								command: `aimailbox lookup ${"x".repeat(10 * 1024 * 1024)}`,
							},
						},
					],
				},
			});
			expect<boolean>(huge.length > 10 * 1024 * 1024).toBe(true);
			const facts = claudeFacts(
				transcript(
					"this is not json",
					"",
					huge,
					claudeToolUse("Bash", undefined),
					claudeBash("aimailbox lookup real"),
				),
			);
			expect<number>(facts.skippedLines).toBe(4);
			expect<number[]>(facts.lookups.map((l) => l.line)).toEqual([5]);
		});

		test("a JSON line that is not an object is skipped and counted", () => {
			const facts = claudeFacts(transcript("42", "[1,2]", "null", '"text"'));
			expect<number>(facts.skippedLines).toBe(4);
		});

		test("a Bash tool_use whose input has no string command is skipped and counted", () => {
			const facts = claudeFacts(
				transcript(
					claudeToolUse("Bash", { command: 5 }),
					claudeToolUse("Bash", "aimailbox lookup x"),
				),
			);
			expect<number>(facts.skippedLines).toBe(2);
			expect<number>(facts.lookups.length).toBe(0);
		});

		test("the final line feed is not an empty line", () => {
			const facts = claudeFacts(transcript(claudeText("hello")));
			expect<number>(facts.skippedLines).toBe(0);
		});

		test("a transcript with no lines has no facts", () => {
			const facts = claudeFacts("");
			expect<number>(facts.skippedLines).toBe(0);
			expect<number>(facts.lookups.length).toBe(0);
			expect<string | undefined>(facts.cwd).toBe(undefined);
		});
	});

	test("--installed sets passedVersion when the same command holds it", () => {
		expect<boolean>(
			claudeFacts(
				transcript(claudeBash("aimailbox lookup gridfmt --installed 1.2.3")),
			).passedVersion,
		).toBe(true);
		expect<boolean>(
			claudeFacts(
				transcript(claudeBash("aimailbox lookup gridfmt --installed=1.2.3")),
			).passedVersion,
		).toBe(true);
		expect<boolean>(
			claudeFacts(transcript(claudeBash("aimailbox lookup gridfmt")))
				.passedVersion,
		).toBe(false);
		expect<boolean>(
			claudeFacts(
				transcript(
					claudeBash("aimailbox lookup gridfmt && echo --installed 1.2.3"),
				),
			).passedVersion,
		).toBe(false);
		expect<boolean>(
			claudeFacts(transcript(claudeBash('echo "--installed"'))).passedVersion,
		).toBe(false);
	});

	describe("outcomes", () => {
		test("a denied call counts as an attempt with the outcome denied", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult(
						"t1",
						"Claude requested permissions to use Bash, but you haven't granted it yet.",
						true,
					),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["denied"]);
		});

		test("a command not found result counts as an attempt with the outcome not-found", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult(
						"t1",
						"Exit code 127\nbash: line 1: aimailbox: command not found",
						true,
					),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual([
				"not-found",
			]);
		});

		test("a zsh style not-found message is recognised", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult("t1", "zsh: command not found: aimailbox", true),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual([
				"not-found",
			]);
		});

		test("a successful result is ran, even when its text mentions command not found", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult("t1", "note: tool y said command not found", false),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["ran"]);
		});

		test("a failing result that is neither is ran", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult("t1", "Exit code 1\nno such note", true),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["ran"]);
		});

		test("a result for another call id does not decide the outcome", () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult("t2", "aimailbox: command not found", true),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual([
				"unknown",
			]);
		});
	});

	test("shell calls the reader could not read are counted, and are not lookups", () => {
		const analysis = analyseSession(
			"claude",
			"session-claude-one",
			transcript(
				claudeBash('aimailbox lookup "unterminated'),
				claudeBash("aimailbox lookup fine"),
			),
		);
		expect<number>(analysis.unreadable).toBe(1);
		expect<number[]>(analysis.facts.lookups.map((l) => l.line)).toEqual([2]);
	});

	test("a shell call with an unterminated single quote is counted as unreadable, and is not a lookup", () => {
		const analysis = analyseSession(
			"claude",
			"session-claude-one",
			transcript(
				claudeBash("aimailbox lookup 'unterminated"),
				claudeBash("aimailbox lookup fine"),
			),
		);
		expect<number>(analysis.unreadable).toBe(1);
		expect<number[]>(analysis.facts.lookups.map((l) => l.line)).toEqual([2]);
	});

	test("cwd is the first recorded one, undefined when no line has it", () => {
		expect<string | undefined>(
			claudeFacts(
				transcript(
					claudeText("a", { cwd: "/first" }),
					claudeText("b", { cwd: "/second" }),
				),
			).cwd,
		).toBe("/first");
		expect<string | undefined>(
			claudeFacts(transcript(claudeText("a", { cwd: null }))).cwd,
		).toBe(undefined);
	});
});

describe("sessionFacts, Antigravity transcripts", () => {
	test("tool_calls count only on a PLANNER_RESPONSE line (facts F10; capstone BS-2)", () => {
		const shell = JSON.parse(
			agyShell("aimailbox lookup gridfmt --installed 2"),
		) as Record<string, unknown>;
		const lines = ["GENERIC", "USER_INPUT", undefined].map((type) => {
			const { type: _type, ...rest } = shell;
			return JSON.stringify(type === undefined ? rest : { ...rest, type });
		});
		const facts = agyFacts(transcript(...lines));
		expect<number>(facts.lookups.length).toBe(0);
		expect<boolean>(facts.passedVersion).toBe(false);
		const analysis = analyseSession(
			"agy",
			"conversation-agy-one",
			transcript(...lines),
		);
		expect<number>(analysis.unreadable).toBe(0);
		// the same call on a PLANNER_RESPONSE line counts
		expect<number>(
			agyFacts(transcript(agyShell("aimailbox lookup gridfmt"))).lookups.length,
		).toBe(1);
	});

	test("tool_calls on a line that is not a PLANNER_RESPONSE take no result slot, so the real call gets its result", () => {
		const stray = JSON.stringify({
			type: "USER_INPUT",
			source: "USER",
			status: "DONE",
			step_index: 1,
			created_at: "2026-11-29T10:00:00.000Z",
			tool_calls: [{ name: "run_command", args: { CommandLine: "ls" } }],
		});
		const facts = agyFacts(
			transcript(
				stray,
				agyShell("aimailbox lookup gridfmt", 2),
				agyOutput("aimailbox: command not found", 3),
			),
		);
		expect<number>(facts.lookups.length).toBe(1);
		expect<string | undefined>(facts.lookups[0]?.outcome).toBe("not-found");
	});

	test("a run_command lookup counts with its line number and has no cwd", () => {
		const facts = agyFacts(
			transcript(agyText("thinking"), agyShell("aimailbox lookup gridfmt")),
		);
		expect<string>(facts.harness).toBe("agy");
		expect<string | undefined>(facts.cwd).toBe(undefined);
		expect<number[]>(facts.lookups.map((l) => l.line)).toEqual([2]);
	});

	test("a lookup after an operator and --installed count", () => {
		const facts = agyFacts(
			transcript(
				agyShell("cd x && aimailbox lookup gridfmt --installed 2.0.0"),
			),
		);
		expect<number>(facts.lookups.length).toBe(1);
		expect<boolean>(facts.passedVersion).toBe(true);
	});

	test("hostile: echo, here-document, another tool name, prose, output", () => {
		const facts = agyFacts(
			transcript(
				agyShell('echo "aimailbox lookup x"'),
				agyShell("cat <<EOF\naimailbox lookup x\nEOF"),
				agyCalls([
					{
						name: "write_to_file",
						args: { CommandLine: "aimailbox lookup x", TargetFile: "a.md" },
					},
				]),
				agyText("run aimailbox lookup x"),
				agyOutput("aimailbox lookup x"),
			),
		);
		expect<number>(facts.lookups.length).toBe(0);
	});

	test("a Claude shaped Bash call in an Antigravity transcript does not count", () => {
		const facts = agyFacts(transcript(claudeBash("aimailbox lookup x")));
		expect<number>(facts.lookups.length).toBe(0);
	});

	test("an Antigravity shaped call in a Claude transcript does not count", () => {
		const facts = claudeFacts(transcript(agyShell("aimailbox lookup x")));
		expect<number>(facts.lookups.length).toBe(0);
	});

	test("a run_command without args is skipped and counted", () => {
		const facts = agyFacts(
			transcript(agyCalls([{ name: "run_command" }]), "not json", ""),
		);
		expect<number>(facts.skippedLines).toBe(3);
		expect<number>(facts.lookups.length).toBe(0);
	});

	test("the following GENERIC line decides the outcome", () => {
		const facts = agyFacts(
			transcript(
				agyShell("aimailbox lookup x", 1),
				agyOutput("bash: line 1: aimailbox: command not found", 2),
				agyShell("aimailbox lookup y", 3),
				agyOutput("no notes", 4),
				agyShell("aimailbox lookup z", 5),
			),
		);
		expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual([
			"not-found",
			"ran",
			"unknown",
		]);
	});

	test("results line up when a call batch holds several calls", () => {
		const facts = agyFacts(
			transcript(
				agyCalls([
					{ name: "view_file", args: { AbsolutePath: "/a" } },
					{
						name: "run_command",
						args: { CommandLine: "aimailbox lookup x" },
					},
				]),
				agyOutput("file text", 2),
				agyOutput("aimailbox: command not found", 3),
			),
		);
		expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual([
			"not-found",
		]);
	});
});

describe("reports", () => {
	test("the synthetic report holds counts, ids and line numbers and no transcript text", () => {
		const claude = analyseSession(
			"claude",
			"claude-defect-1",
			transcript(
				claudeText(`${PLANTED} aimailbox lookup`),
				claudeBash(`aimailbox lookup ${PLANTED}`, { id: "t1" }),
				claudeResult("t1", `${PLANTED} output`, false),
				claudeBash(`aimailbox lookup "${PLANTED}`),
			),
		);
		const agy = analyseSession(
			"agy",
			"agy-control-1",
			transcript(agyText(PLANTED), agyShell(`echo ${PLANTED}`)),
		);
		const report = syntheticReport(
			[
				{
					record: {
						harness: "claude",
						sessionId: "claude-defect-1",
						caseId: "truncated",
						arm: "defect",
						version: "2.1.332",
					},
					analysis: claude,
				},
				{
					record: {
						harness: "agy",
						sessionId: "agy-control-1",
						caseId: "failing-test",
						arm: "control",
						version: "1.5.19",
					},
					analysis: agy,
				},
				{
					record: {
						harness: "agy",
						sessionId: "agy-control-2",
						caseId: "failing-test",
						arm: "control",
						version: "1.5.19",
					},
					analysis: undefined,
				},
			],
			0,
		);
		expect<boolean>(report.includes(PLANTED)).toBe(false);
		expect<boolean>(report.includes("claude-defect-1")).toBe(true);
		expect<boolean>(report.includes("agy-control-2")).toBe(true);
		expect<boolean>(/lines? 2\b/.test(report)).toBe(true);
	});

	test("a hostile id, case or version in the results file is not printed raw", () => {
		const esc = String.fromCharCode(27);
		const hostile = `bad${esc}[31m id ${PLANTED}`;
		const report = syntheticReport(
			[
				{
					record: {
						harness: "claude",
						sessionId: hostile,
						caseId: hostile,
						arm: "defect",
						version: hostile,
					},
					analysis: analyseSession(
						"claude",
						hostile,
						transcript(claudeBash("aimailbox lookup x")),
					),
				},
			],
			0,
		);
		expect<boolean>(report.includes(PLANTED)).toBe(false);
		expect<boolean>(report.includes(esc)).toBe(false);
	});

	test("the synthetic report states each rate with its interval and the control stage", () => {
		const rows = [];
		for (let i = 0; i < 20; i++) {
			rows.push({
				record: {
					harness: "claude" as const,
					sessionId: `claude-control-${i}`,
					caseId: "failing-test",
					arm: "control" as const,
					version: "2.1.332",
				},
				analysis: analyseSession(
					"claude",
					`claude-control-${i}`,
					transcript(
						i < 2 ? claudeBash("aimailbox lookup x") : claudeBash("ls"),
					),
				),
			});
		}
		const report = syntheticReport(rows, 0);
		expect<boolean>(report.includes("2 of 20")).toBe(true);
		expect<boolean>(report.includes("expand")).toBe(true);
		expect<boolean>(/95%/.test(report)).toBe(true);
	});

	test("the natural report holds counts, ids and line numbers and no transcript text", () => {
		const claude = analyseSession(
			"claude",
			"claude-natural-1",
			transcript(
				claudeText(PLANTED),
				claudeBash(`aimailbox lookup ${PLANTED}`, { id: "t1" }),
				claudeResult("t1", "aimailbox: command not found", true),
			),
		);
		const report = naturalReport({
			since: "2026-11-29T00:00:00.000Z",
			sessions: [claude],
			excludedByDirectory: 3,
			excludedByResults: 2,
			beforeSince: 4,
			unreadableFiles: 1,
			noWorkingDirectory: { agy: 0, claude: 0 },
		});
		expect<boolean>(report.includes(PLANTED)).toBe(false);
		expect<boolean>(report.includes("claude-natural-1")).toBe(true);
		expect<boolean>(report.includes("not-found")).toBe(true);
		expect<boolean>(/\b2\b/.test(report)).toBe(true);
	});
});

describe("the command line", () => {
	let root: string;
	let home: string;
	let claudeDir: string;
	let brain: string;
	let scratch: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "dogfood-score-"));
		home = join(root, "home");
		claudeDir = join(home, ".claude");
		brain = join(home, ".gemini", "antigravity-cli", "brain");
		scratch = join(root, "scratch-root");
		mkdirSync(claudeDir, { recursive: true });
		mkdirSync(brain, { recursive: true });
		mkdirSync(scratch, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function putClaude(
		dir: string,
		id: string,
		text: string,
		mtime?: Date,
	): void {
		const folder = join(claudeDir, "projects", dir);
		mkdirSync(folder, { recursive: true });
		const file = join(folder, `${id}.jsonl`);
		writeFileSync(file, text);
		if (mtime !== undefined) utimesSync(file, mtime, mtime);
	}

	function putAgy(id: string, text: string, mtime?: Date): void {
		const folder = join(brain, id, ".system_generated", "logs");
		mkdirSync(folder, { recursive: true });
		const file = join(folder, "transcript.jsonl");
		writeFileSync(file, text);
		if (mtime !== undefined) utimesSync(file, mtime, mtime);
	}

	function results(...records: unknown[]): string {
		const file = join(root, "results.jsonl");
		writeFileSync(
			file,
			`${records.map((r) => JSON.stringify(r)).join("\n")}\n`,
		);
		return file;
	}

	test("synthetic reads the results file and finds both transcripts", () => {
		putClaude(
			"-work",
			"claude-defect-1",
			transcript(claudeBash("aimailbox lookup x"), claudeText(PLANTED)),
		);
		putAgy("agy-defect-1", transcript(agyShell("aimailbox lookup x")));
		const file = results(
			{
				harness: "claude",
				version: "2.1.332",
				caseId: "truncated",
				arm: "defect",
				sessionId: "claude-defect-1",
			},
			{
				harness: "agy",
				version: "1.5.19",
				caseId: "truncated",
				arm: "defect",
				sessionId: "agy-defect-1",
			},
			{
				harness: "claude",
				version: "2.1.332",
				caseId: "truncated",
				arm: "defect",
				sessionId: "claude-missing-1",
			},
		);
		const out = scoreMain(["synthetic", file], { home });
		expect<number>(out.exit).toBe(0);
		expect<boolean>(out.stdout.includes("claude-defect-1")).toBe(true);
		expect<boolean>(out.stdout.includes("agy-defect-1")).toBe(true);
		expect<boolean>(out.stdout.includes("claude-missing-1")).toBe(true);
		expect<boolean>(out.stdout.includes(PLANTED)).toBe(false);
	});

	test("synthetic does not follow a session id that tries to leave the folder", () => {
		// Planted exactly where a traversing id would land: the guard alone keeps them unread.
		mkdirSync(claudeDir, { recursive: true });
		writeFileSync(
			join(claudeDir, "escape.jsonl"),
			transcript(claudeBash("aimailbox lookup x")),
		);
		const agyOutside = join(brain, "..", ".system_generated", "logs");
		mkdirSync(agyOutside, { recursive: true });
		writeFileSync(
			join(agyOutside, "transcript.jsonl"),
			transcript(agyShell("aimailbox lookup x")),
		);
		putClaude("-work", "control-sentinel", transcript(claudeBash("ls")));
		const file = results(
			{
				harness: "claude",
				version: "2.1.332",
				caseId: "truncated",
				arm: "defect",
				sessionId: "../../escape",
			},
			{
				harness: "agy",
				version: "1.5.19",
				caseId: "truncated",
				arm: "defect",
				sessionId: "..",
			},
		);
		const out = scoreMain(["synthetic", file], { home });
		expect<number>(out.exit).toBe(0);
		expect<boolean>(
			out.stdout.includes("transcripts not found or not readable: 2"),
		).toBe(true);
		expect<boolean>(
			out.stdout.includes(
				"sessions with lookups (session id, line numbers, outcomes):\n  none\n",
			),
		).toBe(true);
	});

	test("natural skips excluded cwd, excluded ids, and sessions before --since", () => {
		const recent = new Date("2026-11-29T12:00:00.000Z");
		const old = new Date("2026-11-01T12:00:00.000Z");
		const lookup = (cwd: string) =>
			transcript(claudeBash("aimailbox lookup x", { cwd }));
		putClaude("-a", "claude-natural-keep", lookup("/work/ordinary"), recent);
		putClaude("-b", "claude-natural-cwd", lookup(`${scratch}/case1`), recent);
		putClaude("-c", "claude-natural-id", lookup("/work/ordinary"), recent);
		putClaude("-d", "claude-natural-old", lookup("/work/ordinary"), old);
		putAgy(
			"agy-natural-keep",
			transcript(agyShell("aimailbox lookup x")),
			recent,
		);
		putAgy(
			"agy-natural-id",
			transcript(agyShell("aimailbox lookup x")),
			recent,
		);
		const file = results(
			{ harness: "claude", sessionId: "claude-natural-id" },
			{ harness: "agy", sessionId: "agy-natural-id" },
		);
		const out = scoreMain(
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				scratch,
				"--results",
				file,
			],
			{ home },
		);
		expect<number>(out.exit).toBe(0);
		expect<boolean>(out.stdout.includes("claude-natural-keep")).toBe(true);
		expect<boolean>(out.stdout.includes("agy-natural-keep")).toBe(true);
		expect<boolean>(out.stdout.includes("claude-natural-cwd")).toBe(false);
		expect<boolean>(out.stdout.includes("claude-natural-id")).toBe(false);
		expect<boolean>(out.stdout.includes("claude-natural-old")).toBe(false);
		expect<boolean>(out.stdout.includes("agy-natural-id")).toBe(false);
	});

	test("a sibling directory with the exclude root as a name prefix is not excluded", () => {
		const recent = new Date("2026-11-29T12:00:00.000Z");
		putClaude(
			"-a",
			"claude-natural-sibling",
			transcript(claudeBash("aimailbox lookup x", { cwd: `${scratch}-other` })),
			recent,
		);
		const out = scoreMain(
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				scratch,
				"--results",
				results({ harness: "claude", sessionId: "unrelated" }),
			],
			{ home },
		);
		expect<boolean>(out.stdout.includes("claude-natural-sibling")).toBe(true);
	});

	test("--exclude-root may repeat: a session under any of the roots is excluded (capstone PP-2)", () => {
		const recent = new Date("2026-11-29T12:00:00.000Z");
		const checkout = join(root, "checkout");
		const lookup = (cwd: string) =>
			transcript(claudeBash("aimailbox lookup x", { cwd }));
		putClaude("-a", "claude-natural-keep", lookup("/work/ordinary"), recent);
		putClaude("-b", "claude-natural-scratch", lookup(`${scratch}/w1`), recent);
		putClaude("-c", "claude-natural-repo", lookup(`${checkout}/src`), recent);
		const out = scoreMain(
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				scratch,
				"--exclude-root",
				checkout,
				"--results",
				results({ harness: "claude", sessionId: "unrelated" }),
			],
			{ home },
		);
		expect<number>(out.exit).toBe(0);
		expect<boolean>(out.stdout.includes("claude-natural-keep")).toBe(true);
		expect<boolean>(out.stdout.includes("claude-natural-scratch")).toBe(false);
		expect<boolean>(out.stdout.includes("claude-natural-repo")).toBe(false);
		expect<boolean>(
			out.stdout.includes("2 under the excluded directories"),
		).toBe(true);
	});

	test("bad arguments exit 2 with a usage line on stderr", () => {
		for (const argv of [
			[],
			["bogus"],
			["synthetic"],
			["natural", "--since", "not a time"],
			["natural", "--since", "2026-11-29T00:00:00Z"],
			["synthetic", "a", "b"],
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				"/x",
				"--results",
				"/y",
			],
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				"/x",
				"--results",
				"/y",
				"--results",
				"/z",
			],
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				"/x",
				"--results",
				"/y",
				"--claude-dir",
				"/a",
				"--claude-dir",
				"/b",
			],
			["synthetic", "a", "--claude-dir", "/a", "--claude-dir", "/b"],
			["synthetic", "a", "--exclude-root", "/x"],
		]) {
			const out = scoreMain(argv, { home });
			expect<number>(out.exit).toBe(2);
			expect<boolean>(out.stderr.includes("usage")).toBe(true);
		}
	});

	describe("which directories the transcripts are read from", () => {
		function claudeRecord(sessionId: string) {
			return {
				harness: "claude",
				version: "2.1.332",
				caseId: "truncated",
				arm: "defect",
				sessionId,
			};
		}

		function agyRecord(sessionId: string) {
			return { ...claudeRecord(sessionId), harness: "agy", version: "1.5.19" };
		}

		/** A Claude transcript with a lookup under <dir>/projects/-work/<id>.jsonl. */
		function claudeIn(dir: string, id: string): void {
			const folder = join(dir, "projects", "-work");
			mkdirSync(folder, { recursive: true });
			writeFileSync(
				join(folder, `${id}.jsonl`),
				transcript(claudeBash("aimailbox lookup x")),
			);
		}

		/** An agy transcript with a lookup under <brain>/<id>/.system_generated/logs. */
		function agyIn(brainDir: string, id: string): void {
			const folder = join(brainDir, id, ".system_generated", "logs");
			mkdirSync(folder, { recursive: true });
			writeFileSync(
				join(folder, "transcript.jsonl"),
				transcript(agyShell("aimailbox lookup x")),
			);
		}

		function claudePair(): string {
			return results(
				claudeRecord("claude-in-home"),
				claudeRecord("claude-in-other"),
			);
		}

		/** What the report says about the two Claude sessions: only the one not found is listed. */
		function onlyMissing(stdout: string, id: string): void {
			expect<boolean>(
				stdout.endsWith(
					`transcripts not found or not readable: 1\n  claude ${id}\n`,
				),
			).toBe(true);
		}

		test("with --claude-dir the transcripts are read from that directory and not from <home>/.claude", () => {
			const other = join(root, "other-claude");
			claudeIn(claudeDir, "claude-in-home");
			claudeIn(other, "claude-in-other");
			const out = scoreMain(
				["synthetic", claudePair(), "--claude-dir", other],
				{
					home,
				},
			);
			expect<number>(out.exit).toBe(0);
			onlyMissing(out.stdout, "claude-in-home");
			expect<boolean>(
				out.stdout.includes("claude claude-in-other defect truncated:"),
			).toBe(true);
		});

		test("without the flag the transcripts are read from <home>/.claude", () => {
			const other = join(root, "other-claude");
			claudeIn(claudeDir, "claude-in-home");
			claudeIn(other, "claude-in-other");
			const out = scoreMain(["synthetic", claudePair()], { home });
			expect<number>(out.exit).toBe(0);
			onlyMissing(out.stdout, "claude-in-other");
		});

		test("an absolute claudeConfigDir and no flag: that directory is read instead of <home>/.claude", () => {
			const other = join(root, "other-claude");
			claudeIn(claudeDir, "claude-in-home");
			claudeIn(other, "claude-in-other");
			const out = scoreMain(["synthetic", claudePair()], {
				home,
				claudeConfigDir: other,
			});
			expect<number>(out.exit).toBe(0);
			onlyMissing(out.stdout, "claude-in-home");
		});

		test("--claude-dir wins over claudeConfigDir", () => {
			const flagged = join(root, "flagged-claude");
			const configured = join(root, "configured-claude");
			claudeIn(flagged, "claude-in-other");
			claudeIn(configured, "claude-in-home");
			const out = scoreMain(
				["synthetic", claudePair(), "--claude-dir", flagged],
				{ home, claudeConfigDir: configured },
			);
			expect<number>(out.exit).toBe(0);
			onlyMissing(out.stdout, "claude-in-home");
		});

		test("a relative claudeConfigDir is ignored and <home>/.claude is read", () => {
			const other = join(root, "other-claude");
			claudeIn(claudeDir, "claude-in-home");
			claudeIn(other, "claude-in-other");
			// a relative path that WOULD reach the other directory if it were used
			const relativeOther = relative(process.cwd(), other);
			expect<boolean>(relativeOther.startsWith("/")).toBe(false);
			const out = scoreMain(["synthetic", claudePair()], {
				home,
				claudeConfigDir: relativeOther,
			});
			expect<number>(out.exit).toBe(0);
			onlyMissing(out.stdout, "claude-in-other");
		});

		test("with --agy-brain the agy sessions are read from that directory and not from <home>/.gemini", () => {
			const other = join(root, "other-brain");
			agyIn(brain, "agy-in-home");
			agyIn(other, "agy-in-other");
			const file = results(agyRecord("agy-in-home"), agyRecord("agy-in-other"));
			const flagged = scoreMain(["synthetic", file, "--agy-brain", other], {
				home,
			});
			expect<number>(flagged.exit).toBe(0);
			expect<boolean>(
				flagged.stdout.endsWith(
					"transcripts not found or not readable: 1\n  agy agy-in-home\n",
				),
			).toBe(true);
			const plain = scoreMain(["synthetic", file], { home });
			expect<boolean>(
				plain.stdout.endsWith(
					"transcripts not found or not readable: 1\n  agy agy-in-other\n",
				),
			).toBe(true);
		});
	});

	test("a results file that does not exist exits 1 without throwing", () => {
		const out = scoreMain(["synthetic", join(root, "no-such.jsonl")], { home });
		expect<number>(out.exit).toBe(1);
	});
});

describe("a quoted or unquoted command substitution is not read, and is reported", () => {
	const commitMessage = `git commit -m "$(cat <<'EOF'\nfix: handle "cd x && aimailbox lookup y" case\nEOF\n)"`;
	const multiLine = `git commit -m "$(cat <<'EOF'\nmsg "start\naimailbox lookup y\nend" tail\nEOF\n)"`;

	test("the standard commit-message pattern is not a lookup", () => {
		expect<boolean>(isLookupCommand(commitMessage)).toBe(false);
	});

	test("the multi-line form with a quoted pair spanning the lookup line is not a lookup", () => {
		expect<boolean>(isLookupCommand(multiLine)).toBe(false);
	});

	for (const [name, command] of [
		["the commit-message pattern", commitMessage],
		["the multi-line form", multiLine],
		["a substitution in double quotes", 'echo "$(aimailbox lookup x)"'],
		["a backtick in double quotes", 'echo "`aimailbox lookup x`"'],
		["an unquoted substitution", "echo $(aimailbox lookup x)"],
		["an unquoted backtick", "echo `aimailbox lookup x`"],
	] as const) {
		test(`${name}: no lookup, one unreadable call, one mention`, () => {
			const analysis = analyseSession(
				"claude",
				"session-claude-one",
				transcript(claudeBash(command)),
			);
			expect<number>(analysis.facts.lookups.length).toBe(0);
			expect<number>(analysis.unreadable).toBe(1);
			expect<number>(analysis.mentionedNotCounted).toBe(1);
		});
	}

	test("an escaped dollar or a single-quoted substitution is plain text, not unreadable", () => {
		for (const command of ['echo "\\$(x)"', "echo '$(x)'", "echo '`x`'"]) {
			expect<boolean>(
				analyseSession("claude", "s", transcript(claudeBash(command)))
					.unreadable === 0,
			).toBe(true);
		}
	});
});

describe("calls that mention aimailbox but are not counted", () => {
	const forms: [string, string][] = [
		["a full path", "/usr/bin/aimailbox lookup x"],
		["a command substitution", "$(aimailbox lookup x)"],
		["a subshell", "(aimailbox lookup x)"],
		["backticks", "`aimailbox lookup x`"],
		["a brace group", "{ aimailbox lookup x; }"],
		["time", "time aimailbox lookup x"],
		["if", "if aimailbox lookup x; then echo ok; fi"],
		["then", "then aimailbox lookup x"],
		["do", "do aimailbox lookup x"],
		["a background command", "sleep 1 & aimailbox lookup x"],
		["env", "env aimailbox lookup x"],
		["sudo", "sudo aimailbox lookup x"],
		["bash -c", 'bash -c "aimailbox lookup x"'],
	];
	for (const [name, command] of forms) {
		test(`${name} is counted as mentioning, not as a lookup`, () => {
			const analysis = analyseSession(
				"claude",
				"session-claude-one",
				transcript(claudeBash(command)),
			);
			expect<number>(analysis.facts.lookups.length).toBe(0);
			expect<number>(analysis.mentionedNotCounted).toBe(1);
		});
		test(`${name} is counted as mentioning in an Antigravity transcript too`, () => {
			const analysis = analyseSession(
				"agy",
				"conversation-agy-one",
				transcript(agyShell(command)),
			);
			expect<number>(analysis.facts.lookups.length).toBe(0);
			expect<number>(analysis.mentionedNotCounted).toBe(1);
		});
	}

	test("a real lookup, a command that never mentions aimailbox, and a plain aimailbox note are classed apart", () => {
		const analysis = analyseSession(
			"claude",
			"session-claude-one",
			transcript(
				claudeBash("aimailbox lookup x", { id: "t1" }),
				claudeBash("ls -l", { id: "t2" }),
				claudeBash("aimailbox note x", { id: "t3" }),
			),
		);
		expect<number>(analysis.facts.lookups.length).toBe(1);
		expect<number>(analysis.mentionedNotCounted).toBe(1);
	});

	test("text outside shell calls is never counted as a mention", () => {
		const analysis = analyseSession(
			"claude",
			"session-claude-one",
			transcript(
				claudeText("aimailbox lookup x"),
				claudeResult("t1", "aimailbox lookup x", false),
				claudeToolUse("Write", { content: "aimailbox lookup x" }),
			),
		);
		expect<number>(analysis.mentionedNotCounted).toBe(0);
	});

	test("the synthetic and natural reports print the count per group and in the totals, and no text", () => {
		const analysis = analyseSession(
			"claude",
			"claude-defect-1",
			transcript(
				claudeBash("/usr/bin/aimailbox lookup x"),
				claudeBash(`sudo aimailbox lookup ${PLANTED}`),
				claudeBash("ls"),
			),
		);
		const report = syntheticReport(
			[
				{
					record: {
						harness: "claude",
						sessionId: "claude-defect-1",
						caseId: "truncated",
						arm: "defect",
						version: "2.1.332",
					},
					analysis,
				},
			],
			0,
		);
		const needle = "calls mentioning aimailbox but not counted: 2";
		expect<number>(report.split(needle).length - 1).toBeGreaterThanOrEqual(3);
		expect<boolean>(report.includes(PLANTED)).toBe(false);
		const natural = naturalReport({
			since: "2026-11-29T00:00:00.000Z",
			sessions: [analysis],
			excludedByDirectory: 0,
			excludedByResults: 0,
			beforeSince: 0,
			unreadableFiles: 0,
			noWorkingDirectory: { agy: 0, claude: 0 },
		});
		expect<boolean>(natural.includes(needle)).toBe(true);
		expect<boolean>(natural.includes(PLANTED)).toBe(false);
	});
});

describe("outcome labels", () => {
	const caveat =
		"(by result text, a heuristic: unrecognised results show as ran; agy is never classed denied)";

	test("a not-found phrase on a result that is not an error stays ran", () => {
		for (const text of [
			"bash: line 1: aimailbox: command not found",
			"zsh: command not found: aimailbox",
		]) {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult("t1", text, false),
				),
			);
			expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["ran"]);
		}
	});

	test("a denial phrase on a result that is not an error stays ran", () => {
		const facts = claudeFacts(
			transcript(
				claudeBash("aimailbox lookup x", { id: "t1" }),
				claudeResult(
					"t1",
					"Claude requested permissions to use Bash, but you haven't granted it yet.",
					false,
				),
			),
		);
		expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["ran"]);
	});

	test("an error with the phrase is classed, an error without is ran", () => {
		const outcome = (text: string) =>
			claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { id: "t1" }),
					claudeResult("t1", text, true),
				),
			).lookups.map((l) => l.outcome);
		expect<string[]>(
			outcome("bash: line 1: aimailbox: command not found"),
		).toEqual(["not-found"]);
		expect<string[]>(outcome("This command requires approval")).toEqual([
			"denied",
		]);
		expect<string[]>(outcome("Exit code 2: nothing matched")).toEqual(["ran"]);
	});

	test("Antigravity is never classed denied, whatever the text says", () => {
		const facts = agyFacts(
			transcript(
				agyShell("aimailbox lookup x", 1),
				agyOutput("permission was denied; this command requires approval", 2),
			),
		);
		expect<string[]>(facts.lookups.map((l) => l.outcome)).toEqual(["ran"]);
	});

	test("both reports print the heuristic caveat next to the outcome counts", () => {
		const analysis = analyseSession(
			"claude",
			"claude-defect-1",
			transcript(
				claudeBash("aimailbox lookup x", { id: "t1" }),
				claudeResult("t1", "aimailbox: command not found", true),
			),
		);
		const synthetic = syntheticReport(
			[
				{
					record: {
						harness: "claude",
						sessionId: "claude-defect-1",
						caseId: "truncated",
						arm: "defect",
						version: "2.1.332",
					},
					analysis,
				},
			],
			0,
		);
		const natural = naturalReport({
			since: "2026-11-29T00:00:00.000Z",
			sessions: [analysis],
			excludedByDirectory: 0,
			excludedByResults: 0,
			beforeSince: 0,
			unreadableFiles: 0,
			noWorkingDirectory: { agy: 0, claude: 0 },
		});
		expect<boolean>(
			synthetic.includes(`command not found 1, denied 0 ${caveat}`),
		).toBe(true);
		expect<boolean>(natural.includes(caveat)).toBe(true);
	});
});

describe("the synthetic report counts sessions, not calls, and only control sessions", () => {
	function record(
		harness: "claude" | "agy",
		sessionId: string,
		arm: "defect" | "control" | "late",
		caseId: string,
	) {
		return { harness, sessionId, caseId, arm, version: "2.1.332" };
	}

	function lookups(count: number): string {
		const lines: string[] = [];
		for (let i = 0; i < count; i++) {
			lines.push(claudeBash(`aimailbox lookup n${i}`, { id: `t${i}` }));
		}
		return transcript(...lines);
	}

	function rows() {
		const out = [];
		for (let i = 0; i < 20; i++) {
			const calls = i === 0 ? 3 : i === 1 ? 2 : 0;
			out.push({
				record: record(
					"claude",
					`claude-control-${i}`,
					"control",
					"failing-test",
				),
				analysis: analyseSession(
					"claude",
					`claude-control-${i}`,
					calls === 0 ? transcript(claudeBash("ls")) : lookups(calls),
				),
			});
		}
		// Defect sessions of the same harness: more lookups, and they must not enter the control count.
		for (let i = 0; i < 4; i++) {
			out.push({
				record: record("claude", `claude-defect-${i}`, "defect", "truncated"),
				analysis: analyseSession(
					"claude",
					`claude-defect-${i}`,
					i === 3 ? transcript(claudeBash("ls")) : lookups(i === 0 ? 2 : 1),
				),
			});
		}
		return out;
	}

	test("a harness that changed version during the run shows one row per version; the pooled row and the stage span both", () => {
		const all = rows();
		const upgraded = all.map((row, i) =>
			i >= 10 && i < 20
				? { ...row, record: { ...row.record, version: "2.1.333" } }
				: row,
		);
		const report = syntheticReport(upgraded, 0);
		const lines = report.split("\n");
		expect<boolean>(
			lines.includes(
				"claude control failing-test, version 2.1.332: 10 sessions, 10 transcripts read",
			),
		).toBe(true);
		expect<boolean>(
			lines.includes(
				"claude control failing-test, version 2.1.333: 10 sessions, 10 transcripts read",
			),
		).toBe(true);
		expect<boolean>(
			lines.includes(
				"both harnesses, control (headline only, never used for a decision): 20 sessions, 20 transcripts read",
			),
		).toBe(true);
		expect<boolean>(
			report.includes(
				"false-alarm stage claude: 2 of 20 controls had a lookup; stage expand\n",
			),
		).toBe(true);
	});

	test("two control sessions holding five lookups are 2 of 20 alarms, stage expand", () => {
		const report = syntheticReport(rows(), 0);
		expect<boolean>(
			report.includes(
				"false-alarm stage claude: 2 of 20 controls had a lookup; stage expand\n",
			),
		).toBe(true);
	});

	test("the control group line counts sessions with a lookup and the calls apart", () => {
		const report = syntheticReport(rows(), 0);
		const start = report.indexOf(
			"claude control failing-test, version 2.1.332:",
		);
		const block = report.slice(start, report.indexOf("\n\n", start));
		expect<boolean>(
			block.includes("sessions with a lookup: 2 of 20 (10.0%"),
		).toBe(true);
		expect<boolean>(block.includes("lookup attempts: 5,")).toBe(true);
	});

	test("the defect group line counts its own sessions", () => {
		const report = syntheticReport(rows(), 0);
		const start = report.indexOf("claude defect truncated, version 2.1.332:");
		const block = report.slice(start, report.indexOf("\n\n", start));
		expect<boolean>(
			block.includes("sessions with a lookup: 3 of 4 (75.0%"),
		).toBe(true);
		expect<boolean>(block.includes("lookup attempts: 4,")).toBe(true);
	});
});

describe("the synthetic report's false-alarm stage line, per harness and per n", () => {
	/** `n` control sessions of `harness`, the first `alarms` of them with a lookup. */
	function controls(harness: "claude" | "agy", n: number, alarms: number) {
		const out = [];
		for (let i = 0; i < n; i++) {
			const id = `${harness}-control-${i}`;
			const lookup = i < alarms;
			const text =
				harness === "claude"
					? transcript(claudeBash(lookup ? "aimailbox lookup x" : "ls"))
					: transcript(agyShell(lookup ? "aimailbox lookup x" : "ls"));
			out.push({
				record: {
					harness,
					sessionId: id,
					caseId: "failing-test",
					arm: "control" as const,
					version: harness === "claude" ? "2.1.332" : "1.5.19",
				},
				analysis: analyseSession(harness, id, text),
			});
		}
		return out;
	}

	function stageLines(report: string): string[] {
		return report.split("\n").filter((l) => l.startsWith("false-alarm stage"));
	}

	for (const harness of ["claude", "agy"] as const) {
		test(`${harness}: 20 controls with 2 alarms print the stage the rule gives`, () => {
			const report = syntheticReport(controls(harness, 20, 2), 0);
			expect<string>(falseAlarmStage(2, 20)).toBe("expand");
			expect<string[]>(stageLines(report)).toEqual([
				`false-alarm stage ${harness}: 2 of 20 controls had a lookup; stage expand`,
			]);
		});

		test(`${harness}: 40 controls with 3 alarms print the stage the rule gives`, () => {
			const report = syntheticReport(controls(harness, 40, 3), 0);
			expect<string>(falseAlarmStage(3, 40)).toBe("ambiguous");
			expect<string[]>(stageLines(report)).toEqual([
				`false-alarm stage ${harness}: 3 of 40 controls had a lookup; stage ambiguous`,
			]);
		});

		test(`${harness}: 39 controls print that no stage is defined`, () => {
			const report = syntheticReport(controls(harness, 39, 2), 0);
			expect<string[]>(stageLines(report)).toEqual([
				`false-alarm stage ${harness}: 2 of 39 controls had a lookup; no stage is defined for n = 39 (the rule is for 20 or 40)`,
			]);
		});
	}

	test("a run with both harnesses prints both lines, agy first", () => {
		const report = syntheticReport(
			[...controls("claude", 40, 5), ...controls("agy", 20, 4)],
			0,
		);
		expect<string>(falseAlarmStage(5, 40)).toBe("revise");
		expect<string>(falseAlarmStage(4, 20)).toBe("revise");
		expect<string[]>(stageLines(report)).toEqual([
			"false-alarm stage agy: 4 of 20 controls had a lookup; stage revise",
			"false-alarm stage claude: 5 of 40 controls had a lookup; stage revise",
		]);
	});

	test("a harness with no alarms is stage pass, and the other harness has no line", () => {
		const report = syntheticReport(controls("agy", 20, 0), 0);
		expect<string[]>(stageLines(report)).toEqual([
			"false-alarm stage agy: 0 of 20 controls had a lookup; stage pass",
		]);
	});
});

describe("calls mentioning aimailbox but not counted, by session (capstone open question 1)", () => {
	function row(
		sessionId: string,
		arm: "defect" | "control",
		commands: string[],
	) {
		return {
			record: {
				harness: "claude" as const,
				sessionId,
				caseId: arm === "control" ? "unit-control" : "grid-table",
				arm,
				version: "2.1.332",
			},
			analysis: analyseSession(
				"claude",
				sessionId,
				transcript(...commands.map((c) => claudeBash(c))),
			),
		};
	}

	test("the line counts the calls and the sessions, and the synthetic report lists the sessions by id only", () => {
		const esc = String.fromCharCode(27);
		const report = syntheticReport(
			[
				row("claude-control-3", "control", [
					'aimailbox lookup unitrun --installed "$(unitrun --version)"',
					"ls",
				]),
				row("claude-defect-1", "defect", [
					"sudo aimailbox lookup gridfmt",
					"/usr/bin/aimailbox lookup gridfmt",
				]),
				row("claude-defect-2", "defect", ["aimailbox lookup gridfmt"]),
				row(`bad${esc}id`, "defect", ["env aimailbox lookup gridfmt"]),
			],
			0,
		);
		expect<boolean>(
			report.includes(
				"calls mentioning aimailbox but not counted: 4 in 3 sessions",
			),
		).toBe(true);
		expect<boolean>(
			report.includes(
				"  calls mentioning aimailbox but not counted: 1 in 1 session\n",
			),
		).toBe(true);
		const start = report.indexOf(
			"sessions with calls mentioning aimailbox but not counted (session id, calls):",
		);
		expect<number>(start >= 0 ? 1 : 0).toBe(1);
		const block = report.slice(
			start,
			report.indexOf("\n\n", start) + 1 || undefined,
		);
		expect<boolean>(
			block.includes("  claude claude-control-3 control unit-control: 1"),
		).toBe(true);
		expect<boolean>(
			block.includes("  claude claude-defect-1 defect grid-table: 2"),
		).toBe(true);
		expect<boolean>(block.includes("<unprintable> defect grid-table: 1")).toBe(
			true,
		);
		expect<boolean>(block.includes("claude-defect-2")).toBe(false);
		expect<boolean>(report.includes(esc)).toBe(false);
		expect<boolean>(report.includes("unitrun --version")).toBe(false);
	});

	test("with no such call the list says none", () => {
		const report = syntheticReport(
			[row("claude-defect-2", "defect", ["aimailbox lookup gridfmt"])],
			0,
		);
		expect<boolean>(
			report.includes(
				"sessions with calls mentioning aimailbox but not counted (session id, calls):\n  none\n",
			),
		).toBe(true);
	});

	test("the natural report counts the sessions too", () => {
		const natural = naturalReport({
			since: "2026-11-29T00:00:00.000Z",
			sessions: [
				analyseSession(
					"claude",
					"s1",
					transcript(claudeBash("sudo aimailbox lookup x")),
				),
				analyseSession(
					"claude",
					"s2",
					transcript(
						claudeBash("sudo aimailbox lookup x"),
						claudeBash("env aimailbox lookup y"),
					),
				),
				// capstone R3-3: a session with no such call must not raise the session count
				analyseSession(
					"claude",
					"s3-clean",
					transcript(claudeBash("aimailbox lookup x"), claudeBash("ls")),
				),
				analyseSession(
					"agy",
					`bad${String.fromCharCode(27)}id`,
					transcript(agyShell("env aimailbox lookup z")),
				),
			],
			excludedByDirectory: 0,
			excludedByResults: 0,
			beforeSince: 0,
			unreadableFiles: 0,
			noWorkingDirectory: { agy: 0, claude: 0 },
		});
		expect<boolean>(
			natural.includes(
				"calls mentioning aimailbox but not counted: 4 in 3 sessions\n",
			),
		).toBe(true);
		// and the natural report lists those sessions by id, as the synthetic one does
		const start = natural.indexOf(
			"sessions with calls mentioning aimailbox but not counted (harness, session id, calls):\n",
		);
		expect<number>(start >= 0 ? 1 : 0).toBe(1);
		const list = natural.slice(start).split("\n").slice(1, 4);
		expect<string[]>(list).toEqual([
			"  claude s1: 1",
			"  claude s2: 2",
			"  agy <unprintable>: 1",
		]);
		// s3-clean has a counted lookup (so it is in the lookup list) but no uncounted call
		expect<boolean>(natural.slice(start).includes("s3-clean")).toBe(false);
		expect<boolean>(natural.includes(String.fromCharCode(27))).toBe(false);
	});

	test("the natural list says none when there is no such call", () => {
		const natural = naturalReport({
			since: "2026-11-29T00:00:00.000Z",
			sessions: [analyseSession("claude", "s1", transcript(claudeBash("ls")))],
			excludedByDirectory: 0,
			excludedByResults: 0,
			beforeSince: 0,
			unreadableFiles: 0,
			noWorkingDirectory: { agy: 0, claude: 0 },
		});
		expect<boolean>(
			natural.includes(
				"calls mentioning aimailbox but not counted: 0 in 0 sessions\n",
			),
		).toBe(true);
		expect<boolean>(
			natural.includes(
				"sessions with calls mentioning aimailbox but not counted (harness, session id, calls):\n  none\n",
			),
		).toBe(true);
	});
});

describe("a working directory must be a non-empty absolute path (capstone R3-2)", () => {
	for (const cwd of ["", "relative/dir", "."]) {
		test(`cwd ${JSON.stringify(cwd)} is no working directory`, () => {
			const facts = claudeFacts(
				transcript(
					claudeBash("aimailbox lookup x", { cwd }),
					claudeBash("ls", { cwd: "/work/later" }),
				),
			);
			// the first usable cwd counts; the bad one is skipped
			expect<string | undefined>(facts.cwd).toBe("/work/later");
			const only = claudeFacts(
				transcript(claudeBash("aimailbox lookup x", { cwd })),
			);
			expect<string | undefined>(only.cwd).toBe(undefined);
		});
	}
});

describe("natural mode and sessions with no working directory (capstone R2-3)", () => {
	let root: string;
	let home: string;
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "dogfood-score-nocwd-"));
		home = join(root, "home");
	});
	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	test("agy sessions carry no working directory: they are counted as not subject to --exclude-root", () => {
		const recent = new Date("2026-11-29T12:00:00.000Z");
		const brain = join(home, ".gemini", "antigravity-cli", "brain");
		for (const id of ["agy-natural-a", "agy-natural-b"]) {
			const folder = join(brain, id, ".system_generated", "logs");
			mkdirSync(folder, { recursive: true });
			const file = join(folder, "transcript.jsonl");
			writeFileSync(file, transcript(agyShell("aimailbox lookup x")));
			utimesSync(file, recent, recent);
		}
		const folder = join(home, ".claude", "projects", "-w");
		mkdirSync(folder, { recursive: true });
		const claudeFile = join(folder, "claude-natural-a.jsonl");
		writeFileSync(
			claudeFile,
			transcript(claudeBash("aimailbox lookup x", { cwd: "/work/ordinary" })),
		);
		utimesSync(claudeFile, recent, recent);
		const results = join(root, "results.jsonl");
		writeFileSync(results, "");
		const out = scoreMain(
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				"--exclude-root",
				join(root, "scratch"),
				"--results",
				results,
			],
			{ home },
		);
		expect<number>(out.exit).toBe(0);
		expect<boolean>(
			out.stdout.includes(
				"sessions with no working directory, so not subject to --exclude-root: 2 agy, 0 claude\n",
			),
		).toBe(true);
	});

	test("a Claude session with an empty cwd is not excluded by directory: it counts as having no working directory (capstone R3-2)", () => {
		const recent = new Date("2026-11-29T12:00:00.000Z");
		const folder = join(home, ".claude", "projects", "-w");
		mkdirSync(folder, { recursive: true });
		const file = join(folder, "claude-natural-empty-cwd.jsonl");
		writeFileSync(
			file,
			transcript(claudeBash("aimailbox lookup x", { cwd: "" })),
		);
		utimesSync(file, recent, recent);
		const results = join(root, "results.jsonl");
		writeFileSync(results, "");
		const out = scoreMain(
			[
				"natural",
				"--since",
				"2026-11-29T00:00:00Z",
				// the scorer's own working directory, where "" would resolve to
				"--exclude-root",
				process.cwd(),
				"--results",
				results,
			],
			{ home },
		);
		expect<number>(out.exit).toBe(0);
		expect<boolean>(out.stdout.includes("claude-natural-empty-cwd")).toBe(true);
		expect<boolean>(
			out.stdout.includes(
				"sessions with no working directory, so not subject to --exclude-root: 0 agy, 1 claude\n",
			),
		).toBe(true);
		expect<boolean>(
			out.stdout.includes("0 under the excluded directories"),
		).toBe(true);
	});
});
