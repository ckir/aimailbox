import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import { randomAlnum } from "../core/secret-fixtures.ts";
import { runCli } from "./cli.ts";
import type { Seam } from "./seam.ts";
import { type NewNote, openStore } from "./store.ts";
import { type TestSeam, testSeam } from "./testing.ts";

let root = "";
let work = "";
let home = "";
let config = "";
let data = "";
beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-cli-")));
	work = path.join(root, "work");
	home = path.join(root, "home");
	config = path.join(root, "config");
	data = path.join(root, "data");
	for (const dir of [work, home]) fs.mkdirSync(dir, { recursive: true });
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const noGit: Seam["git"] = async () => ({ ok: false, stdout: "" });

type Options = {
	env?: Record<string, string | undefined>;
	cwd?: string;
	homeDir?: string;
	interactive?: boolean;
	stdin?: string;
};

function makeSeam(options: Options = {}): TestSeam {
	return testSeam(root, {
		cwd: options.cwd ?? work,
		homeDir: options.homeDir ?? home,
		env: options.env ?? {
			AIMAILBOX_CONFIG_DIR: config,
			AIMAILBOX_DATA_DIR: data,
		},
		git: noGit,
		interactive: options.interactive ?? false,
		stdin: options.stdin ?? "",
	});
}

const run = (argv: string[], options: Options = {}) =>
	runCli(makeSeam(options), argv);

/** The Surface command table, first column, as the usage text lists it. */
const USAGE = [
	"usage: aimailbox <command> [arguments]",
	"commands:",
	"  aimailbox lookup <box-or-name> [--installed <version>] [--group <n>]",
	"  aimailbox read <L-number>",
	"  aimailbox draft <box> <kind> [--file <path>] [--redact]",
	"  aimailbox send <draft-id>",
	"  aimailbox policy show",
	"  aimailbox policy allow <directory>",
	"  aimailbox status",
].join("\n");

const NO_HOME =
	"no home directory found; set AIMAILBOX_CONFIG_DIR and AIMAILBOX_DATA_DIR";
const FAILED = "the client failed unexpectedly; nothing was changed.";

const storeFile = (): string => path.join(data, "store.db");

const json = (value: object): string => `${JSON.stringify(value, null, 2)}\n`;

const PROBLEM = {
	summary: "left-pad drops the last character",
	whatWasDone: "ran left-pad on a short string",
	whatHappened: "the last character was missing",
};

/** Puts `count` pending question notes of `npm/left-pad` in the store, L1 first. */
async function seedNotes(count: number): Promise<void> {
	const seam = makeSeam();
	const opened = await openStore(storeFile(), seam);
	if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
	for (let n = 1; n <= count; n += 1) {
		const note: NewNote = {
			box: "npm/left-pad",
			kind: "question",
			bytes: json({
				formatVersion: 1,
				kind: "question",
				summary: `question number ${n}`,
				freeText: "does it work",
			}),
			status: "pending",
			reason: "not-connected",
			provenance: "pre-read",
			workspaceDir: work,
			callDir: work,
			remotes: [],
			createdAt: 1_700_000_000_000,
			formatVersion: 1,
		};
		opened.value.putNote(note);
	}
}

describe("a bad command line is a usage error: exit 2, `usage:` and the command list", () => {
	const bad: [string, string[]][] = [
		["no arguments", []],
		["an unknown command", ["frobnicate"]],
		["a command in the wrong case", ["Status"]],
		["lookup with no target", ["lookup"]],
		["lookup with two targets", ["lookup", "npm/a", "npm/b"]],
		["read with no number", ["read"]],
		["read with two numbers", ["read", "L1", "L2"]],
		["draft with no box", ["draft"]],
		["draft with no kind", ["draft", "npm/left-pad"]],
		["draft with a third positional", ["draft", "npm/a", "problem", "extra"]],
		["send with no id", ["send"]],
		["send with two ids", ["send", "a", "b"]],
		["policy with no subcommand", ["policy"]],
		["policy with an unknown subcommand", ["policy", "remove"]],
		["policy show with an argument", ["policy", "show", "extra"]],
		["policy allow with no directory", ["policy", "allow"]],
		["policy allow with two directories", ["policy", "allow", "/a", "/b"]],
		["status with an argument", ["status", "extra"]],
		["status with a flag", ["status", "--json"]],
		["an unknown flag", ["lookup", "npm/left-pad", "--bogus"]],
		["a flag of another command", ["send", "0123456789abcdef", "--redact"]],
		["a single-dash flag", ["lookup", "npm/left-pad", "-x"]],
		["a double dash", ["lookup", "--", "npm/left-pad"]],
		["a flag with an equals sign", ["lookup", "npm/a", "--installed=1.0.0"]],
		["--installed with no value", ["lookup", "npm/a", "--installed"]],
		["--group with no value", ["lookup", "npm/a", "--group"]],
		["--file with no value", ["draft", "npm/a", "problem", "--file"]],
		[
			"--installed followed by a flag",
			["lookup", "npm/a", "--installed", "--group", "2"],
		],
		[
			"--group followed by a flag",
			["lookup", "npm/a", "--group", "--installed", "1.0.0"],
		],
		[
			"--file followed by a flag",
			["draft", "npm/a", "problem", "--file", "--redact"],
		],
		["a negative --group", ["lookup", "npm/a", "--group", "-1"]],
		[
			"--installed given twice",
			["lookup", "npm/a", "--installed", "1.0.0", "--installed", "2.0.0"],
		],
		[
			"--group given twice",
			["lookup", "npm/a", "--group", "1", "--group", "2"],
		],
		[
			"--file given twice",
			["draft", "npm/a", "problem", "--file", "x", "--file", "y"],
		],
		[
			"--redact given twice",
			["draft", "npm/a", "problem", "--redact", "--redact"],
		],
		[
			"--redact followed by a value (it takes none)",
			["draft", "npm/a", "problem", "--redact", "true"],
		],
	];
	for (const [name, argv] of bad) {
		test(`${name}`, async () => {
			expect<unknown>(await run(argv)).toEqual({ text: USAGE, exit: 2 });
			// a usage error is settled before the store is looked at
			expect<unknown>(fs.existsSync(data)).toBe(false);
		});
	}

	test("the unknown token is never echoed", async () => {
		const token = `zz-${randomAlnum(12)}`;
		for (const argv of [
			[token],
			["lookup", "npm/a", `--${token}`],
			["policy", token],
			["status", token],
			["lookup", "npm/a", "--installed", `--${token}`],
		]) {
			const result = await run(argv);
			expect<unknown>(result.exit).toBe(2);
			expect<unknown>(result.text.includes(token)).toBe(false);
			expect<unknown>(result.text.startsWith("usage:")).toBe(true);
		}
	});
});

describe("the arguments of each command parse as the table says", () => {
	test("lookup <target> alone", async () => {
		expect<unknown>(await run(["lookup", "npm/left-pad"])).toEqual({
			text: [
				"lookup npm/left-pad",
				"installed version: unknown",
				"this machine has no notes for this box.",
				"mailbox notes: none (this client is not connected; only this machine's notes are listed)",
				"next: aimailbox draft npm/left-pad <problem|question> --file <draft.json>   (run without input to see the fields)",
			].join("\n"),
			exit: 0,
		});
	});

	test("lookup --installed takes one value, before or after the target", async () => {
		const expected = {
			text: [
				"lookup npm/left-pad",
				"installed version: 1.2.1 (given)",
				"this machine has no notes for this box.",
				"mailbox notes: none (this client is not connected; only this machine's notes are listed)",
				"next: aimailbox draft npm/left-pad <problem|question> --file <draft.json>   (run without input to see the fields)",
			].join("\n"),
			exit: 0,
		};
		expect<unknown>(
			await run(["lookup", "npm/left-pad", "--installed", "1.2.1"]),
		).toEqual(expected);
		expect<unknown>(
			await run(["lookup", "--installed", "1.2.1", "npm/left-pad"]),
		).toEqual(expected);
	});

	test("lookup --group takes one value and gives the later group of notes", async () => {
		await seedNotes(LIMITS.summariesPerGroup + 1);
		const one = await run(["lookup", "npm/left-pad"]);
		expect<unknown>(one.exit).toBe(0);
		expect<unknown>(one.text.includes("  L11 question |")).toBe(true);
		expect<unknown>(one.text.includes("  L1 question |")).toBe(false);
		expect<unknown>(
			one.text.includes(
				"1 more not shown; next group: aimailbox lookup npm/left-pad --group 2",
			),
		).toBe(true);
		expect<unknown>(
			await run(["lookup", "npm/left-pad", "--group", "2"]),
		).toEqual({
			text: [
				"lookup npm/left-pad",
				"installed version: unknown",
				"this machine's notes for this box (written here; not from the mailbox):",
				"  L1 question | pending: not connected | question number 1",
				"mailbox notes: none (this client is not connected; only this machine's notes are listed)",
				"next: aimailbox draft npm/left-pad <problem|question> --file <draft.json>   (run without input to see the fields)",
			].join("\n"),
			exit: 0,
		});
	});

	test("a --group that is not a whole number of 1 or more is refused by the command, exit 2", async () => {
		for (const group of ["0", "x", "1.5", "1e3", "99999999999999999999"]) {
			expect<unknown>(
				await run(["lookup", "npm/left-pad", "--group", group]),
			).toEqual({
				text: "--group must be a whole number of 1 or more",
				exit: 2,
			});
		}
	});

	test("read <L-number>", async () => {
		await seedNotes(1);
		expect<unknown>(await run(["read", "L1"])).toEqual({
			text: [
				"L1 npm/left-pad question (pending: not connected)",
				"{",
				'  "formatVersion": 1,',
				'  "kind": "question",',
				'  "summary": "question number 1",',
				'  "freeText": "does it work"',
				"}",
				"end of L1",
				"",
			].join("\n"),
			exit: 0,
		});
		expect<unknown>(await run(["read", "L9"])).toEqual({
			text: "no such note: L9",
			exit: 1,
		});
	});

	test("send <draft-id>: a well-formed id that names no draft, and a malformed one", async () => {
		expect<unknown>(await run(["send", "0123456789abcdef"])).toEqual({
			text: "no such draft: 0123456789abcdef (drafts are kept 24 hours; draft again)",
			exit: 1,
		});
		expect<unknown>(await run(["send", "not-an-id"])).toEqual({
			text: "a draft id is 16 lowercase hexadecimal characters",
			exit: 2,
		});
	});

	test("status prints the state of an empty store", async () => {
		expect<unknown>(await run(["status"])).toEqual({
			text: [
				"aimailbox status (local only; not connected)",
				`store: ${data}/store.db (format 1)`,
				`policy: ${config}/policy.json (default deny)`,
				`this directory: ${work}; workspace: ${work}`,
				"decision here: deny",
				"notes on this machine: 0 pending, 0 local only; drafts waiting: 0",
				"",
			].join("\n"),
			exit: 0,
		});
	});

	test("policy show", async () => {
		expect<unknown>(await run(["policy", "show"])).toEqual({
			text: [
				`policy file: ${config}/policy.json`,
				"default mode: deny; unattended post-read sends: no",
				"rules:",
				"(no rules)",
				`this directory ${work}: deny; veto: no`,
				"",
			].join("\n"),
			exit: 0,
		});
	});

	test("policy allow <directory> refuses outside a terminal and works at one", async () => {
		expect<unknown>(await run(["policy", "allow", work])).toEqual({
			text: "policy allow needs a human at an interactive terminal; it was not run.",
			exit: 1,
		});
		expect<unknown>(fs.existsSync(path.join(config, "policy.json"))).toBe(
			false,
		);
		expect<unknown>(
			await run(["policy", "allow", work], { interactive: true }),
		).toEqual({
			text: [
				`rule added: ${work} allow`,
				`effective mode for ${work}: allow`,
			].join("\n"),
			exit: 0,
		});
		expect<unknown>(fs.existsSync(path.join(config, "policy.json"))).toBe(true);
	});
});

describe("draft: --file, standard input and --redact", () => {
	const DRAFT_OK =
		/^draft ok: [0-9a-f]{16}\nbox: npm\/left-pad {2}kind: problem\n/;

	test("no --file and `--file -` both read standard input; a file called - is not read", async () => {
		// a file named "-" in the call directory must not be mistaken for standard input
		fs.writeFileSync(path.join(work, "-"), "this is not json");
		const stdin = JSON.stringify(PROBLEM);
		const none = await run(["draft", "npm/left-pad", "problem"], { stdin });
		const dash = await run(
			["draft", "npm/left-pad", "problem", "--file", "-"],
			{
				stdin,
			},
		);
		expect<unknown>(none.exit).toBe(0);
		expect<unknown>(DRAFT_OK.test(none.text)).toBe(true);
		expect<unknown>(dash).toEqual(none);
	});

	test("--file <path> reads the file, not standard input", async () => {
		const file = path.join(work, "draft.json");
		fs.writeFileSync(file, JSON.stringify(PROBLEM));
		const viaFile = await run(
			["draft", "npm/left-pad", "problem", "--file", file],
			{ stdin: "this is not json" },
		);
		const viaStdin = await run(["draft", "npm/left-pad", "problem"], {
			stdin: JSON.stringify(PROBLEM),
		});
		expect<unknown>(viaFile.exit).toBe(0);
		expect<unknown>(viaFile).toEqual(viaStdin);
		// a relative path is read from the call directory
		expect<unknown>(
			await run(["draft", "npm/left-pad", "problem", "--file", "draft.json"], {
				stdin: "this is not json",
			}),
		).toEqual(viaFile);
	});

	test("no input prints the fields of each kind, exit 2", async () => {
		expect<unknown>(await run(["draft", "npm/left-pad", "problem"])).toEqual({
			text: [
				"no draft given. Pass JSON on standard input or with --file <path>.",
				"problem fields: summary, whatWasDone, whatHappened; optional: version, failureSignature, whatWasExpected, workaround, freeText",
				"question fields: summary, freeText; optional: version",
			].join("\n"),
			exit: 2,
		});
	});

	test("at a terminal with no --file the command prints the fields and does not read standard input", async () => {
		const result = await run(["draft", "npm/left-pad", "problem"], {
			interactive: true,
			stdin: JSON.stringify(PROBLEM),
		});
		expect<unknown>(result.exit).toBe(2);
		expect<unknown>(result.text.startsWith("no draft given.")).toBe(true);
	});

	test("--redact is a switch: without it a home directory holds the draft back, with it the draft is kept", async () => {
		const stdin = JSON.stringify({
			...PROBLEM,
			whatHappened: `it wrote ${home}/out.log and stopped`,
		});
		expect<unknown>(
			await run(["draft", "npm/left-pad", "problem"], { stdin }),
		).toEqual({
			text: [
				"held back: this draft names local context (home-dir); nothing was sent or saved.",
				'a fixed redaction replaces a home directory with "~" and a working directory with "<workspace>".',
				"to accept it, run the same draft command again with --redact",
			].join("\n"),
			exit: 1,
		});
		const kept = await run(["draft", "npm/left-pad", "problem", "--redact"], {
			stdin,
		});
		expect<unknown>(kept.exit).toBe(0);
		expect<unknown>(DRAFT_OK.test(kept.text)).toBe(true);
		expect<unknown>(kept.text.includes("it wrote ~/out.log and stopped")).toBe(
			true,
		);
		// the switch may come first
		expect<unknown>(
			await run(["draft", "--redact", "npm/left-pad", "problem"], { stdin }),
		).toEqual(kept);
	});

	test("a kind that is not problem or question is the command's own refusal, exit 2", async () => {
		expect<unknown>(await run(["draft", "npm/left-pad", "reply"])).toEqual({
			text: "kind must be problem or question",
			exit: 2,
		});
	});
});

describe("a command's own argument refusal comes before the store is opened", () => {
	// Ruling R17: a malformed note number is the unknown-note family, exit 1, as runRead gives it
	const refused: [string[], string, 1 | 2][] = [
		[
			["send", "not-an-id"],
			"a draft id is 16 lowercase hexadecimal characters",
			2,
		],
		[
			["read", "banana"],
			"no such note: not a note number (a note is named L<number>, for example L3)",
			1,
		],
		[["draft", "x", "reply"], "kind must be problem or question", 2],
		[
			["lookup", "x", "--group", "0"],
			"--group must be a whole number of 1 or more",
			2,
		],
	];
	for (const [argv, text, exit] of refused) {
		test(`${argv.join(" ")}: exit ${exit}, no store file is created`, async () => {
			expect<unknown>(await run(argv)).toEqual({ text, exit });
			expect<unknown>(fs.existsSync(data)).toBe(false);
		});

		test(`${argv.join(" ")}: exit ${exit} even with an unreadable store file`, async () => {
			fs.mkdirSync(data, { recursive: true });
			fs.writeFileSync(
				storeFile(),
				"this is not a database file. ".repeat(200),
			);
			expect<unknown>(await run(argv)).toEqual({ text, exit });
		});
	}
});

describe("the store is opened once per run, and only for the commands that need it", () => {
	/** A seam that counts how many times the store file is looked for. */
	function counting(options: Options = {}): {
		seam: Seam;
		opens: () => number;
	} {
		const inner = makeSeam(options);
		let opens = 0;
		const seam: Seam = {
			...inner,
			fs: {
				...inner.fs,
				exists: async (file) => {
					if (file === storeFile()) opens += 1;
					return inner.fs.exists(file);
				},
			},
		};
		return { seam, opens: () => opens };
	}

	const needing: [string, string[]][] = [
		["lookup", ["lookup", "npm/left-pad"]],
		["read", ["read", "L1"]],
		["draft", ["draft", "npm/left-pad", "problem"]],
		["send", ["send", "0123456789abcdef"]],
		["status", ["status"]],
	];
	for (const [name, argv] of needing) {
		test(`${name} opens it once`, async () => {
			const { seam, opens } = counting();
			await runCli(seam, argv);
			expect<unknown>(opens()).toBe(1);
		});
	}

	test("policy show, policy allow and a usage error do not open it", async () => {
		for (const [argv, interactive] of [
			[["policy", "show"], false],
			[["policy", "allow", work], true],
			[["policy", "allow", work], false],
			[["policy"], false],
			[["lookup"], false],
		] as [string[], boolean][]) {
			const { seam, opens } = counting({ interactive });
			await runCli(seam, argv);
			expect<unknown>(opens()).toBe(0);
		}
		expect<unknown>(fs.existsSync(data)).toBe(false);
	});
});

describe("a store the client cannot use stops the commands that need it, exit 3", () => {
	const newer = (): void => {
		fs.mkdirSync(data, { recursive: true });
		const db = new Database(storeFile());
		db.run("CREATE TABLE later (x TEXT)");
		db.run("PRAGMA user_version = 2");
		db.close();
	};
	const junk = (): void => {
		fs.mkdirSync(data, { recursive: true });
		fs.writeFileSync(storeFile(), "this is not a database file. ".repeat(200));
	};
	const needing: string[][] = [
		["lookup", "npm/left-pad"],
		["read", "L1"],
		["draft", "npm/left-pad", "problem"],
		["send", "0123456789abcdef"],
		["status"],
	];

	test("a store of a newer format", async () => {
		newer();
		const before = fs.readFileSync(storeFile());
		for (const argv of needing) {
			expect<unknown>(
				await run(argv, { stdin: JSON.stringify(PROBLEM) }),
			).toEqual({
				text: `the store ${storeFile()} was written by a newer version of this client; nothing was changed.`,
				exit: 3,
			});
		}
		expect<unknown>(fs.readFileSync(storeFile()).equals(before)).toBe(true);
	});

	test("a file that is not a database", async () => {
		junk();
		for (const argv of needing) {
			expect<unknown>(
				await run(argv, { stdin: JSON.stringify(PROBLEM) }),
			).toEqual({
				text: `the store ${storeFile()} cannot be read; nothing was changed.`,
				exit: 3,
			});
		}
	});

	test("policy show and policy allow still work", async () => {
		for (const damage of [newer, junk]) {
			fs.rmSync(data, { recursive: true, force: true });
			fs.rmSync(config, { recursive: true, force: true });
			damage();
			const shown = await run(["policy", "show"]);
			expect<unknown>(shown.exit).toBe(0);
			expect<unknown>(
				shown.text.startsWith(`policy file: ${config}/policy.json`),
			).toBe(true);
			expect<unknown>(
				await run(["policy", "allow", work], { interactive: true }),
			).toEqual({
				text: [
					`rule added: ${work} allow`,
					`effective mode for ${work}: allow`,
				].join("\n"),
				exit: 0,
			});
			// the usage error is still a usage error
			expect<unknown>((await run(["policy"])).exit).toBe(2);
		}
	});

	test("no home directory: the commands that need the store say so, exit 3", async () => {
		const options: Options = { env: {}, homeDir: "" };
		for (const argv of needing) {
			expect<unknown>(await run(argv, options)).toEqual({
				text: NO_HOME,
				exit: 3,
			});
		}
		expect<unknown>(await run(["policy", "show"], options)).toEqual({
			text: NO_HOME,
			exit: 3,
		});
	});
});

describe("an exception thrown by the seam is caught: exit 3, one line, nothing of the error", () => {
	test("a clock that throws is caught by openStore's own catch (the store cannot be read): exit 3", async () => {
		const inner = makeSeam();
		const seam: Seam = {
			...inner,
			now: () => {
				throw new Error("the clock failed");
			},
		};
		for (const argv of [
			["lookup", "npm/left-pad"],
			["status"],
			["draft", "npm/left-pad", "problem"],
		]) {
			const result = await runCli(seam, argv);
			expect<unknown>(result.exit).toBe(3);
			expect<unknown>(result.text.includes("the clock failed")).toBe(false);
			expect<unknown>(result.text.includes("\n")).toBe(false);
		}
	});

	test("an exception in the command line's own code is caught, and its message is not printed", async () => {
		const secret = `s-${randomAlnum(20)}`;
		const inner = makeSeam();
		const seam: Seam = {
			...inner,
			cwd: () => {
				throw new Error(`cannot find ${secret}`);
			},
		};
		// `policy show` asks the seam for the working directory itself
		expect<unknown>(await runCli(seam, ["policy", "show"])).toEqual({
			text: FAILED,
			exit: 3,
		});
	});
});

describe("the client uses the seam and nothing else", () => {
	const FORBIDDEN = [
		"process.",
		"Bun.spawn",
		"Bun.env",
		"Bun.file",
		"Bun.write",
		"Bun.stdin",
		"node:fs",
		"node:os",
		'from "fs"',
		'from "os"',
		'from "child_process"',
		'from "node:child_process"',
		"Date.now",
		"new Date(",
		"Math.random",
		"crypto.getRandomValues",
	];
	/** The one file that may open the SQLite store. */
	const SQLITE = "bun:sqlite";
	const SQLITE_FILE = "store.ts";
	const EXEMPT = new Set(["seam-real.ts", "main.ts", "testing.ts"]);

	test("no product file reaches the process, the clock, randomness or the file system directly", () => {
		const dir = import.meta.dir;
		const files = fs
			.readdirSync(dir)
			.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
			.filter((name) => !EXEMPT.has(name));
		// a wrong directory would scan nothing and pass: the files known to exist must be there
		for (const known of [
			"cli.ts",
			"rule.ts",
			"draft.ts",
			"send.ts",
			"lookup.ts",
			"status.ts",
			"policy-file.ts",
			"store.ts",
			"visibility.ts",
		]) {
			expect<unknown>(files.includes(known)).toBe(true);
		}
		const hits: string[] = [];
		for (const name of files) {
			const text = fs.readFileSync(path.join(dir, name), "utf8");
			for (const token of FORBIDDEN) {
				if (text.includes(token)) hits.push(`${name}: ${token}`);
			}
		}
		expect<unknown>(hits).toEqual([]);
	});

	test("no product file but store.ts uses SQLite, the exempt ones included", () => {
		const dir = import.meta.dir;
		const files = fs
			.readdirSync(dir)
			.filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"));
		for (const known of [...EXEMPT, SQLITE_FILE]) {
			expect<unknown>(files.includes(known)).toBe(true);
		}
		const hits = files.filter(
			(name) =>
				name !== SQLITE_FILE &&
				fs.readFileSync(path.join(dir, name), "utf8").includes(SQLITE),
		);
		expect<unknown>(hits).toEqual([]);
	});

	test("the SQLite scan can see a hit: store.ts does use it", () => {
		const text = fs.readFileSync(
			path.join(import.meta.dir, SQLITE_FILE),
			"utf8",
		);
		expect<unknown>(text.includes(`from "${SQLITE}"`)).toBe(true);
	});

	test("the scan can see a hit", () => {
		// the control: the real seam, which is exempt, does hold the tokens
		const text = fs.readFileSync(
			path.join(import.meta.dir, "seam-real.ts"),
			"utf8",
		);
		expect<unknown>(FORBIDDEN.some((token) => text.includes(token))).toBe(true);
	});
});
