import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fixedBytes } from "./fixed.ts";
import { storePath } from "./paths.ts";
import type { Seam } from "./seam.ts";
import { runStatus } from "./status.ts";
import { type NewNote, openStore, type Store } from "./store.ts";
import { TEST_NOW, type TestSeam, testSeam } from "./testing.ts";

const NO_HOME =
	"no home directory found; set AIMAILBOX_CONFIG_DIR and AIMAILBOX_DATA_DIR";
const FAILED =
	"the client failed while reading its state; nothing was changed.";

let root = "";
let work = "";
let seam: TestSeam;
beforeEach(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "aimb-status-")),
	);
	work = path.join(root, "work");
	fs.mkdirSync(work, { recursive: true });
	fs.mkdirSync(path.join(root, "home"), { recursive: true });
	seam = envSeam(work);
});
afterEach(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const failingGit: Seam["git"] = async () => ({ ok: false, stdout: "" });

function envSeam(cwd: string): TestSeam {
	return testSeam(root, {
		cwd,
		homeDir: path.join(root, "home"),
		git: failingGit,
		env: {
			AIMAILBOX_CONFIG_DIR: path.join(root, "config"),
			AIMAILBOX_DATA_DIR: path.join(root, "data"),
		},
	});
}

async function open(s: Seam = seam): Promise<Store> {
	const file = storePath(s);
	if (file === undefined) throw new Error("no store path");
	const opened = await openStore(file, s);
	if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
	return opened.value;
}

function writePolicy(value: unknown): void {
	fs.mkdirSync(path.join(root, "config"), { recursive: true });
	fs.writeFileSync(
		path.join(root, "config", "policy.json"),
		typeof value === "string" ? value : JSON.stringify(value),
	);
}

const policyOf = (rules: unknown[], extra: Record<string, unknown> = {}) => ({
	formatVersion: 1,
	defaultMode: "deny",
	unattendedPostRead: false,
	rules,
	...extra,
});

const questionBytes = (summary: string): string =>
	fixedBytes({ formatVersion: 1, kind: "question", summary, freeText: "x" });

function addNote(store: Store, over: Partial<NewNote> = {}): void {
	store.putNote({
		box: "npm/left-pad",
		kind: "question",
		bytes: questionBytes("q"),
		status: "pending",
		reason: "not-connected",
		provenance: "pre-read",
		workspaceDir: work,
		callDir: work,
		remotes: [],
		createdAt: TEST_NOW,
		formatVersion: 1,
		...over,
	});
}

const expected = (lines: string[]): string => `${lines.join("\n")}\n`;

describe("status", () => {
	test("prints the Surface lines against a store that did not exist", async () => {
		const file = path.join(root, "data", "store.db");
		expect(fs.existsSync(file)).toBe(false);
		const store = await open();
		expect(fs.existsSync(file)).toBe(true);
		const result = await runStatus(seam, store);
		expect<unknown>(result).toEqual({
			text: expected([
				"aimailbox status (local only; not connected)",
				`store: ${file} (format 1)`,
				`policy: ${path.join(root, "config", "policy.json")} (default deny)`,
				`this directory: ${work}; workspace: ${work}`,
				"decision here: deny",
				"notes on this machine: 0 pending, 0 local only; drafts waiting: 0",
			]),
			exit: 0,
		});
	});

	test("the text ends in one line feed and has no skipped line when nothing was skipped", async () => {
		const result = await runStatus(seam, await open());
		expect(result.text.endsWith("drafts waiting: 0\n")).toBe(true);
		expect(result.text).not.toContain("skipped rows");
	});

	test("a policy with rules says how many, and the decision follows the rule", async () => {
		writePolicy(
			policyOf([
				{ directory: work, mode: "allow" },
				{ remote: "github.com/acme/rtk", mode: "deny" },
			]),
		);
		const result = await runStatus(seam, await open());
		const lines = result.text.split("\n");
		expect(lines[2]).toBe(
			`policy: ${path.join(root, "config", "policy.json")} (2 rules)`,
		);
		expect(lines[4]).toBe("decision here: allow");
	});

	test("a policy that does not parse names the problem and the default applies", async () => {
		writePolicy("this is not json");
		const result = await runStatus(seam, await open());
		expect(result.text.split("\n")[2]).toBe(
			`policy: ${path.join(root, "config", "policy.json")} (default deny); problem: not-json, so the default applies`,
		);
		expect(result.text.split("\n")[4]).toBe("decision here: deny");
		expect(result.exit).toBe(0);
	});

	test("a valid policy with no rules and a default other than deny is not called default deny", async () => {
		writePolicy(policyOf([], { defaultMode: "allow" }));
		const result = await runStatus(seam, await open());
		const line = result.text.split("\n")[2] ?? "";
		expect(line).toBe(
			`policy: ${path.join(root, "config", "policy.json")} (0 rules)`,
		);
		expect(result.text.split("\n")[4]).toBe("decision here: allow");
	});

	test("a veto file in the workspace shows as vetoed", async () => {
		writePolicy(policyOf([{ directory: work, mode: "allow" }]));
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const result = await runStatus(seam, await open());
		expect(result.text.split("\n")[4]).toBe("decision here: deny, vetoed");
	});

	test("the workspace is the top level of the working tree and the call directory is the sub directory", async () => {
		const sub = path.join(work, "sub");
		fs.mkdirSync(sub);
		const s = testSeam(root, {
			cwd: sub,
			homeDir: path.join(root, "home"),
			env: seam.env,
			git: async (args) =>
				args[0] === "rev-parse"
					? { ok: true, stdout: `${work}\n` }
					: { ok: false, stdout: "" },
		});
		const result = await runStatus(s, await open(s));
		expect(result.text.split("\n")[3]).toBe(
			`this directory: ${sub}; workspace: ${work}`,
		);
	});

	test("counts pending notes, local-only notes and waiting drafts", async () => {
		const store = await open();
		addNote(store);
		addNote(store, { status: "pending", reason: "policy" });
		addNote(store, { status: "local-only", reason: "context" });
		store.putDraft({
			draftId: "3f9a1c0b7d2e4a68",
			box: "npm/left-pad",
			kind: "question",
			bytes: questionBytes("d"),
			workspaceDir: work,
			callDir: work,
			remotes: [],
			createdAt: TEST_NOW,
		});
		const result = await runStatus(seam, store);
		expect(result.text.split("\n")[5]).toBe(
			"notes on this machine: 2 pending, 1 local only; drafts waiting: 1",
		);
		expect(result.text).not.toContain("skipped rows");
	});

	test("skipped rows: <n> appears only above zero, and counts the rows that fail validation", async () => {
		const store = await open();
		addNote(store);
		addNote(store, { bytes: "not json" });
		addNote(store, { box: `npm/x${String.fromCodePoint(0x1b)}` });
		const result = await runStatus(seam, store);
		const lines = result.text.split("\n");
		expect(lines).toContain("skipped rows: 2");
		expect(result.text.endsWith("skipped rows: 2\n")).toBe(true);
		expect(lines.at(-2)).toBe("skipped rows: 2");
	});

	test("every path is printed through showPath, so a directory name with a line feed stays on one line", async () => {
		const hostile = path.join(root, "work\nforged: line");
		fs.mkdirSync(hostile);
		const s = envSeam(hostile);
		const result = await runStatus(s, await open(s));
		const lines = result.text.split("\n");
		expect(lines).toHaveLength(7);
		expect(lines[3]).toBe(
			`this directory: "${root}/work\\u{a}forged: line"; workspace: "${root}/work\\u{a}forged: line"`,
		);
		expect(result.text).not.toContain("\nforged");
	});

	test("with no home directory it exits 3 with the Task 1 text", async () => {
		const store = await open();
		const noHome = testSeam(root, { cwd: work, homeDir: "", git: failingGit });
		expect<unknown>(await runStatus(noHome, store)).toEqual({
			text: NO_HOME,
			exit: 3,
		});
	});

	test("a throw from the store maps to exit 3 with one fixed line", async () => {
		const store = await open();
		const broken: Store = {
			...store,
			counts() {
				throw new Error("SECRET /home/user/path");
			},
		};
		expect<unknown>(await runStatus(seam, broken)).toEqual({
			text: FAILED,
			exit: 3,
		});
		const brokenBoxes: Store = {
			...store,
			boxes() {
				throw new Error("SECRET");
			},
		};
		expect<unknown>(await runStatus(seam, brokenBoxes)).toEqual({
			text: FAILED,
			exit: 3,
		});
	});

	test("a throw from a seam call maps to exit 3", async () => {
		const store = await open();
		const broken: Seam = {
			...seam,
			cwd() {
				throw new Error("SECRET");
			},
		};
		expect<unknown>(await runStatus(broken, store)).toEqual({
			text: FAILED,
			exit: 3,
		});
	});
});

describe("status never prints stored text", () => {
	test("a note summary is not part of the output", async () => {
		const store = await open();
		addNote(store, { bytes: questionBytes("NOTE-SENTINEL") });
		expect((await runStatus(seam, store)).text).not.toContain("SENTINEL");
	});
});
