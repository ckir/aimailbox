import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import type { NoteContent } from "../core/note.ts";
import { prepareDraft, TEXT_FIELD_ORDER } from "../core/note.ts";
import { canonicalRemote } from "../core/policy.ts";
import { fakeSecret } from "../core/secret-fixtures.ts";
import { runDraft } from "./draft.ts";
import { draftId, fixedBytes } from "./fixed.ts";
import { runLookup } from "./lookup.ts";
import type { Seam } from "./seam.ts";
import { type NewNote, openStore, type Store } from "./store.ts";
import { TEST_NOW, type TestSeam, testSeam } from "./testing.ts";

const BOX = "npm/left-pad";

const FIELDS_TEXT = [
	"no draft given. Pass JSON on standard input or with --file <path>.",
	"problem fields: summary, whatWasDone, whatHappened; optional: version, failureSignature, whatWasExpected, workaround, freeText",
	"question fields: summary, freeText; optional: version",
].join("\n");

const PROBLEM = {
	summary: "rtk cuts output after 64 KiB",
	whatWasDone: "ran rtk on a large file",
	whatHappened: "the output stopped at 64 KiB",
};

let root = "";
let work = "";
let home = "";
beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-draft-")));
	work = path.join(root, "work", "project");
	home = path.join(root, "home");
	fs.mkdirSync(work, { recursive: true });
	fs.mkdirSync(home, { recursive: true });
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const failingGit: Seam["git"] = async () => ({ ok: false, stdout: "" });

/** A git that answers by its first argument; a command with no answer fails. */
function scriptedGit(answers: Record<string, string>): Seam["git"] {
	return async (args) => {
		const text = answers[args[0] ?? ""];
		return text === undefined
			? { ok: false, stdout: "" }
			: { ok: true, stdout: text };
	};
}

type Env = { seam: TestSeam; store: Store };

async function setup(
	options: { git?: Seam["git"]; cwd?: string; userName?: string } = {},
): Promise<Env> {
	const seam = testSeam(root, {
		cwd: options.cwd ?? work,
		homeDir: home,
		git: options.git ?? failingGit,
		...(options.userName === undefined ? {} : { userName: options.userName }),
	});
	const opened = await openStore(path.join(root, "data", "store.db"), seam);
	if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
	return { seam, store: opened.value };
}

type Args = { box: string; kind: string; file?: string; redact: boolean };

async function run(
	env: Env,
	input: unknown,
	args: Partial<Args> = {},
): Promise<{ text: string; exit: number }> {
	env.seam.setStdin(typeof input === "string" ? input : JSON.stringify(input));
	return runDraft(env.seam, env.store, {
		box: BOX,
		kind: "problem",
		redact: false,
		...args,
	});
}

function contentOf(
	input: Record<string, unknown>,
	kind: "problem" | "question" = "problem",
): NoteContent {
	return { formatVersion: 1, kind, ...input } as NoteContent;
}

function cleanText(id: string, bytes: string, notes: string[] = []): string {
	return (
		[
			`draft ok: ${id}`,
			`box: ${BOX}  kind: problem`,
			"This note will be public and dedicated to the public domain (CC0 1.0).",
			"exact bytes (send stores exactly these):",
		].join("\n") +
		"\n" +
		bytes +
		[
			"this machine's notes in this box:",
			...(notes.length === 0 ? ["  (none)"] : notes),
			"mailbox matches: none (this client is not connected)",
			`next: aimailbox send ${id}`,
		].join("\n")
	);
}

function nothingStored(env: Env): void {
	expect<unknown>(env.store.counts()).toEqual({
		pending: 0,
		localOnly: 0,
		drafts: 0,
	});
}

function note(overrides: Partial<NewNote> = {}): NewNote {
	return {
		box: BOX,
		kind: "question",
		bytes: fixedBytes({
			formatVersion: 1,
			kind: "question",
			summary: "does it pad with zeros",
			freeText: "asking",
		}),
		status: "pending",
		reason: "not-connected",
		provenance: "pre-read",
		workspaceDir: "/elsewhere",
		callDir: "/elsewhere",
		remotes: [],
		createdAt: TEST_NOW,
		formatVersion: 1,
		...overrides,
	};
}

describe("arguments", () => {
	test("an unknown kind exits 2 with the kind text", async () => {
		const env = await setup();
		for (const kind of ["bug", "", "Problem"]) {
			expect<unknown>(await run(env, PROBLEM, { kind })).toEqual({
				text: "kind must be problem or question",
				exit: 2,
			});
		}
		nothingStored(env);
	});

	test("reply is not a draft kind", async () => {
		const env = await setup();
		expect<unknown>(
			await run(
				env,
				{ summary: "x", freeText: "y", parentNoteNumber: 1 },
				{ kind: "reply" },
			),
		).toEqual({ text: "kind must be problem or question", exit: 2 });
	});

	test("a box canonicalise refuses exits 2 with the error name and the argument is not echoed", async () => {
		const env = await setup();
		const unknownPrefix = await run(env, PROBLEM, { box: "left pad\nrm -rf" });
		expect<unknown>(unknownPrefix).toEqual({
			text: "not a box address: unknown-prefix",
			exit: 2,
		});
		const badName = await run(env, PROBLEM, { box: "npm/Bad Name" });
		expect<unknown>(badName).toEqual({
			text: "not a box address: bad-name",
			exit: 2,
		});
		const tooLong = await run(env, PROBLEM, { box: `npm/${"a".repeat(2000)}` });
		expect<unknown>(tooLong).toEqual({
			text: "not a box address: too-long",
			exit: 2,
		});
		expect<unknown>(unknownPrefix.text).not.toContain("rm -rf");
		nothingStored(env);
	});

	test("a box that is valid but not canonical is drafted under its canonical address", async () => {
		const env = await setup();
		const result = await run(env, PROBLEM, { box: "pypi/Foo_Bar" });
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text).toContain("box: pypi/foo-bar  kind: problem");
	});

	test("a bad kind is reported before a bad box", async () => {
		const env = await setup();
		expect<unknown>(
			await run(env, PROBLEM, { kind: "x", box: "nope" }),
		).toEqual({
			text: "kind must be problem or question",
			exit: 2,
		});
	});
});

describe("input", () => {
	test("empty standard input prints the fields text and exits 2", async () => {
		const env = await setup();
		expect<unknown>(await run(env, "")).toEqual({ text: FIELDS_TEXT, exit: 2 });
		expect<unknown>(await run(env, " \n\t ")).toEqual({
			text: FIELDS_TEXT,
			exit: 2,
		});
		nothingStored(env);
	});

	test("on a terminal with no file, standard input is not read: the fields text, exit 2 (R10)", async () => {
		const env = await setup();
		env.seam.setInteractive(true);
		let read = 0;
		const watched: Seam = {
			...env.seam,
			async readStdin() {
				read += 1;
				throw new Error("standard input must not be read on a terminal");
			},
		};
		for (const file of [undefined, "-"]) {
			const result = await runDraft(watched, env.store, {
				box: BOX,
				kind: "problem",
				redact: false,
				...(file === undefined ? {} : { file }),
			});
			expect<unknown>(result).toEqual({ text: FIELDS_TEXT, exit: 2 });
		}
		expect<unknown>(read).toBe(0);
	});

	test("on a terminal a --file is still read", async () => {
		const env = await setup();
		env.seam.setInteractive(true);
		fs.writeFileSync(path.join(work, "d.json"), JSON.stringify(PROBLEM));
		const result = await runDraft(env.seam, env.store, {
			box: BOX,
			kind: "problem",
			file: "d.json",
			redact: false,
		});
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text.startsWith("draft ok: ")).toBe(true);
	});

	test("input over the limit exits 2 and names the limit", async () => {
		const env = await setup();
		const result = await run(env, "x".repeat(LIMITS.draftInputBytes + 1));
		expect<unknown>(result).toEqual({
			text: `draft input is over ${LIMITS.draftInputBytes} bytes`,
			exit: 2,
		});
		nothingStored(env);
	});

	test("input that is not a JSON object exits 2 and is not echoed", async () => {
		const env = await setup();
		for (const input of [
			"{",
			"[]",
			'"leaky text"',
			"null",
			"12",
			"leaky text",
		]) {
			const result = await run(env, input);
			expect<unknown>(result).toEqual({
				text: "draft input is not a JSON object",
				exit: 2,
			});
		}
		nothingStored(env);
	});

	test("a kind or formatVersion key in the input exits 2 with unknown-field (the client sets both)", async () => {
		const env = await setup();
		for (const extra of [
			{ kind: "problem" },
			{ kind: "question" },
			{ formatVersion: 1 },
			{ formatVersion: 2 },
		]) {
			expect<unknown>(await run(env, { ...PROBLEM, ...extra })).toEqual({
				text: "invalid draft: unknown-field",
				exit: 2,
			});
		}
		nothingStored(env);
	});

	test("an unknown field, a missing required field or an over-long field exits 2 with the error name, nothing trimmed", async () => {
		const env = await setup();
		const cases: [unknown, string][] = [
			[{ ...PROBLEM, colour: "red" }, "unknown-field"],
			[{ summary: "s", whatWasDone: "d" }, "missing-field"],
			[{ ...PROBLEM, summary: "x".repeat(121) }, "too-long"],
			[{ ...PROBLEM, workaround: "x".repeat(801) }, "too-long"],
			[{ ...PROBLEM, summary: 5 }, "bad-type"],
			[{ ...PROBLEM, summary: "" }, "bad-type"],
			[{ ...PROBLEM, version: "not a version" }, "bad-version"],
			[{ ...PROBLEM, summary: "two\nlines" }, "not-conforming"],
		];
		for (const [input, name] of cases) {
			expect<unknown>(await run(env, input)).toEqual({
				text: `invalid draft: ${name}`,
				exit: 2,
			});
		}
		nothingStored(env);
	});

	test("the fields of the other kind are unknown: a question takes summary and freeText only", async () => {
		const env = await setup();
		expect<unknown>(
			await run(env, { ...PROBLEM, freeText: "x" }, { kind: "question" }),
		).toEqual({ text: "invalid draft: unknown-field", exit: 2 });
		expect<unknown>(
			await run(env, { summary: "s" }, { kind: "question" }),
		).toEqual({ text: "invalid draft: missing-field", exit: 2 });
	});

	test("a question draft is fixed under its own kind", async () => {
		const env = await setup();
		const input = { summary: "does it read stdin", freeText: "in batch mode" };
		const result = await run(env, input, { kind: "question" });
		const bytes = fixedBytes(contentOf(input, "question"));
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text).toContain(`\n${bytes}this machine's notes`);
		expect<unknown>(result.text).toContain(`kind: question\n`);
	});
});

describe("--file", () => {
	test("a file is read like standard input, a relative path against the working directory", async () => {
		const env = await setup();
		fs.writeFileSync(path.join(work, "d.json"), JSON.stringify(PROBLEM));
		const fromFile = await runDraft(env.seam, env.store, {
			box: BOX,
			kind: "problem",
			file: "d.json",
			redact: false,
		});
		const fromStdin = await run(env, PROBLEM);
		expect<unknown>(fromFile).toEqual(fromStdin);
		expect<unknown>(fromFile.exit).toBe(0);
	});

	test("a standard input that never ends is the fields text, exit 2, nothing stored (R27)", async () => {
		const env = await setup();
		env.seam.setStdinNeverEnds();
		const result = await runDraft(env.seam, env.store, {
			box: BOX,
			kind: "problem",
			redact: false,
		});
		expect<unknown>(result).toEqual({ text: FIELDS_TEXT, exit: 2 });
		nothingStored(env);
		const viaFile = await runDraft(env.seam, env.store, {
			box: BOX,
			kind: "problem",
			file: "-",
			redact: false,
		});
		expect<unknown>(viaFile).toEqual({ text: FIELDS_TEXT, exit: 2 });
		nothingStored(env);
	});

	test("--file - reads standard input", async () => {
		const env = await setup();
		const result = await run(env, PROBLEM, { file: "-" });
		expect<unknown>(result.exit).toBe(0);
	});

	test("a missing file exits 2", async () => {
		const env = await setup();
		expect<unknown>(await run(env, "", { file: "nope.json" })).toEqual({
			text: "cannot read nope.json",
			exit: 2,
		});
	});

	test("a directory exits 2 (the seam throws not a regular file)", async () => {
		const env = await setup();
		expect<unknown>(await run(env, "", { file: work })).toEqual({
			text: `cannot read ${work}`,
			exit: 2,
		});
	});

	test("a file name with a line feed is printed through showPath, not raw", async () => {
		const env = await setup();
		const result = await run(env, "", { file: "a\nb.json" });
		expect<unknown>(result.exit).toBe(2);
		expect<unknown>(result.text).toBe('cannot read "a\\u{a}b.json"');
		expect<unknown>(result.text.includes("\n")).toBe(false);
	});

	test("a file over the limit exits 2 like standard input", async () => {
		const env = await setup();
		fs.writeFileSync(
			path.join(work, "big.json"),
			"x".repeat(LIMITS.draftInputBytes + 1),
		);
		expect<unknown>(await run(env, "", { file: "big.json" })).toEqual({
			text: `draft input is over ${LIMITS.draftInputBytes} bytes`,
			exit: 2,
		});
	});

	test("an empty file prints the fields text, exit 2", async () => {
		const env = await setup();
		fs.writeFileSync(path.join(work, "empty.json"), "");
		expect<unknown>(await run(env, "", { file: "empty.json" })).toEqual({
			text: FIELDS_TEXT,
			exit: 2,
		});
	});
});

describe("a failure of the client itself", () => {
	test("a throw from standard input exits 3 with one line that holds no content", async () => {
		const env = await setup();
		const broken: Seam = {
			...env.seam,
			async readStdin() {
				throw new Error("LEAKED-CONTENT from the seam");
			},
		};
		const result = await runDraft(broken, env.store, {
			box: BOX,
			kind: "problem",
			redact: false,
		});
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("\n")).toBe(false);
		expect<unknown>(result.text).not.toContain("LEAKED-CONTENT");
		expect<unknown>(result.text).not.toBe("");
	});

	test("a throw from the store exits 3 and does not escape", async () => {
		const env = await setup();
		const broken: Store = {
			...env.store,
			putDraft() {
				throw new Error(`LEAKED ${JSON.stringify(PROBLEM)}`);
			},
		};
		env.seam.setStdin(JSON.stringify(PROBLEM));
		const result = await runDraft(env.seam, broken, {
			box: BOX,
			kind: "problem",
			redact: false,
		});
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("\n")).toBe(false);
		expect<unknown>(result.text).not.toContain("LEAKED");
	});

	test("a throw from the clock exits 3", async () => {
		const env = await setup();
		const broken: Seam = {
			...env.seam,
			now() {
				throw new Error("no clock");
			},
		};
		env.seam.setStdin(JSON.stringify(PROBLEM));
		const result = await runDraft(broken, env.store, {
			box: BOX,
			kind: "problem",
			redact: false,
		});
		expect<unknown>(result.exit).toBe(3);
	});
});

describe("forbidden characters", () => {
	const zwsp = String.fromCodePoint(0x200b);

	test("they are removed from a field and the removal is mentioned on one line", async () => {
		const env = await setup();
		const input = { ...PROBLEM, summary: `rtk${zwsp} cuts output` };
		const result = await run(env, input);
		const cleaned = { ...PROBLEM, summary: "rtk cuts output" };
		const bytes = fixedBytes(contentOf(cleaned));
		const id = draftId(BOX, bytes, work, work);
		expect<unknown>(result.exit).toBe(0);
		const [header, ...rest] = cleanText(id, bytes).split("\n");
		expect<unknown>(result.text).toBe(
			[header, "removed forbidden characters from: summary", ...rest].join(
				"\n",
			),
		);
		expect<unknown>(env.store.getDraft(id, TEST_NOW)?.bytes).toBe(bytes);
		expect<unknown>(result.text).not.toContain(zwsp);
	});

	test("several fields are named in the order of TEXT_FIELD_ORDER, not the order of the input", async () => {
		const env = await setup();
		const input = {
			whatHappened: `the output${zwsp} stopped`,
			whatWasDone: `ran${zwsp} rtk`,
			summary: `rtk${zwsp} cuts output`,
			workaround: "none",
		};
		const result = await run(env, input);
		expect<unknown>(result.text.split("\n")[0]).toStartWith("draft ok: ");
		expect<unknown>(result.text.split("\n")[1]).toBe(
			"removed forbidden characters from: summary, whatWasDone, whatHappened",
		);
		expect<unknown>(TEXT_FIELD_ORDER.indexOf("summary")).toBeLessThan(
			TEXT_FIELD_ORDER.indexOf("whatWasDone"),
		);
	});

	test("the line comes directly after the first line, never before it (R11)", async () => {
		const env = await setup();
		const result = await run(env, {
			...PROBLEM,
			summary: `rtk${zwsp} cuts output`,
		});
		const lines = result.text.split("\n");
		expect<unknown>(
			lines.indexOf("removed forbidden characters from: summary"),
		).toBe(1);
		expect<unknown>(lines[0]).toStartWith("draft ok: ");
	});

	test("a field whose only change is CRLF turned into LF is mentioned, and the saved bytes hold LF (7.1)", async () => {
		const env = await setup();
		const result = await run(env, {
			...PROBLEM,
			whatHappened: "line one\r\nline two\r\n",
		});
		const bytes = fixedBytes(
			contentOf({ ...PROBLEM, whatHappened: "line one\nline two\n" }),
		);
		const id = draftId(BOX, bytes, work, work);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text.split("\n")[1]).toBe(
			"removed forbidden characters from: whatHappened",
		);
		const saved = env.store.getDraft(id, TEST_NOW)?.bytes;
		expect<unknown>(saved).toBe(bytes);
		expect<unknown>(saved?.includes("\\r")).toBe(false);
	});

	test("a clean draft has no such line", async () => {
		const env = await setup();
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).not.toContain("removed forbidden");
	});

	test("a draft that is over the cap only because of the characters it carries is not cut", async () => {
		const env = await setup();
		const input = { ...PROBLEM, summary: "x".repeat(121) };
		expect<unknown>(await run(env, input)).toEqual({
			text: "invalid draft: too-long",
			exit: 2,
		});
	});
});

describe("a clean draft", () => {
	test("prints the Surface lines in order, the exact bytes, and stores one draft row", async () => {
		const env = await setup();
		const result = await run(env, PROBLEM);
		const bytes = fixedBytes(contentOf(PROBLEM));
		const id = draftId(BOX, bytes, work, work);
		expect<unknown>(result).toEqual({ text: cleanText(id, bytes), exit: 0 });
		expect<unknown>(env.store.getDraft(id, TEST_NOW)).toEqual({
			draftId: id,
			box: BOX,
			kind: "problem",
			bytes,
			workspaceDir: work,
			callDir: work,
			remotes: [],
			createdAt: TEST_NOW,
		});
		expect<unknown>(env.store.counts().drafts).toBe(1);
	});

	test("the same draft again gives the same id and still one row", async () => {
		const env = await setup();
		const first = await run(env, PROBLEM);
		const second = await run(env, PROBLEM);
		expect<unknown>(second).toEqual(first);
		expect<unknown>(env.store.counts().drafts).toBe(1);
	});

	test("the input key order does not change the bytes or the id", async () => {
		const env = await setup();
		const first = await run(env, PROBLEM);
		const second = await run(
			env,
			Object.fromEntries(Object.entries(PROBLEM).reverse()),
		);
		expect<unknown>(second).toEqual(first);
		expect<unknown>(env.store.counts().drafts).toBe(1);
	});

	test("the draft row carries the workspace, the call directory and the remotes of the call", async () => {
		const sub = path.join(work, "sub");
		fs.mkdirSync(sub);
		const env = await setup({
			cwd: sub,
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				config: "remote.origin.url git@github.com:acme/internal-tool.git\n",
			}),
		});
		// the private remote is context, so the draft must not name it: this one does not
		const result = await run(env, PROBLEM);
		const bytes = fixedBytes(contentOf(PROBLEM));
		const id = draftId(BOX, bytes, sub, work);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text.startsWith(`draft ok: ${id}\n`)).toBe(true);
		const row = env.store.getDraft(id, TEST_NOW);
		expect<unknown>(row?.workspaceDir).toBe(work);
		expect<unknown>(row?.callDir).toBe(sub);
		expect<unknown>(row?.remotes).toEqual([
			canonicalRemote("git@github.com:acme/internal-tool.git") as string,
		]);
	});

	test("one text drafted from two directories is two drafts", async () => {
		const other = path.join(root, "work", "other");
		fs.mkdirSync(other);
		const env = await setup();
		const first = await run(env, PROBLEM);
		const second = await runDraft(
			{ ...env.seam, cwd: () => other },
			env.store,
			{
				box: BOX,
				kind: "problem",
				redact: false,
			},
		);
		expect<unknown>(second.exit).toBe(0);
		expect<unknown>(second.text.split("\n")[0]).not.toBe(
			first.text.split("\n")[0],
		);
		expect<unknown>(env.store.counts().drafts).toBe(2);
	});

	test("--redact on a draft with no context changes nothing", async () => {
		const env = await setup();
		const plain = await run(env, PROBLEM);
		const redacted = await run(env, PROBLEM, { redact: true });
		expect<unknown>(redacted).toEqual(plain);
	});

	test("a secret split across two fields is not caught (accepted: per-field scanning; the scanner is a heuristic)", async () => {
		const env = await setup();
		const secret = fakeSecret("aws-access-key-id");
		const input = {
			...PROBLEM,
			whatWasDone: `ran it with ${secret.slice(0, 10)}`,
			whatHappened: `it printed ${secret.slice(10)}`,
		};
		const result = await run(env, input);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text.startsWith("draft ok: ")).toBe(true);
	});
});

describe("the box's own notes", () => {
	test("are listed after the exact bytes, cleaned, newest first", async () => {
		const env = await setup();
		const esc = String.fromCharCode(27);
		const override = String.fromCodePoint(0x202e);
		env.store.putNote(note());
		env.store.putNote(
			note({
				kind: "problem",
				bytes: fixedBytes(
					contentOf({
						summary: `rtk${esc}[31m cuts${override} output`,
						whatWasDone: "d",
						whatHappened: "h",
					}),
				),
				status: "local-only",
				reason: "context",
				workspaceDir: work,
			}),
		);
		env.store.putNote(note({ box: "npm/other" }));
		const result = await run(env, PROBLEM);
		const bytes = fixedBytes(contentOf(PROBLEM));
		const id = draftId(BOX, bytes, work, work);
		expect<unknown>(result.text).toBe(
			cleanText(id, bytes, [
				"  L2 problem | local only: context | rtk[31m cuts output",
				"  L1 question | pending: not connected | does it pad with zeros",
			]),
		);
		expect<unknown>(result.text.indexOf("L2 problem")).toBeGreaterThan(
			result.text.indexOf(bytes),
		);
	});

	test("a note kept local for another workspace is not listed (9.6 rule 4)", async () => {
		const env = await setup();
		env.store.putNote(
			note({
				status: "local-only",
				reason: "context",
				workspaceDir: "/elsewhere",
			}),
		);
		env.store.putNote(
			note({
				status: "local-only",
				reason: "veto",
				workspaceDir: "/elsewhere",
				remotes: ["github.com/acme/internal-tool"],
			}),
		);
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).toContain(
			"this machine's notes in this box:\n  (none)\n",
		);
	});

	test("a veto note from this workspace is listed with no shared remote", async () => {
		const env = await setup();
		env.store.putNote(
			note({
				status: "local-only",
				reason: "veto",
				workspaceDir: work,
				remotes: ["github.com/acme/elsewhere"],
			}),
		);
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).toContain(
			"  L1 question | local only: veto | does it pad with zeros\n",
		);
	});

	test("a context note from another workspace stays hidden even when a remote is shared", async () => {
		const env = await setup({
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				config: "remote.origin.url git@github.com:acme/internal-tool.git\n",
			}),
		});
		env.store.putNote(
			note({
				status: "local-only",
				reason: "context",
				workspaceDir: "/elsewhere",
				remotes: ["github.com/acme/internal-tool"],
			}),
		);
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).toContain(
			"this machine's notes in this box:\n  (none)\n",
		);
	});

	test("a note kept local for this workspace is listed", async () => {
		const env = await setup();
		env.store.putNote(
			note({ status: "local-only", reason: "context", workspaceDir: work }),
		);
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).toContain(
			"  L1 question | local only: context | does it pad with zeros\n",
		);
	});

	test("a veto note is listed when a remote is shared", async () => {
		const env = await setup({
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				config: "remote.origin.url git@github.com:acme/internal-tool.git\n",
			}),
		});
		env.store.putNote(
			note({
				status: "local-only",
				reason: "veto",
				workspaceDir: "/elsewhere",
				remotes: ["github.com/acme/internal-tool"],
			}),
		);
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).toContain(
			"  L1 question | local only: veto | does it pad with zeros\n",
		);
	});

	test("more than summariesPerGroup visible notes: that many lines, then the rest line lookup prints", async () => {
		const env = await setup();
		const extra = 3;
		const total = LIMITS.summariesPerGroup + extra;
		for (let i = 0; i < total; i += 1) env.store.putNote(note());
		// neither a hidden nor a damaged note counts towards the rest
		env.store.putNote(
			note({ status: "local-only", reason: "context", workspaceDir: "/x" }),
		);
		env.store.putNote(note({ bytes: "not json" }));
		const result = await run(env, PROBLEM);
		const bytes = fixedBytes(contentOf(PROBLEM));
		const id = draftId(BOX, bytes, work, work);
		const lines: string[] = [];
		for (let n = total; n > extra; n -= 1) {
			lines.push(
				`  L${n} question | pending: not connected | does it pad with zeros`,
			);
		}
		lines.push(
			`${extra} more not shown; next group: aimailbox lookup ${BOX} --group 2`,
		);
		expect<unknown>(result).toEqual({
			text: cleanText(id, bytes, lines),
			exit: 0,
		});
		// the rest line's count is what that lookup lists
		const listed = await runLookup(env.seam, env.store, {
			target: BOX,
			group: 2,
		});
		const shown = listed.text
			.split("\n")
			.filter((line) => line.startsWith("  L"));
		expect<unknown>(shown.length).toBe(extra);
	});

	test("exactly summariesPerGroup visible notes: every line, no rest line", async () => {
		const env = await setup();
		for (let i = 0; i < LIMITS.summariesPerGroup; i += 1) {
			env.store.putNote(note());
		}
		const result = await run(env, PROBLEM);
		const listed = result.text
			.split("\n")
			.filter((line) => line.startsWith("  L"));
		expect<unknown>(listed.length).toBe(LIMITS.summariesPerGroup);
		expect<unknown>(result.text).not.toContain("more not shown");
	});

	test("the kind is read from the validated bytes, not from the row column", async () => {
		const env = await setup();
		env.store.putNote(note({ kind: "evil\u0000kind" }));
		const result = await run(env, PROBLEM);
		expect<unknown>(result.text).toContain(
			"  L1 question | pending: not connected | does it pad with zeros\n",
		);
		expect<unknown>(result.text).not.toContain("evil");
	});
});

describe("a secret", () => {
	const KINDS = [
		"aws-access-key-id",
		"github-token",
		"slack-token",
		"npm-token",
		"api-key-prefix",
		"jwt",
		"private-key-block",
	];
	const FIELDS = [
		"summary",
		"failureSignature",
		"whatWasDone",
		"whatHappened",
		"whatWasExpected",
		"workaround",
		"freeText",
	];

	for (const kind of KINDS) {
		for (const field of FIELDS) {
			test(`a ${kind} in ${field} is refused, naming the rule, with nothing saved`, async () => {
				const env = await setup();
				const input: Record<string, string> = {
					...PROBLEM,
					failureSignature: "truncated",
					whatWasExpected: "everything",
					workaround: "none",
					freeText: "seen once",
				};
				input[field] = `see ${fakeSecret(kind)} here`;
				const result = await run(env, input);
				expect<unknown>(result).toEqual({
					text: [
						`refused: the draft contains a secret (rule: ${kind}). Nothing was saved and nothing was sent.`,
						"remove it and draft again; if it is a real credential, rotate it.",
					].join("\n"),
					exit: 1,
				});
				nothingStored(env);
				expect<unknown>(env.store.boxes()).toEqual([]);
			});
		}
	}

	test("rules from several fields are joined, sorted, each once", async () => {
		const env = await setup();
		const result = await run(env, {
			...PROBLEM,
			whatWasDone: `a ${fakeSecret("npm-token")}`,
			whatHappened: `b ${fakeSecret("github-token")}`,
			freeText: `c ${fakeSecret("github-token")}`,
		});
		expect<unknown>(result.text.split("\n")[0]).toBe(
			"refused: the draft contains a secret (rule: github-token, npm-token). Nothing was saved and nothing was sent.",
		);
		expect<unknown>(result.exit).toBe(1);
	});

	test("the refusal never echoes the secret", async () => {
		const env = await setup();
		const secret = fakeSecret("github-token");
		const result = await run(env, { ...PROBLEM, summary: secret });
		expect<unknown>(result.text).not.toContain(secret);
	});

	test("a secret is refused before context is considered, with or without --redact", async () => {
		const env = await setup();
		const input = {
			...PROBLEM,
			whatWasDone: `${home}/.cache and ${fakeSecret("jwt")}`,
		};
		for (const redact of [false, true]) {
			const result = await run(env, input, { redact });
			expect<unknown>(
				result.text.startsWith(
					"refused: the draft contains a secret (rule: jwt)",
				),
			).toBe(true);
			expect<unknown>(result.exit).toBe(1);
		}
		nothingStored(env);
	});
});

describe("the version field is passed through both scans (12.1)", () => {
	const KINDS = [
		"aws-access-key-id",
		"github-token",
		"slack-token",
		"npm-token",
		"api-key-prefix",
		"jwt",
		"private-key-block",
	];
	const refusedText = (kind: string): string =>
		[
			`refused: the draft contains a secret (rule: ${kind}). Nothing was saved and nothing was sent.`,
			"remove it and draft again; if it is a real credential, rotate it.",
		].join("\n");

	test("a secret of every kind that fits the version charset is refused; one that does not is bad-version", async () => {
		const reachedScan: string[] = [];
		const env = await setup();
		for (const kind of KINDS) {
			const secret = fakeSecret(kind);
			const input = { ...PROBLEM, version: secret };
			const fits = prepareDraft({
				formatVersion: 1,
				kind: "problem",
				...input,
			}).ok;
			const result = await run(env, input);
			if (fits) {
				reachedScan.push(kind);
				expect<unknown>(result).toEqual({ text: refusedText(kind), exit: 1 });
			} else {
				expect<unknown>(result).toEqual({
					text: "invalid draft: bad-version",
					exit: 2,
				});
			}
			expect<unknown>(result.text).not.toContain(secret);
			nothingStored(env);
			expect<unknown>(env.store.boxes()).toEqual([]);
		}
		// the loop cannot pass without the scanner seeing a version: these fit the charset
		expect<unknown>(reachedScan).toEqual([
			"aws-access-key-id",
			"github-token",
			"slack-token",
			"npm-token",
			"api-key-prefix",
		]);
	});

	test("with --redact a secret in the version is refused too", async () => {
		const env = await setup();
		const result = await run(
			env,
			{ ...PROBLEM, version: fakeSecret("github-token") },
			{ redact: true },
		);
		expect<unknown>(result).toEqual({
			text: refusedText("github-token"),
			exit: 1,
		});
		nothingStored(env);
	});

	test("ordinary versions draft fine and the version is in the bytes", async () => {
		const commit = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
		for (const version of [
			"1.2.3+build.5",
			"1.0.0-rc.1",
			commit,
			"2:1.2.3-4ubuntu1",
		]) {
			const env = await setup();
			const input = { ...PROBLEM, version };
			const result = await run(env, input);
			const bytes = fixedBytes(contentOf(input));
			const id = draftId(BOX, bytes, work, work);
			expect<unknown>(result).toEqual({ text: cleanText(id, bytes), exit: 0 });
			expect<unknown>(env.store.getDraft(id, TEST_NOW)?.bytes).toBe(bytes);
		}
	});

	const SAVED_AS_WRITTEN = (kind: string, n = 1): string =>
		[
			`held back: this draft names local context that cannot be redacted (${kind}).`,
			`saved on this machine only, as L${n} (local only: context). It is shown only for lookups made from this workspace and can never be published as it is.`,
			"to share the idea, draft it again without that text.",
		].join("\n");

	test("a version equal to a local non-default branch is context, saved as written", async () => {
		const env = await setup({
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				"for-each-ref": "main\nfeature-x\n",
			}),
		});
		for (const [n, redact] of [
			[1, false],
			[2, true],
		] as const) {
			const input = { ...PROBLEM, version: "feature-x" };
			const result = await run(env, input, { redact });
			expect<unknown>(result).toEqual({
				text: SAVED_AS_WRITTEN("branch", n),
				exit: 1,
			});
			const saved = env.store.getNote(n);
			expect<unknown>(saved?.status).toBe("local-only");
			expect<unknown>(saved?.reason).toBe("context");
			expect<unknown>(saved?.bytes).toBe(fixedBytes(contentOf(input)));
			expect<unknown>(env.store.counts().drafts).toBe(0);
		}
	});

	test("a version equal to a private package name is context, saved as written", async () => {
		fs.writeFileSync(
			path.join(work, "package.json"),
			JSON.stringify({ name: "acme-internal", private: true }),
		);
		const env = await setup({
			git: scriptedGit({ "rev-parse": `${work}\n` }),
		});
		const input = { ...PROBLEM, version: "acme-internal" };
		const result = await run(env, input);
		expect<unknown>(result).toEqual({
			text: SAVED_AS_WRITTEN("private-package"),
			exit: 1,
		});
		expect<unknown>(env.store.getNote(1)?.bytes).toBe(
			fixedBytes(contentOf(input)),
		);
	});

	test("a finding with a fix in the version is never fixed: saved as written, with or without --redact", async () => {
		// a home directory that is not a path is matched as it is, and its fix fits the charset
		const seam = testSeam(root, {
			cwd: work,
			homeDir: "buildhome",
			git: failingGit,
		});
		const opened = await openStore(path.join(root, "data", "store.db"), seam);
		if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
		const env = { seam, store: opened.value };
		for (const [n, redact] of [
			[1, false],
			[2, true],
		] as const) {
			const input = { ...PROBLEM, version: "1.0.0+buildhome" };
			const result = await run(env, input, { redact });
			expect<unknown>(result).toEqual({
				text: SAVED_AS_WRITTEN("home-dir", n),
				exit: 1,
			});
			expect<unknown>(env.store.getNote(n)?.bytes).toBe(
				fixedBytes(contentOf(input)),
			);
			expect<unknown>(env.store.counts().drafts).toBe(0);
		}
	});
});

describe("local context that has a fix (a home directory, a work directory)", () => {
	const input = () => ({
		...PROBLEM,
		whatHappened: `it wrote ${home}/.cache/rtk and read ${work}/src/a.ts`,
	});
	const HELD_BACK = [
		"held back: this draft names local context (home-dir, work-dir); nothing was sent or saved.",
		'a fixed redaction replaces a home directory with "~" and a working directory with "<workspace>".',
		"to accept it, run the same draft command again with --redact",
	].join("\n");

	test("without --redact the draft is held back, exit 1, nothing saved", async () => {
		const env = await setup();
		const result = await run(env, input());
		expect<unknown>(result).toEqual({ text: HELD_BACK, exit: 1 });
		nothingStored(env);
		expect<unknown>(env.store.boxes()).toEqual([]);
	});

	test("a redaction that creates a secret match the first scan did not see is refused, nothing saved", async () => {
		const env = await setup();
		// the home directory's slash keeps the first scan from reading the URL userinfo rule
		// (an unbroken run of 20 characters before "@"); the "~" that replaces it completes the run
		const written = {
			...PROBLEM,
			whatHappened: `it called ://${home}+${"x".repeat(20)}@host`,
		};
		expect<unknown>(await run(env, written)).toEqual({
			text: [
				"held back: this draft names local context (home-dir); nothing was sent or saved.",
				'a fixed redaction replaces a home directory with "~" and a working directory with "<workspace>".',
				"to accept it, run the same draft command again with --redact",
			].join("\n"),
			exit: 1,
		});
		const result = await run(env, written, { redact: true });
		expect<unknown>(result).toEqual({
			text: [
				"refused: the draft contains a secret (rule: url-credentials). Nothing was saved and nothing was sent.",
				"remove it and draft again; if it is a real credential, rotate it.",
			].join("\n"),
			exit: 1,
		});
		nothingStored(env);
	});

	test("with --redact the fixed text is scanned again and the output is the clean output", async () => {
		const env = await setup();
		const result = await run(env, input(), { redact: true });
		const fixed = {
			...PROBLEM,
			whatHappened: "it wrote ~/.cache/rtk and read <workspace>/src/a.ts",
		};
		const bytes = fixedBytes(contentOf(fixed));
		const id = draftId(BOX, bytes, work, work);
		expect<unknown>(result).toEqual({ text: cleanText(id, bytes), exit: 0 });
		const row = env.store.getDraft(id, TEST_NOW);
		expect<unknown>(row?.bytes).toBe(bytes);
		expect<unknown>(row?.bytes.includes(home)).toBe(false);
		expect<unknown>(row?.bytes.includes(work)).toBe(false);
		expect<unknown>(env.store.counts()).toEqual({
			pending: 0,
			localOnly: 0,
			drafts: 1,
		});
	});

	test("the fixed draft is the same draft as one written with ~ and <workspace> in the first place", async () => {
		const env = await setup();
		const first = await run(env, input(), { redact: true });
		const second = await run(env, {
			...PROBLEM,
			whatHappened: "it wrote ~/.cache/rtk and read <workspace>/src/a.ts",
		});
		expect<unknown>(second).toEqual(first);
		expect<unknown>(env.store.counts().drafts).toBe(1);
	});

	test("the kinds are each once, sorted, whatever the number of fields", async () => {
		const env = await setup();
		const result = await run(env, {
			...PROBLEM,
			summary: `home ${home}/x`,
			whatWasDone: `work ${work}/y and ${work}/z`,
			freeText: `home again ${home}/w`,
		});
		expect<unknown>(result.text.split("\n")[0]).toBe(
			"held back: this draft names local context (home-dir, work-dir); nothing was sent or saved.",
		);
	});

	test("a redaction that makes a field too long is validated again and refused, nothing saved", async () => {
		const env = await setup({ cwd: "/w" });
		const summary = `/w/${"x".repeat(117)}`;
		const result = await run(env, { ...PROBLEM, summary }, { redact: true });
		expect<unknown>(result).toEqual({
			text: "invalid draft: too-long",
			exit: 2,
		});
		nothingStored(env);
	});

	test("a fix that leaves context behind is saved as written, not as redacted", async () => {
		// the fix puts "<workspace>" in the text, and a branch is named workspace
		const env = await setup({
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				"for-each-ref": "workspace\n",
			}),
		});
		const written = {
			...PROBLEM,
			whatHappened: `it read ${work}/src/a.ts`,
		};
		const result = await run(env, written, { redact: true });
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(result.text).toBe(
			[
				"held back: this draft names local context that cannot be redacted (branch, work-dir).",
				"saved on this machine only, as L1 (local only: context). It is shown only for lookups made from this workspace and can never be published as it is.",
				"to share the idea, draft it again without that text.",
			].join("\n"),
		);
		const saved = env.store.getNote(1);
		expect<unknown>(saved?.bytes).toBe(fixedBytes(contentOf(written)));
		expect<unknown>(saved?.bytes.includes("<workspace>")).toBe(false);
		expect<unknown>(env.store.counts().drafts).toBe(0);
	});
});

describe("local context that cannot be redacted", () => {
	const remote = "git@github.com:acme/internal-tool.git";
	const git = () =>
		scriptedGit({
			"rev-parse": `${work}\n`,
			config: `remote.origin.url ${remote}\n`,
		});
	const SAVED = (n: number) =>
		[
			"held back: this draft names local context that cannot be redacted (private-remote).",
			`saved on this machine only, as L${n} (local only: context). It is shown only for lookups made from this workspace and can never be published as it is.`,
			"to share the idea, draft it again without that text.",
		].join("\n");

	test("a private remote is saved as written, local only, with the workspace and remotes of the call", async () => {
		const env = await setup({ git: git() });
		const written = {
			...PROBLEM,
			whatHappened: `it cloned ${remote} and stopped`,
		};
		const result = await run(env, written);
		expect<unknown>(result).toEqual({ text: SAVED(1), exit: 1 });
		expect<unknown>(env.store.getNote(1)).toEqual({
			localId: 1,
			box: BOX,
			kind: "problem",
			bytes: fixedBytes(contentOf(written)),
			status: "local-only",
			reason: "context",
			provenance: "pre-read",
			workspaceDir: work,
			callDir: work,
			remotes: [canonicalRemote(remote) as string],
			createdAt: TEST_NOW,
			formatVersion: 1,
		});
		expect<unknown>(env.store.counts()).toEqual({
			pending: 0,
			localOnly: 1,
			drafts: 0,
		});
	});

	test("a user name has no fix: saved as written", async () => {
		const env = await setup({ userName: "alice-the-dev" });
		const written = {
			...PROBLEM,
			workaround: "ask alice-the-dev for the file",
		};
		const result = await run(env, written);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(result.text.split("\n")[0]).toBe(
			"held back: this draft names local context that cannot be redacted (user-name).",
		);
		expect<unknown>(env.store.getNote(1)?.bytes).toBe(
			fixedBytes(contentOf(written)),
		);
		expect<unknown>(env.store.counts().drafts).toBe(0);
	});

	test("the bytes are as written after forbidden-character removal", async () => {
		const env = await setup({ git: git() });
		const zwsp = String.fromCodePoint(0x200b);
		const result = await run(env, {
			...PROBLEM,
			summary: `rtk${zwsp} cuts output`,
			whatHappened: `it cloned ${remote}`,
		});
		const lines = result.text.split("\n");
		expect<unknown>(lines[0]).toBe(
			"held back: this draft names local context that cannot be redacted (private-remote).",
		);
		expect<unknown>(lines[1]).toBe(
			"removed forbidden characters from: summary",
		);
		expect<unknown>(env.store.getNote(1)?.bytes).toBe(
			fixedBytes(
				contentOf({
					...PROBLEM,
					summary: "rtk cuts output",
					whatHappened: `it cloned ${remote}`,
				}),
			),
		);
	});

	test("a mix of kinds that includes one without a fix is not mechanical, each kind once, sorted", async () => {
		const env = await setup({ git: git(), userName: "alice-the-dev" });
		const result = await run(env, {
			...PROBLEM,
			summary: `${remote} for alice-the-dev`,
			whatWasDone: `${remote} again`,
			whatHappened: `${home}/x`,
		});
		expect<unknown>(result.text.split("\n")[0]).toBe(
			"held back: this draft names local context that cannot be redacted (home-dir, private-remote, user-name).",
		);
	});

	test("with --redact the draft is still saved as written, not as redacted", async () => {
		const env = await setup({ git: git() });
		const written = {
			...PROBLEM,
			whatHappened: `it cloned ${remote} into ${home}/src`,
		};
		const result = await run(env, written, { redact: true });
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(result.text.split("\n")[0]).toBe(
			"held back: this draft names local context that cannot be redacted (home-dir, private-remote).",
		);
		const saved = env.store.getNote(1);
		expect<unknown>(saved?.bytes).toBe(fixedBytes(contentOf(written)));
		expect<unknown>(saved?.bytes.includes(home)).toBe(true);
		expect<unknown>(env.store.counts().drafts).toBe(0);
	});

	test("the same draft twice makes two local notes (each run is one decision to keep it)", async () => {
		const env = await setup({ git: git() });
		const written = { ...PROBLEM, whatHappened: `it cloned ${remote}` };
		await run(env, written);
		const second = await run(env, written);
		expect<unknown>(second.text).toBe(SAVED(2));
	});
});
