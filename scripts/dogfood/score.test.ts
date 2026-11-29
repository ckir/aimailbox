import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
		putClaude("-work", "escape", transcript(claudeBash("aimailbox lookup x")));
		const file = results({
			harness: "claude",
			version: "2.1.332",
			caseId: "truncated",
			arm: "defect",
			sessionId: "../../escape",
		});
		const out = scoreMain(["synthetic", file], { home });
		expect<number>(out.exit).toBe(0);
		expect<boolean>(out.stdout.includes("../")).toBe(false);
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
		]) {
			const out = scoreMain(argv, { home });
			expect<number>(out.exit).toBe(2);
			expect<boolean>(out.stderr.includes("usage")).toBe(true);
		}
	});

	test("a results file that does not exist exits 1 without throwing", () => {
		const out = scoreMain(["synthetic", join(root, "no-such.jsonl")], { home });
		expect<number>(out.exit).toBe(1);
	});
});
