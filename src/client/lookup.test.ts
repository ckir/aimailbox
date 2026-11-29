import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { canonicalise } from "../core/address.ts";
import { LIMITS } from "../core/limits.ts";
import { fixedBytes } from "./fixed.ts";
import { runLookup, runRead } from "./lookup.ts";
import type { Seam } from "./seam.ts";
import { type NewNote, openStore, type Store } from "./store.ts";
import { TEST_NOW, type TestSeam, testSeam } from "./testing.ts";

const ESC = String.fromCodePoint(0x1b);
const RLO = String.fromCodePoint(0x202e);
const BOX = "tool/example.com/acme/rtk";
const NPM = "npm/left-pad";
const FAILED = "the client failed while listing notes; nothing was changed.";
const READ_FAILED =
	"the client failed while reading the note; nothing was changed.";
const NEXT_DRAFT = (box: string) =>
	`next: aimailbox draft ${box} <problem|question> --file <draft.json>   (run without input to see the fields)`;
const MAILBOX_LINE =
	"mailbox notes: none (this client is not connected; only this machine's notes are listed)";
const NO_NOTES = "this machine has no notes for this box.";
const NOTES_HEAD =
	"this machine's notes for this box (written here; not from the mailbox):";

let root = "";
let work = "";
let home = "";
beforeEach(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "aimb-lookup-")),
	);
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
	options: { git?: Seam["git"]; cwd?: string } = {},
): Promise<Env> {
	const seam = testSeam(root, {
		cwd: options.cwd ?? work,
		homeDir: home,
		git: options.git ?? failingGit,
	});
	const opened = await openStore(path.join(root, "data", "store.db"), seam);
	if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
	return { seam, store: opened.value };
}

const problemBytes = (summary: string, version?: string): string =>
	fixedBytes({
		formatVersion: 1,
		kind: "problem",
		summary,
		whatWasDone: "ran it",
		whatHappened: "it stopped",
		...(version === undefined ? {} : { version }),
	});

const questionBytes = (summary: string): string =>
	fixedBytes({
		formatVersion: 1,
		kind: "question",
		summary,
		freeText: "does it",
	});

type NoteOptions = Partial<NewNote>;

function add(env: Env, options: NoteOptions = {}): number {
	const saved = env.store.putNote({
		box: BOX,
		kind: "question",
		bytes: questionBytes("a question"),
		status: "pending",
		reason: "not-connected",
		provenance: "pre-read",
		workspaceDir: work,
		callDir: work,
		remotes: [],
		createdAt: TEST_NOW,
		formatVersion: 1,
		...options,
	});
	return saved.localId;
}

async function look(
	env: Env,
	target: string,
	extra: { installed?: string; group?: number } = {},
): Promise<{ text: string; exit: number }> {
	return runLookup(env.seam, env.store, {
		target,
		group: extra.group ?? 1,
		...(extra.installed === undefined ? {} : { installed: extra.installed }),
	});
}

describe("lookup output", () => {
	test("prints the Surface lines in order", async () => {
		const env = await setup();
		add(env, { bytes: questionBytes("does rtk read stdin in batch mode") }); // L1
		add(env, { box: NPM }); // L2, another box
		add(env, {
			kind: "problem",
			bytes: problemBytes("rtk cuts output after 64 KiB", "1.2.1"),
		}); // L3
		// L1 is local only: context, written here
		env.store.putNote({
			box: BOX,
			kind: "question",
			bytes: questionBytes("does rtk read stdin in batch mode"),
			status: "local-only",
			reason: "context",
			provenance: "pre-read",
			workspaceDir: work,
			callDir: work,
			remotes: [],
			createdAt: TEST_NOW,
			formatVersion: 1,
		}); // L4
		const result = await look(env, BOX, { installed: "1.2.1" });
		expect<unknown>(result).toEqual({
			text: [
				`lookup ${BOX}`,
				"installed version: 1.2.1 (given)",
				NOTES_HEAD,
				"  L4 question | local only: context | does rtk read stdin in batch mode",
				"  L3 problem | pending: not connected | rtk cuts output after 64 KiB | version 1.2.1",
				"  L1 question | pending: not connected | does rtk read stdin in batch mode",
				MAILBOX_LINE,
				NEXT_DRAFT(BOX),
			].join("\n"),
			exit: 0,
		});
	});

	test("with no notes the notes block is the one fixed line", async () => {
		const env = await setup();
		const result = await look(env, BOX);
		expect<unknown>(result).toEqual({
			text: [
				`lookup ${BOX}`,
				"installed version: unknown",
				NO_NOTES,
				MAILBOX_LINE,
				NEXT_DRAFT(BOX),
			].join("\n"),
			exit: 0,
		});
	});

	test("the next line names draft with notes and without", async () => {
		const env = await setup();
		expect((await look(env, NPM)).text.split("\n").at(-1)).toBe(
			NEXT_DRAFT(NPM),
		);
		add(env, { box: NPM });
		expect((await look(env, NPM)).text.split("\n").at(-1)).toBe(
			NEXT_DRAFT(NPM),
		);
	});

	test("a spelling that canonicalises is looked up under its canonical address", async () => {
		const env = await setup();
		const result = await look(env, "pypi/Foo_Bar");
		expect(result.text.split("\n")[0]).toBe("lookup pypi/foo-bar");
		expect(result.text.split("\n").at(-1)).toBe(NEXT_DRAFT("pypi/foo-bar"));
	});

	test("a version on the note is omitted when absent and printed when present", async () => {
		const env = await setup();
		add(env, { kind: "problem", bytes: problemBytes("no version here") });
		add(env, { kind: "problem", bytes: problemBytes("with version", "2.0.0") });
		const lines = (await look(env, BOX)).text.split("\n");
		expect(lines).toContain(
			"  L2 problem | pending: not connected | with version | version 2.0.0",
		);
		expect(lines).toContain(
			"  L1 problem | pending: not connected | no version here",
		);
	});

	test("the kind comes from the validated bytes, not from the kind column", async () => {
		const env = await setup();
		add(env, {
			kind: `problem${ESC}[31m`,
			bytes: questionBytes("really a question"),
		});
		const text = (await look(env, BOX)).text;
		expect(text).toContain(
			"  L1 question | pending: not connected | really a question",
		);
		expect(text).not.toContain(ESC);
	});
});

describe("lookup summaries are cleaned", () => {
	test("a stored summary with an escape sequence or a bidirectional override never prints it", async () => {
		const env = await setup();
		const raw = `${JSON.stringify({
			formatVersion: 1,
			kind: "question",
			summary: `before${ESC}[31m red${RLO}after`,
			freeText: "does it",
		})}\n`;
		add(env, { bytes: raw });
		const result = await look(env, BOX);
		expect(result.text).not.toContain(ESC);
		expect(result.text).not.toContain(RLO);
		expect(result.text).toContain(
			"  L1 question | pending: not connected | before[31m redafter",
		);
		expect(result.exit).toBe(0);
	});

	test("every printed line is single-line text", async () => {
		const env = await setup();
		add(env, { bytes: questionBytes("x".repeat(LIMITS.summaryCodePoints)) });
		const lines = (await look(env, BOX)).text.split("\n");
		const noteLine = lines.find((line) => line.startsWith("  L1 "));
		expect(noteLine).toBe(
			`  L1 question | pending: not connected | ${"x".repeat(LIMITS.summaryCodePoints)}`,
		);
	});

	test("a damaged row is not listed and the others are", async () => {
		const env = await setup();
		add(env, { bytes: "this is not json" });
		add(env, { bytes: questionBytes("fine") });
		const text = (await look(env, BOX)).text;
		expect(text).toContain("  L2 question | pending: not connected | fine");
		expect(text).not.toContain("L1 ");
		expect(text).not.toContain("not json");
	});
});

describe("installed version", () => {
	const npmLock = (version: string) =>
		JSON.stringify({
			lockfileVersion: 3,
			packages: { "": { name: "app" }, "node_modules/left-pad": { version } },
		});

	test("npm reads package-lock.json", async () => {
		const env = await setup();
		fs.writeFileSync(path.join(work, "package-lock.json"), npmLock("1.3.0"));
		const text = (await look(env, NPM)).text;
		expect(text.split("\n")[1]).toBe(
			"installed version: 1.3.0 (from package-lock.json)",
		);
	});

	test("cargo reads Cargo.lock", async () => {
		const env = await setup();
		fs.writeFileSync(
			path.join(work, "Cargo.lock"),
			'[[package]]\nname = "serde"\nversion = "1.0.5"\n',
		);
		const text = (await look(env, "cargo/serde")).text;
		expect(text.split("\n")[1]).toBe(
			"installed version: 1.0.5 (from Cargo.lock)",
		);
	});

	test("go reads go.mod", async () => {
		const env = await setup();
		fs.writeFileSync(
			path.join(work, "go.mod"),
			"module example.com/app\n\nrequire github.com/acme/lib v1.2.3\n",
		);
		const text = (await look(env, "go/github.com/acme/lib")).text;
		expect(text.split("\n")[1]).toBe("installed version: v1.2.3 (from go.mod)");
	});

	test("a given version wins over the lock file and says so", async () => {
		const env = await setup();
		fs.writeFileSync(path.join(work, "package-lock.json"), npmLock("1.3.0"));
		const text = (await look(env, NPM, { installed: "1.2.1" })).text;
		expect(text.split("\n")[1]).toBe("installed version: 1.2.1 (given)");
	});

	test("a given version is accepted for pypi and tool, which have no file", async () => {
		const env = await setup();
		expect(
			(await look(env, "pypi/requests", { installed: "2.31.0" })).text,
		).toContain("installed version: 2.31.0 (given)");
		expect((await look(env, BOX, { installed: "1.0.0" })).text).toContain(
			"installed version: 1.0.0 (given)",
		);
	});

	test("pypi and tool print unknown without a given version, whatever files are there", async () => {
		const env = await setup();
		fs.writeFileSync(path.join(work, "package-lock.json"), npmLock("1.3.0"));
		fs.writeFileSync(path.join(work, "Cargo.lock"), "x");
		expect((await look(env, "pypi/left-pad")).text.split("\n")[1]).toBe(
			"installed version: unknown",
		);
		expect((await look(env, BOX)).text.split("\n")[1]).toBe(
			"installed version: unknown",
		);
	});

	test("a file of another ecosystem is not read for this box", async () => {
		const env = await setup();
		fs.writeFileSync(
			path.join(work, "Cargo.lock"),
			'[[package]]\nname = "left-pad"\nversion = "1.0.5"\n',
		);
		expect((await look(env, NPM)).text.split("\n")[1]).toBe(
			"installed version: unknown",
		);
	});

	test("two recorded versions are unknown", async () => {
		const env = await setup();
		fs.writeFileSync(
			path.join(work, "package-lock.json"),
			JSON.stringify({
				lockfileVersion: 3,
				packages: {
					"node_modules/left-pad": { version: "1.3.0" },
					"node_modules/a/node_modules/left-pad": { version: "1.2.0" },
				},
			}),
		);
		expect((await look(env, NPM)).text.split("\n")[1]).toBe(
			"installed version: unknown",
		);
	});

	test("the lock file is read from the workspace directory, not the call directory", async () => {
		const top = path.join(root, "work", "top");
		const sub = path.join(top, "sub");
		fs.mkdirSync(sub, { recursive: true });
		fs.writeFileSync(path.join(top, "package-lock.json"), npmLock("1.3.0"));
		const env = await setup({
			cwd: sub,
			git: scriptedGit({ "rev-parse": `${top}\n` }),
		});
		expect((await look(env, NPM)).text.split("\n")[1]).toBe(
			"installed version: 1.3.0 (from package-lock.json)",
		);
	});

	test("an invalid --installed value exits 2 and is not echoed", async () => {
		const env = await setup();
		const bad = "bad version SENTINEL";
		const result = await look(env, NPM, { installed: bad });
		expect(result.exit).toBe(2);
		expect(result.text).toBe("--installed is not a valid version for this box");
		expect(result.text).not.toContain("SENTINEL");
		const empty = await look(env, NPM, { installed: "" });
		expect(empty.exit).toBe(2);
	});

	test("a lock file that is a directory is ignored", async () => {
		const env = await setup();
		fs.mkdirSync(path.join(work, "package-lock.json"));
		const result = await look(env, NPM);
		expect(result.exit).toBe(0);
		expect(result.text.split("\n")[1]).toBe("installed version: unknown");
	});
});

describe("visibility (9.6 rule 4)", () => {
	const SHOWN = (id: number) => `  L${id} question | `;
	const ghit = (remote: string) =>
		scriptedGit({
			"rev-parse": `${work}\n`,
			config: `remote.origin.url ${remote}\n`,
		});

	test("a pending note shows from any directory", async () => {
		const env = await setup();
		const id = add(env, { workspaceDir: "/somewhere/else", callDir: "/x" });
		expect((await look(env, BOX)).text).toContain(SHOWN(id));
	});

	test("a local-only context note shows only from the workspace it was written in", async () => {
		const env = await setup();
		const same = add(env, {
			status: "local-only",
			reason: "context",
			workspaceDir: work,
		});
		const other = add(env, {
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
			remotes: [],
		});
		const text = (await look(env, BOX)).text;
		expect(text).toContain(SHOWN(same));
		expect(text).not.toContain(SHOWN(other));
	});

	test("a context note of another workspace stays hidden even when the remotes are shared", async () => {
		const env = await setup({ git: ghit("https://github.com/acme/rtk.git") });
		const id = add(env, {
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
			remotes: ["github.com/acme/rtk"],
		});
		expect((await look(env, BOX)).text).not.toContain(SHOWN(id));
	});

	test("a veto note shows when a remote is shared, or when the workspace directory is the same", async () => {
		const env = await setup({ git: ghit("https://github.com/acme/rtk.git") });
		const shared = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: "/somewhere/else",
			remotes: ["github.com/other/thing", "github.com/acme/rtk"],
		});
		const equal = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: work,
			remotes: [],
		});
		const neither = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: "/somewhere/else",
			remotes: ["github.com/other/thing"],
		});
		const text = (await look(env, BOX)).text;
		expect(text).toContain(SHOWN(shared));
		expect(text).toContain(SHOWN(equal));
		expect(text).not.toContain(SHOWN(neither));
	});

	test("a veto note of a directory with no shared remote shows from the same workspace only", async () => {
		const env = await setup();
		const equal = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: work,
		});
		const other = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: "/somewhere/else",
		});
		const text = (await look(env, BOX)).text;
		expect(text).toContain(SHOWN(equal));
		expect(text).not.toContain(SHOWN(other));
	});

	test("notes of another box never show", async () => {
		const env = await setup();
		const mine = add(env, { box: NPM });
		const theirs = add(env, { box: "npm/other" });
		const text = (await look(env, NPM)).text;
		expect(text).toContain(SHOWN(mine));
		expect(text).not.toContain(SHOWN(theirs));
	});

	test("npm/MEAN and npm/mean list separately", async () => {
		const env = await setup();
		const upper = add(env, { box: "npm/MEAN", bytes: questionBytes("upper") });
		const lower = add(env, { box: "npm/mean", bytes: questionBytes("lower") });
		const a = (await look(env, "npm/MEAN")).text;
		expect(a).toContain(
			`  L${upper} question | pending: not connected | upper`,
		);
		expect(a).not.toContain("lower");
		const b = (await look(env, "npm/mean")).text;
		expect(b).toContain(
			`  L${lower} question | pending: not connected | lower`,
		);
		expect(b).not.toContain("upper");
	});
});

describe("groups", () => {
	test("ten are shown, the rest line carries the exact command, and --group pages on", async () => {
		const env = await setup();
		for (let i = 1; i <= 25; i += 1) {
			add(env, { box: NPM, bytes: questionBytes(`note ${i}`) });
		}
		const ids = (text: string) =>
			text
				.split("\n")
				.filter((line) => line.startsWith("  L"))
				.map((line) => line.split(" ")[2]);
		const g1 = (await look(env, NPM)).text;
		expect(ids(g1)).toEqual([
			"L25",
			"L24",
			"L23",
			"L22",
			"L21",
			"L20",
			"L19",
			"L18",
			"L17",
			"L16",
		]);
		expect(g1).toContain(
			"15 more not shown; next group: aimailbox lookup npm/left-pad --group 2",
		);
		const lines = g1.split("\n");
		// the rest line follows the list and comes before the mailbox line
		expect(lines.indexOf(MAILBOX_LINE)).toBe(
			lines.findIndex((line) => line.startsWith("15 more")) + 1,
		);

		const g2 = (await look(env, NPM, { group: 2 })).text;
		expect(ids(g2)).toEqual([
			"L15",
			"L14",
			"L13",
			"L12",
			"L11",
			"L10",
			"L9",
			"L8",
			"L7",
			"L6",
		]);
		expect(g2).toContain(
			"5 more not shown; next group: aimailbox lookup npm/left-pad --group 3",
		);

		const g3 = (await look(env, NPM, { group: 3 })).text;
		expect(ids(g3)).toEqual(["L5", "L4", "L3", "L2", "L1"]);
		expect(g3).not.toContain("more not shown");
	});

	test("exactly summariesPerGroup notes have no rest line", async () => {
		const env = await setup();
		for (let i = 0; i < LIMITS.summariesPerGroup; i += 1)
			add(env, { box: NPM });
		expect((await look(env, NPM)).text).not.toContain("more not shown");
	});

	test("a group past the last shows the heading and a fixed line", async () => {
		const env = await setup();
		add(env, { box: NPM });
		const result = await look(env, NPM, { group: 4 });
		expect(result.exit).toBe(0);
		expect(result.text.split("\n")).toContain("  (no notes in this group)");
		expect(result.text).not.toContain(NO_NOTES);
	});

	test("--group 0, a negative, a fraction and not-a-number exit 2", async () => {
		const env = await setup();
		for (const group of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			const result = await look(env, NPM, { group });
			expect<unknown>(result).toEqual({
				text: "--group must be a whole number of 1 or more",
				exit: 2,
			});
		}
	});
});

describe("bare names", () => {
	test("a name equal to the last segment of exactly one stored box lists that box", async () => {
		const env = await setup();
		add(env, { box: NPM, bytes: questionBytes("hello") });
		add(env, { box: "npm/other" });
		const result = await look(env, "left-pad");
		expect(result.exit).toBe(0);
		expect(result.text.split("\n")[0]).toBe(`lookup ${NPM}`);
		expect(result.text).toContain("hello");
		expect(result.text.split("\n").at(-1)).toBe(NEXT_DRAFT(NPM));
	});

	test("a scoped npm box is found by the last segment", async () => {
		const env = await setup();
		add(env, { box: "npm/@acme/widget" });
		expect((await look(env, "widget")).text.split("\n")[0]).toBe(
			"lookup npm/@acme/widget",
		);
	});

	test("two boxes list the several-boxes text and exit 0", async () => {
		const env = await setup();
		add(env, { box: "npm/rtk" });
		add(env, { box: BOX });
		expect<unknown>(await look(env, "rtk")).toEqual({
			text: [
				`several boxes match "rtk": npm/rtk, ${BOX}; run again with one of them`,
				"next: aimailbox lookup npm/rtk",
			].join("\n"),
			exit: 0,
		});
	});

	test("a name that matches two boxes never lists the notes of either", async () => {
		const env = await setup();
		add(env, { box: "npm/rtk", bytes: questionBytes("one-SENTINEL") });
		add(env, { box: BOX, bytes: questionBytes("two-SENTINEL") });
		const text = (await look(env, "rtk")).text;
		expect(text).not.toContain("SENTINEL");
	});

	test("no box known prints the Surface text and the first accepted address", async () => {
		const env = await setup();
		expect<unknown>(await look(env, "rtk")).toEqual({
			text: [
				'no box known for "rtk"; give an address: npm/rtk, cargo/rtk, pypi/rtk, go/<module> or tool/<host>/<path>',
				"next: aimailbox lookup npm/rtk",
			].join("\n"),
			exit: 0,
		});
	});

	test("the next line for a name with a slash is the first accepted prefix, or absent", async () => {
		const env = await setup();
		for (const name of ["my/tool", "@acme/widget", "example.com/acme/rtk"]) {
			const result = await look(env, name);
			expect(result.exit).toBe(0);
			const lines = result.text.split("\n");
			const first = ["npm", "cargo", "pypi", "go", "tool"]
				.map((p) => canonicalise(`${p}/${name}`))
				.find((r) => r.ok);
			if (first === undefined || !first.ok) {
				expect(lines).toHaveLength(1);
				continue;
			}
			expect(lines).toHaveLength(2);
			expect(lines[1]).toBe(`next: aimailbox lookup ${first.value}`);
			// the line is a command whose address canonicalise accepts, unchanged
			expect(canonicalise(first.value)).toEqual({
				ok: true,
				value: first.value,
			});
		}
		expect((await look(env, "@acme/widget")).text.split("\n")[1]).toBe(
			"next: aimailbox lookup npm/@acme/widget",
		);
		expect((await look(env, "example.com/acme/rtk")).text.split("\n")[1]).toBe(
			"next: aimailbox lookup go/example.com/acme/rtk",
		);
	});

	test("a name no prefix accepts leaves the next line out", async () => {
		const env = await setup();
		const result = await look(env, "..");
		expect(result.exit).toBe(0);
		expect(result.text.split("\n")).toHaveLength(1);
		expect(result.text.startsWith('no box known for "..";')).toBe(true);
	});

	test("a name that is itself a canonical address is used as one", async () => {
		const env = await setup();
		const result = await look(env, "npm/not-stored-yet");
		expect(result.text.split("\n")[0]).toBe("lookup npm/not-stored-yet");
		expect(result.text).toContain(NO_NOTES);
	});

	test("characters outside the allowed set exit 2 and the name is never echoed", async () => {
		const env = await setup();
		for (const name of [
			"bad name",
			"rtk;rm",
			`a${ESC}b`,
			`na${String.fromCodePoint(0xef)}ve`,
			"it's",
			'a"b',
			"a\nb",
			"x$(y)",
			"",
		]) {
			const result = await look(env, name);
			expect(result.exit).toBe(2);
			expect(result.text).toBe(
				"not a box address or a name: use letters, digits and . _ @ ~ / - only",
			);
		}
	});

	test("a box known only from notes hidden from here is not offered", async () => {
		const env = await setup();
		add(env, {
			box: "npm/rtk",
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
		});
		add(env, { box: BOX });
		const result = await look(env, "rtk");
		expect(result.text.split("\n")[0]).toBe(`lookup ${BOX}`);
		const none = await look(env, "only-hidden");
		expect(none.text.startsWith('no box known for "only-hidden"')).toBe(true);
	});

	test("a box whose only notes are hidden is not named by a bare lookup", async () => {
		const env = await setup();
		add(env, {
			box: "npm/@secret/hidden-tool",
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
		});
		const result = await look(env, "hidden-tool");
		expect(result.text.startsWith('no box known for "hidden-tool"')).toBe(true);
		expect(result.text).not.toContain("@secret");
	});
});

describe("bare npm names typed in the wrong case (6.2 rule 7, R12)", () => {
	const several = (name: string, boxes: string[]) =>
		[
			`several boxes match "${name}": ${boxes.join(", ")}; run again with one of them`,
			`next: aimailbox lookup ${boxes[0]}`,
		].join("\n");

	test("MEAN with only npm/mean stored lists it and the client does not pick", async () => {
		const env = await setup();
		add(env, { box: "npm/mean", bytes: questionBytes("MEAN-SENTINEL") });
		expect<unknown>(await look(env, "MEAN")).toEqual({
			text: several("MEAN", ["npm/mean"]),
			exit: 0,
		});
	});

	test("MEAN with npm/mean and npm/Mean lists both, in the order of boxes()", async () => {
		const env = await setup();
		add(env, { box: "npm/mean" });
		add(env, { box: "npm/Mean" });
		expect<unknown>(await look(env, "MEAN")).toEqual({
			text: several("MEAN", env.store.boxes()),
			exit: 0,
		});
		expect(env.store.boxes()).toEqual(["npm/Mean", "npm/mean"]);
	});

	test("an exact match wins: mean with npm/MEAN and npm/mean lists npm/mean", async () => {
		const env = await setup();
		add(env, { box: "npm/MEAN", bytes: questionBytes("upper") });
		add(env, { box: "npm/mean", bytes: questionBytes("lower") });
		const result = await look(env, "mean");
		expect(result.text.split("\n")[0]).toBe("lookup npm/mean");
		expect(result.text).toContain("lower");
		expect(result.text).not.toContain("upper");
	});

	test("an exact match on a scoped box wins over a case variant", async () => {
		const env = await setup();
		add(env, { box: "npm/@acme/Widget" });
		add(env, { box: "npm/@acme/widget" });
		expect((await look(env, "widget")).text.split("\n")[0]).toBe(
			"lookup npm/@acme/widget",
		);
	});

	test("a box of another ecosystem that differs only by case is not offered", async () => {
		const env = await setup();
		add(env, { box: "cargo/serde" });
		add(env, { box: "pypi/requests" });
		add(env, { box: "tool/example.com/acme/rtk" });
		for (const name of ["SERDE", "Requests", "RTK"]) {
			const result = await look(env, name);
			expect(result.text.startsWith(`no box known for "${name}"`)).toBe(true);
			expect(result.text).not.toContain("several boxes");
		}
	});

	test("a case variant known only from a hidden note is not offered", async () => {
		const env = await setup();
		add(env, {
			box: "npm/@secret/hidden-tool",
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
		});
		const result = await look(env, "HIDDEN-TOOL");
		expect(result.text.startsWith('no box known for "HIDDEN-TOOL"')).toBe(true);
		expect(result.text).not.toContain("@secret");
		expect(result.text).not.toContain("several boxes");
	});

	test("a visible case variant is offered when another variant is hidden", async () => {
		const env = await setup();
		add(env, {
			box: "npm/Mean",
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
		});
		add(env, { box: "npm/mean" });
		expect<unknown>(await look(env, "MEAN")).toEqual({
			text: several("MEAN", ["npm/mean"]),
			exit: 0,
		});
	});

	test("a name that fails the charset gate is never echoed, case variants or not", async () => {
		const env = await setup();
		add(env, { box: "npm/mean" });
		for (const name of ["MEAN ", "ME;AN", `MEAN${ESC}`]) {
			const result = await look(env, name);
			expect(result.exit).toBe(2);
			expect(result.text).not.toContain("MEAN");
			expect(result.text).not.toContain("several boxes");
		}
	});
});

describe("lookup validates what any store hands it", () => {
	test("a row whose bytes fail validation is skipped even when the store did not skip it", async () => {
		const env = await setup();
		add(env, { bytes: questionBytes("GOOD-SENTINEL") });
		const [row] = env.store.notesForBox(BOX);
		if (row === undefined) throw new Error("no row");
		const store: Store = {
			...env.store,
			notesForBox: () => [{ ...row, localId: 7, bytes: "BAD-SENTINEL" }, row],
		};
		const result = await runLookup(env.seam, store, { target: BOX, group: 1 });
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(result.text).not.toContain("BAD-SENTINEL");
		expect<unknown>(result.text).not.toContain("L7");
		expect<unknown>(result.text).toContain(
			`  L${row.localId} question | pending: not connected | GOOD-SENTINEL`,
		);
	});
});

describe("failures", () => {
	test("a throw from the store maps to exit 3 with one fixed line", async () => {
		const env = await setup();
		const store: Store = {
			...env.store,
			notesForBox() {
				throw new Error("SECRET /home/user/path");
			},
		};
		const result = await runLookup(env.seam, store, { target: NPM, group: 1 });
		expect<unknown>(result).toEqual({ text: FAILED, exit: 3 });
	});

	test("a throw from boxes() maps to exit 3 for a bare name", async () => {
		const env = await setup();
		const store: Store = {
			...env.store,
			boxes() {
				throw new Error("SECRET");
			},
		};
		const result = await runLookup(env.seam, store, {
			target: "rtk",
			group: 1,
		});
		expect<unknown>(result).toEqual({ text: FAILED, exit: 3 });
	});

	test("a throw from a seam call maps to exit 3", async () => {
		const env = await setup();
		const seam: Seam = {
			...env.seam,
			cwd() {
				throw new Error("SECRET");
			},
		};
		const result = await runLookup(seam, env.store, { target: NPM, group: 1 });
		expect<unknown>(result).toEqual({ text: FAILED, exit: 3 });
	});
});

describe("read", () => {
	test("prints the note re-serialised by fixedBytes between the two lines", async () => {
		const env = await setup();
		add(env, { box: NPM });
		add(env, { box: NPM });
		const bytes = problemBytes("rtk cuts output after 64 KiB", "1.2.1");
		const id = add(env, { box: NPM, kind: "problem", bytes });
		expect(id).toBe(3);
		const result = await runRead(env.seam, env.store, "L3");
		expect<unknown>(result).toEqual({
			text: `L3 npm/left-pad problem (pending: not connected)\n${bytes}end of L3\n`,
			exit: 0,
		});
	});

	test("a row with extra whitespace and reordered keys prints the canonical form", async () => {
		const env = await setup();
		const messy = `  {\n "summary" :  "tidy me",\n\t"freeText": "does it" ,"kind":"question",\n"formatVersion":1}  \n\n`;
		const id = add(env, { bytes: messy });
		const result = await runRead(env.seam, env.store, `L${id}`);
		expect<unknown>(result).toEqual({
			text: `L${id} ${BOX} question (pending: not connected)\n${questionBytes("tidy me")}end of L${id}\n`,
			exit: 0,
		});
		expect(result.text).not.toContain("  {");
	});

	test("the kind and label come from the validated bytes and the table", async () => {
		const env = await setup();
		const id = add(env, {
			kind: "problem",
			bytes: questionBytes("q"),
			status: "local-only",
			reason: "veto",
			workspaceDir: work,
		});
		const result = await runRead(env.seam, env.store, `L${id}`);
		expect(result.text.split("\n")[0]).toBe(
			`L${id} ${BOX} question (local only: veto)`,
		);
	});

	test("an unknown number exits 1", async () => {
		const env = await setup();
		add(env);
		for (const id of ["L2", "L0", "L99999"]) {
			expect<unknown>(await runRead(env.seam, env.store, id)).toEqual({
				text: `no such note: ${id}`,
				exit: 1,
			});
		}
	});

	test("a malformed number exits 1 with a fixed text that never echoes the argument", async () => {
		const env = await setup();
		add(env);
		for (const bad of [
			"3",
			"l1",
			"L",
			"L-1",
			"L1.5",
			"L1x",
			"L 1",
			`L1${ESC}`,
			"L1234567890123456",
			"",
		]) {
			const result = await runRead(env.seam, env.store, bad);
			expect<unknown>(result).toEqual({
				text: "no such note: not a note number (a note is named L<number>, for example L3)",
				exit: 1,
			});
		}
	});

	test("a note the lookup would not show is not readable from here either", async () => {
		const env = await setup();
		const hidden = add(env, {
			status: "local-only",
			reason: "context",
			workspaceDir: "/somewhere/else",
			bytes: questionBytes("HIDDEN-SENTINEL"),
		});
		const vetoed = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: "/somewhere/else",
			remotes: ["github.com/other/thing"],
			bytes: questionBytes("VETO-SENTINEL"),
		});
		for (const id of [hidden, vetoed]) {
			const result = await runRead(env.seam, env.store, `L${id}`);
			expect<unknown>(result).toEqual({
				text: `no such note: L${id}`,
				exit: 1,
			});
		}
		const shown = add(env, {
			status: "local-only",
			reason: "context",
			workspaceDir: work,
		});
		expect((await runRead(env.seam, env.store, `L${shown}`)).exit).toBe(0);
	});

	test("a pending note of another directory is readable", async () => {
		const env = await setup();
		const id = add(env, { workspaceDir: "/somewhere/else" });
		expect((await runRead(env.seam, env.store, `L${id}`)).exit).toBe(0);
	});

	test("a veto note is readable from a workspace sharing a remote", async () => {
		const env = await setup({
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				config: "remote.origin.url https://github.com/acme/rtk.git\n",
			}),
		});
		const id = add(env, {
			status: "local-only",
			reason: "veto",
			workspaceDir: "/somewhere/else",
			remotes: ["github.com/acme/rtk"],
		});
		expect((await runRead(env.seam, env.store, `L${id}`)).exit).toBe(0);
	});

	test("a row that fails prepareDraft is not printed", async () => {
		const env = await setup();
		const row = {
			localId: 1,
			box: BOX,
			kind: "question",
			bytes: JSON.stringify({
				formatVersion: 1,
				kind: "question",
				summary: "LEAK-SENTINEL",
				freeText: "x",
				extra: "unknown field",
			}),
			status: "pending" as const,
			reason: "not-connected" as const,
			provenance: "pre-read" as const,
			workspaceDir: work,
			callDir: work,
			remotes: [],
			createdAt: TEST_NOW,
			formatVersion: 1 as const,
		};
		const store: Store = { ...env.store, getNote: () => row };
		const result = await runRead(env.seam, store, "L1");
		expect<unknown>(result).toEqual({ text: "no such note: L1", exit: 1 });
	});

	test("a row whose bytes are not JSON is not printed", async () => {
		const env = await setup();
		add(env, { bytes: "not json LEAK-SENTINEL" });
		const result = await runRead(env.seam, env.store, "L1");
		expect<unknown>(result).toEqual({ text: "no such note: L1", exit: 1 });
	});

	test("a row whose box is not a canonical address is not printed", async () => {
		const env = await setup();
		const row = {
			localId: 1,
			box: `npm/x${ESC}[31m`,
			kind: "question",
			bytes: questionBytes("fine"),
			status: "pending" as const,
			reason: "not-connected" as const,
			provenance: "pre-read" as const,
			workspaceDir: work,
			callDir: work,
			remotes: [],
			createdAt: TEST_NOW,
			formatVersion: 1 as const,
		};
		const store: Store = { ...env.store, getNote: () => row };
		const result = await runRead(env.seam, store, "L1");
		expect<unknown>(result).toEqual({ text: "no such note: L1", exit: 1 });
		expect(result.text).not.toContain(ESC);
	});

	test("a throw from the store maps to exit 3 with one fixed line", async () => {
		const env = await setup();
		const store: Store = {
			...env.store,
			getNote() {
				throw new Error("SECRET /home/user/path");
			},
		};
		const result = await runRead(env.seam, store, "L1");
		expect<unknown>(result).toEqual({ text: READ_FAILED, exit: 3 });
	});

	test("a throw from a seam call maps to exit 3", async () => {
		const env = await setup();
		add(env);
		const seam: Seam = {
			...env.seam,
			cwd() {
				throw new Error("SECRET");
			},
		};
		expect<unknown>(await runRead(seam, env.store, "L1")).toEqual({
			text: READ_FAILED,
			exit: 3,
		});
	});
});
