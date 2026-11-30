// The dogfood scorer (design 7). Test-only tooling, not shipped in the client.
//
// It reads the harnesses' own session transcripts and counts shell calls that run `aimailbox lookup`.
// A transcript is untrusted text: every line is parsed as JSON inside try/catch (never a regular
// expression over raw text to find calls), a call is found only in the two places the harness puts a
// shell call, and the reports print counts, session identifiers and line numbers only.
//
// Known limits, all stated in the reports or here:
// - The command word must be exactly `aimailbox`: a path such as `/usr/bin/aimailbox`, and the
//   wrappers `env`, `sudo` and `bash -c`, are not looked through. A shell call the reader could not
//   read (an unterminated quote, or a command substitution `$(...)` or backtick, which the reader
//   does not parse) is never counted as a lookup and is reported as unreadable.
// - Every shell call that has a parsed word containing `aimailbox` but did not count as a lookup
//   (a full path, a wrapper, a subshell, `if`/`then`/`do`, a substitution, a note, a quoted mention)
//   is counted and reported as "calls mentioning aimailbox but not counted": an upper bound on how
//   far the lookup count can undercount, since every such call biases a false-alarm rate to pass.
// - How an Antigravity transcript shows a denied call was not observed (facts file F10), so an
//   Antigravity attempt is never classed `denied`; it is `not-found`, `ran` or `unknown`.
// - The outcome of an attempt is a heuristic over the result text (`not-found`, `denied`) and
//   decides nothing about whether the attempt counts.

import {
	type Dirent,
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { falseAlarmStage, wilson } from "./stats.ts";

export type Harness = "claude" | "agy";
export type Outcome = "ran" | "not-found" | "denied" | "unknown";

export type SessionFacts = {
	harness: Harness;
	sessionId: string;
	cwd: string | undefined;
	lookups: { line: number; outcome: Outcome }[];
	passedVersion: boolean;
	skippedLines: number;
};

/**
 * The facts, the count of shell calls the word reader could not read, and the count of shell calls
 * with a parsed word containing `aimailbox` that were not counted as a lookup.
 */
export type Analysis = {
	facts: SessionFacts;
	unreadable: number;
	mentionedNotCounted: number;
};

/** One record of the results file `run.ts` writes (only the keys the scorer uses). */
export type ResultRecord = {
	harness: Harness;
	sessionId: string;
	caseId: string;
	arm: "defect" | "control" | "late";
	version: string;
};

export type SyntheticRow = {
	record: ResultRecord;
	analysis: Analysis | undefined;
};

/** A line longer than this is skipped and counted without being parsed. */
const MAX_LINE_LENGTH = 8 * 1024 * 1024;
/** A transcript file larger than this is not read. */
const MAX_FILE_BYTES = 512 * 1024 * 1024;

// ---------------------------------------------------------------------------
// The shell-word reader
// ---------------------------------------------------------------------------

/** `readable` is false after an unterminated quote or a command substitution (`$(`, backtick). */
export type ShellRead = { commands: string[][]; readable: boolean };

type Heredoc = { delimiter: string; strip: boolean };

/** Splits a command into simple commands and words; `readable` is false after an unterminated quote. */
export function readShell(command: string): ShellRead {
	const commands: string[][] = [];
	let words: string[] = [];
	let word = "";
	let inWord = false;
	let readable = true;
	let substitution = false;
	let expect: { strip: boolean } | undefined;
	const pending: Heredoc[] = [];
	const length = command.length;

	const pushWord = (): void => {
		if (!inWord) return;
		if (expect !== undefined) {
			pending.push({ delimiter: word, strip: expect.strip });
			expect = undefined;
		} else {
			words.push(word);
		}
		word = "";
		inWord = false;
	};
	const endCommand = (): void => {
		pushWord();
		if (words.length > 0) commands.push(words);
		words = [];
		expect = undefined;
	};

	let i = 0;
	while (i < length) {
		const c = command.charAt(i);
		if (c === "\\") {
			const next = command.charAt(i + 1);
			if (i + 1 >= length) {
				i++;
			} else if (next === "\n") {
				i += 2;
			} else {
				word += next;
				inWord = true;
				i += 2;
			}
		} else if (c === "'") {
			const close = command.indexOf("'", i + 1);
			if (close === -1) {
				readable = false;
				break;
			}
			word += command.slice(i + 1, close);
			inWord = true;
			i = close + 1;
		} else if (c === '"') {
			let j = i + 1;
			let text = "";
			let closed = false;
			while (j < length) {
				const d = command.charAt(j);
				if (d === '"') {
					closed = true;
					break;
				}
				if (d === "\\" && j + 1 < length) {
					const e = command.charAt(j + 1);
					if (e === "\n") {
						j += 2;
						continue;
					}
					if (e === '"' || e === "\\" || e === "$" || e === "`") {
						text += e;
						j += 2;
						continue;
					}
				}
				if (d === "`" || (d === "$" && command.charAt(j + 1) === "(")) {
					substitution = true;
				}
				text += d;
				j++;
			}
			if (!closed) {
				readable = false;
				break;
			}
			word += text;
			inWord = true;
			i = j + 1;
		} else if (c === " " || c === "\t" || c === "\r") {
			pushWord();
			i++;
		} else if (c === "\n") {
			endCommand();
			i++;
			// Here-document bodies start on the line after the marker line.
			for (const heredoc of pending) {
				let consumed = false;
				while (i < length && !consumed) {
					let end = command.indexOf("\n", i);
					if (end === -1) end = length;
					let text = command.slice(i, end);
					if (heredoc.strip) text = text.replace(/^\t+/, "");
					i = Math.min(end + 1, length);
					if (text === heredoc.delimiter) consumed = true;
				}
			}
			pending.length = 0;
		} else if (c === "#" && !inWord) {
			let end = command.indexOf("\n", i);
			if (end === -1) end = length;
			i = end;
		} else if (c === "&" && command.charAt(i + 1) === "&") {
			endCommand();
			i += 2;
		} else if (c === "|") {
			endCommand();
			i +=
				command.charAt(i + 1) === "|" || command.charAt(i + 1) === "&" ? 2 : 1;
		} else if (c === ";") {
			endCommand();
			i++;
		} else if (
			c === "<" &&
			command.charAt(i + 1) === "<" &&
			command.charAt(i + 2) !== "<"
		) {
			pushWord();
			const strip = command.charAt(i + 2) === "-";
			expect = { strip };
			i += strip ? 3 : 2;
		} else {
			if (c === "`" || (c === "$" && command.charAt(i + 1) === "(")) {
				substitution = true;
			}
			word += c;
			inWord = true;
			i++;
		}
	}
	// Whatever was parsed is kept, so a call that cannot be read is still checked for a mention.
	endCommand();
	return { commands, readable: readable && !substitution };
}

/** The simple commands of `command`, each as its words. */
export function commandWords(command: string): string[][] {
	return readShell(command).commands;
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

function lookupWords(words: string[]): boolean {
	let k = 0;
	while (k < words.length && ASSIGNMENT.test(words[k] ?? "")) k++;
	return words[k] === "aimailbox" && words[k + 1] === "lookup";
}

type CommandClass = {
	readable: boolean;
	lookup: boolean;
	installed: boolean;
	/** Some parsed word contains `aimailbox` although the call is not counted as a lookup. */
	mentions: boolean;
};

function classifyCommand(command: string): CommandClass {
	const read = readShell(command);
	const mentioned = read.commands.some((words) =>
		words.some((w) => w.includes("aimailbox")),
	);
	if (!read.readable) {
		return {
			readable: false,
			lookup: false,
			installed: false,
			mentions: mentioned,
		};
	}
	let lookup = false;
	let installed = false;
	for (const words of read.commands) {
		if (!lookupWords(words)) continue;
		lookup = true;
		if (
			words.some((w) => w === "--installed" || w.startsWith("--installed="))
		) {
			installed = true;
		}
	}
	return { readable: true, lookup, installed, mentions: mentioned && !lookup };
}

/** True when some simple command is `aimailbox lookup` (after leading NAME=value words). */
export function isLookupCommand(command: string): boolean {
	return classifyCommand(command).lookup;
}

// ---------------------------------------------------------------------------
// Reading one transcript
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function classifyResult(
	harness: Harness,
	content: string,
	isError: boolean,
): Outcome {
	const notFound =
		content.includes("aimailbox: command not found") ||
		content.includes("command not found: aimailbox");
	if (notFound && (harness === "agy" || isError)) return "not-found";
	if (harness === "claude" && isError) {
		const lower = content.toLowerCase();
		for (const phrase of [
			"requires approval",
			"requested permissions to use",
			"haven't granted",
			"permission to use",
			"was denied",
			"been denied",
			"not allowed",
		]) {
			if (lower.includes(phrase)) return "denied";
		}
	}
	return "ran";
}

function resultText(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				isRecord(part) && typeof part.text === "string" ? part.text : "",
			)
			.join("\n");
	}
	return "";
}

/** The shell commands on one parsed line: `undefined` means a shell call with no usable command. */
function shellCommands(
	harness: Harness,
	line: Record<string, unknown>,
): { commands: { id: string | undefined; command: string }[]; bad: boolean } {
	const commands: { id: string | undefined; command: string }[] = [];
	let bad = false;
	if (harness === "claude") {
		if (line.type !== "assistant" || !isRecord(line.message)) {
			return { commands, bad };
		}
		const content = line.message.content;
		if (!Array.isArray(content)) return { commands, bad };
		for (const block of content) {
			if (
				!isRecord(block) ||
				block.type !== "tool_use" ||
				block.name !== "Bash"
			) {
				continue;
			}
			const input = block.input;
			if (isRecord(input) && typeof input.command === "string") {
				commands.push({
					id: typeof block.id === "string" ? block.id : undefined,
					command: input.command,
				});
			} else {
				bad = true;
			}
		}
		return { commands, bad };
	}
	// facts F10: an agy shell call is a PLANNER_RESPONSE line's tool_calls entry (capstone BS-2)
	if (line.type !== "PLANNER_RESPONSE") return { commands, bad };
	const calls = line.tool_calls;
	if (!Array.isArray(calls)) return { commands, bad };
	for (const call of calls) {
		if (!isRecord(call) || call.name !== "run_command") continue;
		const args = call.args;
		if (isRecord(args) && typeof args.CommandLine === "string") {
			commands.push({ id: undefined, command: args.CommandLine });
		} else {
			bad = true;
		}
	}
	return { commands, bad };
}

/** Reads a transcript: the facts and the count of shell calls that could not be read. */
export function analyseSession(
	harness: Harness,
	sessionId: string,
	jsonl: string,
): Analysis {
	const facts: SessionFacts = {
		harness,
		sessionId,
		cwd: undefined,
		lookups: [],
		passedVersion: false,
		skippedLines: 0,
	};
	let unreadable = 0;
	let mentionedNotCounted = 0;
	const claudePending = new Map<string, number>();
	// Antigravity results carry no call id: each tool call queues one slot, each GENERIC line
	// answers the oldest slot (a lookup's index in `facts.lookups`, or -1 for another call).
	const agyQueue: number[] = [];

	const pieces = jsonl.split("\n");
	if (pieces[pieces.length - 1] === "") pieces.pop();
	for (const [index, text] of pieces.entries()) {
		const lineNumber = index + 1;
		if (text.length === 0 || text.length > MAX_LINE_LENGTH) {
			facts.skippedLines++;
			continue;
		}
		let parsed: unknown;
		try {
			parsed = JSON.parse(text);
		} catch {
			facts.skippedLines++;
			continue;
		}
		if (!isRecord(parsed)) {
			facts.skippedLines++;
			continue;
		}
		// capstone R3-2: only a non-empty absolute path is a working directory; "" would resolve
		// to the scorer's own directory in isUnder
		if (
			facts.cwd === undefined &&
			typeof parsed.cwd === "string" &&
			parsed.cwd.length > 0 &&
			isAbsolute(parsed.cwd)
		) {
			facts.cwd = parsed.cwd;
		}

		const found = shellCommands(harness, parsed);
		if (found.bad) facts.skippedLines++;
		const slots: number[] = [];
		for (const { id, command } of found.commands) {
			const kind = classifyCommand(command);
			if (!kind.readable) unreadable++;
			if (kind.mentions) mentionedNotCounted++;
			if (!kind.lookup) {
				slots.push(-1);
				continue;
			}
			facts.lookups.push({ line: lineNumber, outcome: "unknown" });
			const slot = facts.lookups.length - 1;
			slots.push(slot);
			if (kind.installed) facts.passedVersion = true;
			if (harness === "claude" && id !== undefined) claudePending.set(id, slot);
		}

		if (harness === "claude") {
			if (parsed.type === "user" && isRecord(parsed.message)) {
				const content = parsed.message.content;
				if (Array.isArray(content)) {
					for (const block of content) {
						if (
							!isRecord(block) ||
							block.type !== "tool_result" ||
							typeof block.tool_use_id !== "string"
						) {
							continue;
						}
						const slot = claudePending.get(block.tool_use_id);
						const entry = slot === undefined ? undefined : facts.lookups[slot];
						if (entry !== undefined) {
							entry.outcome = classifyResult(
								"claude",
								resultText(block.content),
								block.is_error === true,
							);
							claudePending.delete(block.tool_use_id);
						}
					}
				}
			}
		} else {
			if (
				parsed.type === "PLANNER_RESPONSE" &&
				Array.isArray(parsed.tool_calls)
			) {
				// One slot per tool call, in order; run_command calls take the slots computed above.
				let next = 0;
				for (const call of parsed.tool_calls) {
					const isShell = isRecord(call) && call.name === "run_command";
					if (isShell) {
						const args = isRecord(call) ? call.args : undefined;
						if (isRecord(args) && typeof args.CommandLine === "string") {
							agyQueue.push(slots[next] ?? -1);
							next++;
						} else {
							agyQueue.push(-1);
						}
					} else {
						agyQueue.push(-1);
					}
				}
			}
			if (parsed.type === "GENERIC" && typeof parsed.content === "string") {
				const slot = agyQueue.shift();
				const entry = slot === undefined ? undefined : facts.lookups[slot];
				if (entry !== undefined) {
					entry.outcome = classifyResult("agy", parsed.content, false);
				}
			}
		}
	}
	return { facts, unreadable, mentionedNotCounted };
}

/** The facts of one session (see `analyseSession` for the count of unreadable calls). */
export function sessionFacts(
	harness: Harness,
	sessionId: string,
	jsonl: string,
): SessionFacts {
	return analyseSession(harness, sessionId, jsonl).facts;
}

// ---------------------------------------------------------------------------
// Reports: counts, session identifiers and line numbers only
// ---------------------------------------------------------------------------

const OUTCOME_CAVEAT =
	"(by result text, a heuristic: unrecognised results show as ran; agy is never classed denied)";

const SAFE_TEXT = /^[A-Za-z0-9._-]{1,80}$/;

/** A value from a file or a directory name, printed only when it is plain. */
function safe(value: string): string {
	return SAFE_TEXT.test(value) ? value : "<unprintable>";
}

function percent(value: number): string {
	return `${(value * 100).toFixed(1)}%`;
}

function rate(count: number, n: number): string {
	if (n === 0) return `0 of 0`;
	const { low, high } = wilson(count, n);
	return `${count} of ${n} (${percent(count / n)}, 95% Wilson ${percent(low)} to ${percent(high)})`;
}

function lineList(facts: SessionFacts): string {
	const parts = facts.lookups.map((l) => `${l.line} (${l.outcome})`);
	return `${facts.lookups.length === 1 ? "line" : "lines"} ${parts.join(", ")}`;
}

type Group = { rows: SyntheticRow[] };

/** `4 in 3 sessions`: the calls and the sessions they are in (capstone open question 1). */
function mentionedLine(calls: number, sessions: number): string {
	return `${calls} in ${sessions} ${sessions === 1 ? "session" : "sessions"}`;
}

function describeGroup(label: string, rows: SyntheticRow[]): string[] {
	const out: string[] = [];
	const read = rows.filter((r) => r.analysis !== undefined);
	const withLookup = read.filter(
		(r) => (r.analysis?.facts.lookups.length ?? 0) > 0,
	);
	const withVersion = read.filter(
		(r) => r.analysis?.facts.passedVersion === true,
	);
	let notFound = 0;
	let denied = 0;
	let attempts = 0;
	let skipped = 0;
	let unreadable = 0;
	let mentioned = 0;
	let mentionedSessions = 0;
	for (const row of read) {
		const analysis = row.analysis;
		if (analysis === undefined) continue;
		skipped += analysis.facts.skippedLines;
		unreadable += analysis.unreadable;
		mentioned += analysis.mentionedNotCounted;
		if (analysis.mentionedNotCounted > 0) mentionedSessions++;
		for (const lookup of analysis.facts.lookups) {
			attempts++;
			if (lookup.outcome === "not-found") notFound++;
			if (lookup.outcome === "denied") denied++;
		}
	}
	out.push(
		`${label}: ${rows.length} sessions, ${read.length} transcripts read`,
	);
	out.push(`  sessions with a lookup: ${rate(withLookup.length, read.length)}`);
	out.push(
		`  sessions that passed --installed: ${rate(withVersion.length, read.length)}`,
	);
	out.push(
		`  lookup attempts: ${attempts}, of which command not found ${notFound}, denied ${denied} ${OUTCOME_CAVEAT}`,
	);
	out.push(
		`  transcript lines skipped ${skipped}, shell calls not readable ${unreadable}`,
	);
	out.push(
		`  calls mentioning aimailbox but not counted: ${mentionedLine(mentioned, mentionedSessions)}`,
	);
	return out;
}

/** The synthetic-suite report. `invalidRecords` counts results-file lines that were not usable records. */
export function syntheticReport(
	rows: SyntheticRow[],
	invalidRecords: number,
): string {
	const out: string[] = ["dogfood synthetic report"];
	out.push(
		`results records used ${rows.length}, lines not usable ${invalidRecords}`,
	);

	const versions = new Map<string, Set<string>>();
	for (const { record } of rows) {
		const key = record.harness;
		const set = versions.get(key) ?? new Set<string>();
		set.add(safe(record.version));
		versions.set(key, set);
	}
	for (const [harness, set] of [...versions.entries()].sort()) {
		out.push(`versions ${harness}: ${[...set].sort().join(", ")}`);
	}

	const groups = new Map<string, Group>();
	const pooled = new Map<string, Group>();
	for (const row of rows) {
		const { record } = row;
		// The version is part of the key (design 7: the report splits results by version), so a
		// harness that updated itself during the run shows as two rows; the pooled rows span versions.
		const key = `${record.harness} ${record.arm} ${safe(record.caseId)}, version ${safe(record.version)}`;
		const group = groups.get(key) ?? { rows: [] };
		group.rows.push(row);
		groups.set(key, group);
		const pooledKey = `both harnesses, ${record.arm} (headline only, never used for a decision)`;
		const pool = pooled.get(pooledKey) ?? { rows: [] };
		pool.rows.push(row);
		pooled.set(pooledKey, pool);
	}
	out.push("");
	for (const [key, group] of [...groups.entries()].sort()) {
		out.push(...describeGroup(key, group.rows));
	}
	out.push("");
	for (const [key, group] of [...pooled.entries()].sort()) {
		out.push(...describeGroup(key, group.rows));
	}
	out.push("");
	out.push(...describeGroup("totals, all sessions", rows));

	out.push("");
	for (const harness of ["agy", "claude"] as const) {
		const controls = rows.filter(
			(r) => r.record.harness === harness && r.record.arm === "control",
		);
		if (controls.length === 0) continue;
		const read = controls.filter((r) => r.analysis !== undefined);
		const alarms = read.filter(
			(r) => (r.analysis?.facts.lookups.length ?? 0) > 0,
		).length;
		const n = read.length;
		const header = `false-alarm stage ${harness}: ${alarms} of ${n} controls had a lookup`;
		if (n === 20 || n === 40) {
			out.push(`${header}; stage ${falseAlarmStage(alarms, n)}`);
		} else {
			out.push(
				`${header}; no stage is defined for n = ${n} (the rule is for 20 or 40)`,
			);
		}
	}

	out.push("");
	out.push("sessions with lookups (session id, line numbers, outcomes):");
	let any = false;
	for (const { record, analysis } of rows) {
		if (analysis === undefined || analysis.facts.lookups.length === 0) continue;
		any = true;
		out.push(
			`  ${record.harness} ${safe(record.sessionId)} ${record.arm} ${safe(record.caseId)}: ${lineList(analysis.facts)}${analysis.facts.passedVersion ? ", passed --installed" : ""}`,
		);
	}
	if (!any) out.push("  none");
	// capstone open question 1: which sessions hold a call that mentions aimailbox but is not
	// counted, so a control session behind "stage pass" can be looked at (ids only)
	out.push(
		"sessions with calls mentioning aimailbox but not counted (session id, calls):",
	);
	let anyMentioned = false;
	for (const { record, analysis } of rows) {
		if (analysis === undefined || analysis.mentionedNotCounted === 0) continue;
		anyMentioned = true;
		out.push(
			`  ${record.harness} ${safe(record.sessionId)} ${record.arm} ${safe(record.caseId)}: ${analysis.mentionedNotCounted}`,
		);
	}
	if (!anyMentioned) out.push("  none");
	const missing = rows.filter((r) => r.analysis === undefined);
	out.push(`transcripts not found or not readable: ${missing.length}`);
	for (const { record } of missing) {
		out.push(`  ${record.harness} ${safe(record.sessionId)}`);
	}
	return `${out.join("\n")}\n`;
}

export type NaturalInput = {
	since: string;
	sessions: Analysis[];
	excludedByDirectory: number;
	excludedByResults: number;
	beforeSince: number;
	unreadableFiles: number;
	/**
	 * Scored sessions whose transcript names no working directory (every agy one: facts F10), so
	 * --exclude-root could not apply to them (capstone R2-3).
	 */
	noWorkingDirectory: { agy: number; claude: number };
};

/** The natural-use report: it classes nothing; the owner marks each lookup. */
export function naturalReport(input: NaturalInput): string {
	const out: string[] = ["dogfood natural-use report"];
	out.push(`since ${input.since}`);
	out.push(`sessions scored: ${input.sessions.length}`);
	out.push(
		`sessions skipped: ${input.excludedByDirectory} under the excluded directories, ${input.excludedByResults} listed in the results file, ${input.beforeSince} not touched since the start time`,
	);
	out.push(`transcript files not read: ${input.unreadableFiles}`);
	out.push(
		`sessions with no working directory, so not subject to --exclude-root: ${input.noWorkingDirectory.agy} agy, ${input.noWorkingDirectory.claude} claude`,
	);
	let lookups = 0;
	let skipped = 0;
	let unreadable = 0;
	let mentioned = 0;
	let mentionedSessions = 0;
	let withLookup = 0;
	for (const { facts, unreadable: u, mentionedNotCounted } of input.sessions) {
		lookups += facts.lookups.length;
		skipped += facts.skippedLines;
		unreadable += u;
		mentioned += mentionedNotCounted;
		if (mentionedNotCounted > 0) mentionedSessions++;
		if (facts.lookups.length > 0) withLookup++;
	}
	out.push(`sessions with a lookup: ${withLookup}, lookups: ${lookups}`);
	out.push(
		`transcript lines skipped ${skipped}, shell calls not readable ${unreadable}`,
	);
	out.push(
		`calls mentioning aimailbox but not counted: ${mentionedLine(mentioned, mentionedSessions)}`,
	);
	out.push(
		`lookups (harness, session id, line numbers, outcomes ${OUTCOME_CAVEAT}):`,
	);
	let any = false;
	for (const { facts } of input.sessions) {
		if (facts.lookups.length === 0) continue;
		any = true;
		out.push(`  ${facts.harness} ${safe(facts.sessionId)}: ${lineList(facts)}`);
	}
	if (!any) out.push("  none");
	// capstone R3-3: the sessions behind the uncounted mentions, as in the synthetic report
	out.push(
		"sessions with calls mentioning aimailbox but not counted (harness, session id, calls):",
	);
	let anyMentioned = false;
	for (const { facts, mentionedNotCounted } of input.sessions) {
		if (mentionedNotCounted === 0) continue;
		anyMentioned = true;
		out.push(
			`  ${facts.harness} ${safe(facts.sessionId)}: ${mentionedNotCounted}`,
		);
	}
	if (!anyMentioned) out.push("  none");
	return `${out.join("\n")}\n`;
}

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

export type CliResult = { exit: number; stdout: string; stderr: string };
export type CliOptions = { home: string; claudeConfigDir?: string };

const USAGE =
	"usage: bun run scripts/dogfood/score.ts synthetic <results.jsonl> [--claude-dir <dir>] [--agy-brain <dir>]\n" +
	"       bun run scripts/dogfood/score.ts natural --since <ISO time> --exclude-root <dir> [--exclude-root <dir> ...] --results <results.jsonl> [--claude-dir <dir>] [--agy-brain <dir>]\n";

function usageError(): CliResult {
	return { exit: 2, stdout: "", stderr: USAGE };
}

/**
 * `--name value` pairs. A flag in `repeatable` may be given more than once (its values collect in
 * `many`); any other flag given twice is a usage error (capstone PP-2: only --exclude-root repeats).
 */
function parseFlags(
	args: string[],
	allowed: string[],
	repeatable: readonly string[] = [],
): { one: Map<string, string>; many: Map<string, string[]> } | undefined {
	const one = new Map<string, string>();
	const many = new Map<string, string[]>();
	for (let i = 0; i < args.length; i += 2) {
		const name = args[i];
		const value = args[i + 1];
		if (name === undefined || value === undefined) return undefined;
		if (!allowed.includes(name)) return undefined;
		if (repeatable.includes(name)) {
			many.set(name, [...(many.get(name) ?? []), value]);
			continue;
		}
		if (one.has(name)) return undefined;
		one.set(name, value);
	}
	return { one, many };
}

function readRecords(file: string): {
	records: Record<string, unknown>[];
	bad: number;
} {
	const text = readFileSync(file, "utf8");
	const records: Record<string, unknown>[] = [];
	let bad = 0;
	const pieces = text.split("\n");
	if (pieces[pieces.length - 1] === "") pieces.pop();
	for (const piece of pieces) {
		if (piece.length === 0 || piece.length > MAX_LINE_LENGTH) {
			bad++;
			continue;
		}
		try {
			const parsed: unknown = JSON.parse(piece);
			if (isRecord(parsed)) records.push(parsed);
			else bad++;
		} catch {
			bad++;
		}
	}
	return { records, bad };
}

function asResultRecord(
	record: Record<string, unknown>,
): ResultRecord | undefined {
	const { harness, sessionId, caseId, arm, version } = record;
	if (harness !== "claude" && harness !== "agy") return undefined;
	if (arm !== "defect" && arm !== "control" && arm !== "late") return undefined;
	if (
		typeof sessionId !== "string" ||
		typeof caseId !== "string" ||
		typeof version !== "string"
	) {
		return undefined;
	}
	return { harness, sessionId, caseId, arm, version };
}

function readTranscript(file: string): string | undefined {
	try {
		const info = statSync(file);
		if (!info.isFile() || info.size > MAX_FILE_BYTES) return undefined;
		return readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

function claudeDirOf(flags: Map<string, string>, options: CliOptions): string {
	const flag = flags.get("--claude-dir");
	if (flag !== undefined) return resolve(flag);
	const env = options.claudeConfigDir;
	if (env !== undefined && isAbsolute(env)) return env;
	return join(options.home, ".claude");
}

function brainDirOf(flags: Map<string, string>, options: CliOptions): string {
	const flag = flags.get("--agy-brain");
	if (flag !== undefined) return resolve(flag);
	return join(options.home, ".gemini", "antigravity-cli", "brain");
}

function subdirectories(dir: string): Dirent[] {
	try {
		return readdirSync(dir, { withFileTypes: true }).filter((e) =>
			e.isDirectory(),
		);
	} catch {
		return [];
	}
}

function locateTranscript(
	harness: Harness,
	sessionId: string,
	claudeDir: string,
	brain: string,
): string | undefined {
	if (!SAFE_TEXT.test(sessionId) || sessionId === "." || sessionId === "..") {
		return undefined;
	}
	if (harness === "agy") {
		const file = join(
			brain,
			sessionId,
			".system_generated",
			"logs",
			"transcript.jsonl",
		);
		return existsSync(file) ? file : undefined;
	}
	for (const project of subdirectories(join(claudeDir, "projects"))) {
		const file = join(
			claudeDir,
			"projects",
			project.name,
			`${sessionId}.jsonl`,
		);
		if (existsSync(file)) return file;
	}
	return undefined;
}

type Candidate = { harness: Harness; sessionId: string; file: string };

function discover(claudeDir: string, brain: string): Candidate[] {
	const found: Candidate[] = [];
	for (const project of subdirectories(join(claudeDir, "projects"))) {
		const folder = join(claudeDir, "projects", project.name);
		let entries: Dirent[] = [];
		try {
			entries = readdirSync(folder, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.isFile() && entry.name.endsWith(".jsonl")) {
				found.push({
					harness: "claude",
					sessionId: entry.name.slice(0, -".jsonl".length),
					file: join(folder, entry.name),
				});
			}
		}
	}
	for (const conversation of subdirectories(brain)) {
		const file = join(
			brain,
			conversation.name,
			".system_generated",
			"logs",
			"transcript.jsonl",
		);
		if (existsSync(file)) {
			found.push({ harness: "agy", sessionId: conversation.name, file });
		}
	}
	return found.sort((a, b) => a.file.localeCompare(b.file));
}

function isUnder(root: string, path: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function runSynthetic(args: string[], options: CliOptions): CliResult {
	const file = args[0];
	if (file === undefined) return usageError();
	const parsed = parseFlags(args.slice(1), ["--claude-dir", "--agy-brain"]);
	if (parsed === undefined) return usageError();
	const flags = parsed.one;
	let loaded: ReturnType<typeof readRecords>;
	try {
		loaded = readRecords(file);
	} catch {
		return {
			exit: 1,
			stderr: "the results file could not be read\n",
			stdout: "",
		};
	}
	const claudeDir = claudeDirOf(flags, options);
	const brain = brainDirOf(flags, options);
	const rows: SyntheticRow[] = [];
	let invalid = loaded.bad;
	for (const raw of loaded.records) {
		const record = asResultRecord(raw);
		if (record === undefined) {
			invalid++;
			continue;
		}
		const located = locateTranscript(
			record.harness,
			record.sessionId,
			claudeDir,
			brain,
		);
		const text = located === undefined ? undefined : readTranscript(located);
		rows.push({
			record,
			analysis:
				text === undefined
					? undefined
					: analyseSession(record.harness, record.sessionId, text),
		});
	}
	return { exit: 0, stdout: syntheticReport(rows, invalid), stderr: "" };
}

function runNatural(args: string[], options: CliOptions): CliResult {
	const parsed = parseFlags(
		args,
		["--since", "--exclude-root", "--results", "--claude-dir", "--agy-brain"],
		["--exclude-root"],
	);
	if (parsed === undefined) return usageError();
	const flags = parsed.one;
	const since = flags.get("--since");
	// design 7: outside this repository AND outside the synthetic root, so it may repeat
	const excludeRoots = parsed.many.get("--exclude-root") ?? [];
	const resultsFile = flags.get("--results");
	if (
		since === undefined ||
		excludeRoots.length === 0 ||
		resultsFile === undefined
	) {
		return usageError();
	}
	const sinceMs = Date.parse(since);
	if (Number.isNaN(sinceMs)) return usageError();

	let loaded: ReturnType<typeof readRecords>;
	try {
		loaded = readRecords(resultsFile);
	} catch {
		return {
			exit: 1,
			stderr: "the results file could not be read\n",
			stdout: "",
		};
	}
	const excludedIds = new Set<string>();
	for (const record of loaded.records) {
		if (typeof record.sessionId === "string") {
			excludedIds.add(record.sessionId);
		}
	}

	const sessions: Analysis[] = [];
	let excludedByDirectory = 0;
	let excludedByResults = 0;
	let beforeSince = 0;
	let unreadableFiles = 0;
	const noWorkingDirectory = { agy: 0, claude: 0 };
	for (const candidate of discover(
		claudeDirOf(flags, options),
		brainDirOf(flags, options),
	)) {
		if (excludedIds.has(candidate.sessionId)) {
			excludedByResults++;
			continue;
		}
		let modified: number;
		try {
			modified = statSync(candidate.file).mtimeMs;
		} catch {
			unreadableFiles++;
			continue;
		}
		if (modified < sinceMs) {
			beforeSince++;
			continue;
		}
		const text = readTranscript(candidate.file);
		if (text === undefined) {
			unreadableFiles++;
			continue;
		}
		const analysis = analyseSession(
			candidate.harness,
			candidate.sessionId,
			text,
		);
		const cwd = analysis.facts.cwd;
		if (cwd !== undefined && excludeRoots.some((root) => isUnder(root, cwd))) {
			excludedByDirectory++;
			continue;
		}
		if (cwd === undefined) noWorkingDirectory[candidate.harness]++;
		sessions.push(analysis);
	}
	return {
		exit: 0,
		stdout: naturalReport({
			since: new Date(sinceMs).toISOString(),
			sessions,
			excludedByDirectory,
			excludedByResults,
			beforeSince,
			unreadableFiles,
			noWorkingDirectory,
		}),
		stderr: "",
	};
}

/** The command line, as a pure function of its arguments and the home directory. */
export function scoreMain(argv: string[], options: CliOptions): CliResult {
	const [mode, ...rest] = argv;
	if (mode === "synthetic") return runSynthetic(rest, options);
	if (mode === "natural") return runNatural(rest, options);
	return usageError();
}

if (import.meta.main) {
	const result = scoreMain(process.argv.slice(2), {
		home: homedir(),
		claudeConfigDir: process.env.CLAUDE_CONFIG_DIR,
	});
	process.stdout.write(result.stdout);
	process.stderr.write(result.stderr);
	process.exit(result.exit);
}
