import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import type { NoteContent } from "../core/note.ts";
import { fakeSecret, randomAlnum } from "../core/secret-fixtures.ts";
import { runDraft } from "./draft.ts";
import { draftId, fixedBytes } from "./fixed.ts";
import { runLookup } from "./lookup.ts";
import { shellQuote, showPath } from "./paths.ts";
import { allowDirectory } from "./policy-file.ts";
import type { Seam } from "./seam.ts";
import { runSend } from "./send.ts";
import { type DraftRow, openStore, type Store } from "./store.ts";
import { TEST_NOW, type TestSeam, testSeam } from "./testing.ts";

const BOX = "npm/left-pad";

const PROBLEM = {
	summary: "rtk cuts output after 64 KiB",
	whatWasDone: "ran rtk on a large file",
	whatHappened: "the output stopped at 64 KiB",
};

let root = "";
let work = "";
let other = "";
let home = "";
let config = "";
let dbPath = "";
beforeEach(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-send-")));
	work = path.join(root, "work", "project");
	other = path.join(root, "other", "place");
	home = path.join(root, "home");
	config = path.join(root, "config");
	dbPath = path.join(root, "data", "store.db");
	for (const dir of [work, other, home]) fs.mkdirSync(dir, { recursive: true });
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

type SeamOptions = {
	git?: Seam["git"];
	env?: Record<string, string | undefined>;
	homeDir?: string;
};

type Env = {
	/** The seam the store was opened with, called from `work`. */
	seam: TestSeam;
	store: Store;
	/** A new seam over the same temporary tree, called from `cwd`. */
	at(cwd: string, options?: SeamOptions): TestSeam;
};

function makeSeam(cwd: string, options: SeamOptions = {}): TestSeam {
	return testSeam(root, {
		cwd,
		homeDir: options.homeDir ?? home,
		env: { AIMAILBOX_CONFIG_DIR: config, ...options.env },
		git: options.git ?? failingGit,
	});
}

async function setup(options: SeamOptions = {}): Promise<Env> {
	const seam = makeSeam(work, options);
	const opened = await openStore(dbPath, seam);
	if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
	return {
		seam,
		store: opened.value,
		at: (cwd, more = options) => makeSeam(cwd, more),
	};
}

type Mode = "allow" | "confirm-each" | "deny";

function policy(
	defaultMode: Mode,
	rules: { directory?: string; remote?: string; mode: Mode }[] = [],
): object {
	return { formatVersion: 1, defaultMode, unattendedPostRead: false, rules };
}

function writePolicy(value: object | string): void {
	fs.mkdirSync(config, { recursive: true });
	fs.writeFileSync(
		path.join(config, "policy.json"),
		typeof value === "string" ? value : JSON.stringify(value),
	);
}

/** Drafts `input` from `seam` and returns the id the draft printed. */
async function draftOn(
	env: Env,
	seam: TestSeam = env.seam,
	input: object = PROBLEM,
	box: string = BOX,
	kind = "problem",
): Promise<string> {
	seam.setStdin(JSON.stringify(input));
	const result = await runDraft(seam, env.store, {
		box,
		kind,
		redact: false,
	});
	const id = /^draft ok: ([0-9a-f]{16})$/m.exec(result.text)?.[1];
	if (result.exit !== 0 || id === undefined) {
		throw new Error(`draft failed: ${result.text}`);
	}
	return id;
}

function stored(env: Env, id: string): DraftRow {
	const row = env.store.getDraft(id, TEST_NOW);
	if (row === undefined) throw new Error("no such draft row");
	return row;
}

/** Replaces the row of `id` with `changes`; the id is recomputed when `fixId`, else kept. */
function forge(
	env: Env,
	id: string,
	changes: Partial<DraftRow>,
	fixId: boolean,
): string {
	const row = { ...stored(env, id), ...changes };
	const next = fixId
		? draftId(row.box, row.bytes, row.callDir, row.workspaceDir)
		: id;
	env.store.deleteDraft(id);
	env.store.putDraft({ ...row, draftId: next });
	return next;
}

/** The fixed bytes of a problem with `summary` replaced. */
function bytesWith(summary: string): string {
	return fixedBytes({
		formatVersion: 1,
		kind: "problem",
		...PROBLEM,
		summary,
	} as NoteContent);
}

const SAVED = (n: number): string =>
	`saved: L${n} (pending: not connected). Nothing was published; this client version has no connection.`;

const noSuch = (id: string): string =>
	`no such draft: ${id} (drafts are kept 24 hours; draft again)`;

const damaged = (id: string): string =>
	`the draft ${id} is damaged; draft again`;

function denyText(dir: string, n = 1): string {
	const quoted = shellQuote(dir);
	return [
		`not sent: the policy denies sending from ${showPath(dir)} (deny).`,
		`saved on this machine as L${n} (pending: policy), in its fixed form. This client version cannot publish; the note waits on this machine.`,
		quoted === undefined
			? "the directory name has characters that cannot be shown safely, so no command is offered; the human can add the rule by editing the policy file"
			: `so that later sends from here are accepted, the human can run, at an interactive terminal (an agent must not run this): aimailbox policy allow ${quoted}`,
	].join("\n");
}

/** The deny text when the allow command would not allow: a rule elsewhere still denies. */
function ruleDeniesText(dir: string, n = 1): string {
	return [
		`not sent: the policy denies sending from ${showPath(dir)} (deny).`,
		`saved on this machine as L${n} (pending: policy), in its fixed form. This client version cannot publish; the note waits on this machine.`,
		`a rule in the policy file denies sending from here; the human can change it by editing ${showPath(path.join(config, "policy.json"))}`,
	].join("\n");
}

/** The deny text when the policy file has a problem: the problem line names the cause, no command. */
function problemDenyText(dir: string, problem: string, n = 1): string {
	return [
		`not sent: the policy denies sending from ${showPath(dir)} (deny).`,
		`saved on this machine as L${n} (pending: policy), in its fixed form. This client version cannot publish; the note waits on this machine.`,
		`the policy file could not be read, so the default (deny) applied: ${problem}`,
	].join("\n");
}

const confirmText = (dir: string, n = 1): string =>
	[
		`not sent: the policy asks the human to confirm every item from ${showPath(dir)}, and this client version cannot ask yet.`,
		`saved on this machine as L${n} (pending: needs the human). This client version cannot publish or ask; the note waits on this machine.`,
	].join("\n");

const vanishedText = (origin: string, n = 1): string =>
	[
		`not sent: the directory this draft was written in (${showPath(origin)}) no longer exists, so no policy can be established for it; the human must confirm.`,
		`saved on this machine as L${n} (pending: needs the human). This client version cannot publish or ask; the note waits on this machine.`,
	].join("\n");

const vetoText = (n = 1): string =>
	[
		"not sent: this repository has a veto file (.aimailbox-veto), which switches off sending.",
		`saved on this machine as L${n} (local only: veto); it is shown only for lookups made from this repository.`,
		"",
	].join("\n");

function noteCount(env: Env): number {
	const { pending, localOnly } = env.store.counts();
	return pending + localOnly;
}

function noteRow(env: Env, n: number) {
	return env.store.getNote(n);
}

function expectNote(env: Env, n: number, status: string, reason: string): void {
	const note = noteRow(env, n);
	expect<unknown>(note?.status).toBe(status);
	expect<unknown>(note?.reason).toBe(reason);
	expect<unknown>(note?.provenance).toBe("pre-read");
}

function nothingStored(env: Env): void {
	expect<unknown>(env.store.counts()).toEqual({
		pending: 0,
		localOnly: 0,
		drafts: 0,
	});
}

const GIT_REMOTE =
	"remote.origin.url https://example.com/acme/rtk.git\nremote.mirror.url git@example.com:acme/rtk-mirror.git";
const GIT_REMOTES_CANONICAL = [
	"example.com/acme/rtk",
	"example.com/acme/rtk-mirror",
];

describe("arguments", () => {
	test("an id that is not 16 lowercase hexadecimal characters exits 2 and is not echoed", async () => {
		const env = await setup();
		const good = "0123456789abcdef";
		const bad = [
			"",
			"abc",
			good.toUpperCase(),
			good.slice(0, 15),
			`${good}0`,
			`${good.slice(0, 15)}g`,
			"../../etc/passwd",
			`${good.slice(0, 15)}\n`,
			"\u001b[31mnot an id",
		];
		for (const id of bad) {
			const result = await runSend(env.seam, env.store, id);
			expect<unknown>(result.exit).toBe(2);
			expect<unknown>(result.text).toBe(
				"a draft id is 16 lowercase hexadecimal characters",
			);
			if (id !== "") expect<unknown>(result.text.includes(id)).toBe(false);
		}
		nothingStored(env);
	});
});

describe("unknown, expired and damaged drafts", () => {
	test("an unknown id: no such draft, exit 1, nothing stored", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		expect<unknown>(
			await runSend(env.seam, env.store, "0123456789abcdef"),
		).toEqual({ text: noSuch("0123456789abcdef"), exit: 1 });
		nothingStored(env);
	});

	test("a draft older than the keep time is no such draft and its row is gone; at exactly the keep time it is sent", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const old = await draftOn(env);
		env.seam.setNow(TEST_NOW + LIMITS.draftKeepMs + 1);
		expect<unknown>(await runSend(env.seam, env.store, old)).toEqual({
			text: noSuch(old),
			exit: 1,
		});
		nothingStored(env);

		env.seam.setNow(TEST_NOW);
		const fresh = await draftOn(env);
		env.seam.setNow(TEST_NOW + LIMITS.draftKeepMs);
		expect<unknown>(await runSend(env.seam, env.store, fresh)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
	});

	test("a draft whose remotes column is damaged is no such draft", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const db = new Database(dbPath);
		try {
			db.prepare("UPDATE drafts SET remotes_json = ? WHERE draft_id = ?").run(
				"not json",
				id,
			);
		} finally {
			db.close();
		}
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: noSuch(id),
			exit: 1,
		});
		expect<unknown>(noteCount(env)).toBe(0);
	});

	test("bytes changed in the database (the id no longer matches): damaged, exit 1, the row is deleted, no note", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		forge(
			env,
			id,
			{ bytes: bytesWith("a different but valid summary") },
			false,
		);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: damaged(id),
			exit: 1,
		});
		nothingStored(env);
	});

	test("a changed call directory or workspace directory also breaks the id", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		for (const change of [{ callDir: other }, { workspaceDir: other }]) {
			const id = await draftOn(env);
			forge(env, id, change, false);
			expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
				text: damaged(id),
				exit: 1,
			});
			nothingStored(env);
		}
	});

	test("a changed box breaks the id", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		forge(env, id, { box: "npm/right-pad" }, false);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: damaged(id),
			exit: 1,
		});
		nothingStored(env);
	});

	test("stored bytes that are not a valid note, with the id fixed, are damaged", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		for (const bytes of [
			"not json\n",
			"[]\n",
			`${JSON.stringify({ formatVersion: 1, kind: "problem", summary: "x" })}\n`,
		]) {
			const id = await draftOn(env);
			const next = forge(env, id, { bytes }, true);
			expect<unknown>(await runSend(env.seam, env.store, next)).toEqual({
				text: damaged(next),
				exit: 1,
			});
			nothingStored(env);
		}
	});

	test("a valid note that is not in the fixed form, with the id fixed, is damaged", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const compact = JSON.stringify({
			formatVersion: 1,
			kind: "problem",
			...PROBLEM,
		});
		const next = forge(env, id, { bytes: `${compact}\n` }, true);
		expect<unknown>(await runSend(env.seam, env.store, next)).toEqual({
			text: damaged(next),
			exit: 1,
		});
		nothingStored(env);
	});

	test("a stored box that is not canonical, or a kind that disagrees with the bytes, with the id fixed, is damaged", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const first = await draftOn(env);
		const badBox = forge(env, first, { box: "NPM/Left-Pad" }, true);
		expect<unknown>(await runSend(env.seam, env.store, badBox)).toEqual({
			text: damaged(badBox),
			exit: 1,
		});
		const second = await draftOn(env);
		const badKind = forge(env, second, { kind: "question" }, true);
		expect<unknown>(await runSend(env.seam, env.store, badKind)).toEqual({
			text: damaged(badKind),
			exit: 1,
		});
		nothingStored(env);
	});
});

describe("drafts that the fixing changed still round-trip through send", () => {
	test("a draft written with CRLF line ends is sent, not marked damaged", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env, env.seam, {
			...PROBLEM,
			whatHappened: "first line\r\nsecond line\r\n",
		});
		expect<unknown>(stored(env, id).bytes.includes("\\r")).toBe(false);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
	});

	test("a draft fixed by --redact is sent, not marked damaged", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		env.seam.setStdin(
			JSON.stringify({
				...PROBLEM,
				whatHappened: `it wrote ${home}/.cache/rtk and read ${work}/src/a.ts`,
			}),
		);
		const result = await runDraft(env.seam, env.store, {
			box: BOX,
			kind: "problem",
			redact: true,
		});
		const id = /^draft ok: ([0-9a-f]{16})$/m.exec(result.text)?.[1];
		if (result.exit !== 0 || id === undefined) {
			throw new Error(`draft failed: ${result.text}`);
		}
		expect<unknown>(stored(env, id).bytes.includes("<workspace>")).toBe(true);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
	});
});

describe("re-scan at send", () => {
	const refusal = (rules: string): string =>
		`refused: the stored draft now matches a secret rule (rule: ${rules}). The draft was deleted; nothing was stored or sent.`;

	test("a stored draft that now holds a secret is refused, exit 1, the row is deleted, no note", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const next = forge(
			env,
			id,
			{ bytes: bytesWith(`leaked ${fakeSecret("github-token")}`) },
			true,
		);
		expect<unknown>(await runSend(env.seam, env.store, next)).toEqual({
			text: refusal("github-token"),
			exit: 1,
		});
		nothingStored(env);
	});

	test("the text names every rule once, sorted, and the secret itself is never printed", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const github = fakeSecret("github-token");
		const aws = fakeSecret("aws-access-key-id");
		const id = await draftOn(env);
		const bytes = fixedBytes({
			formatVersion: 1,
			kind: "problem",
			...PROBLEM,
			whatHappened: `saw ${github} and ${aws}`,
		} as NoteContent);
		const next = forge(env, id, { bytes }, true);
		const result = await runSend(env.seam, env.store, next);
		expect<unknown>(result).toEqual({
			text: refusal("aws-access-key-id, github-token"),
			exit: 1,
		});
		expect<unknown>(result.text.includes(github)).toBe(false);
		expect<unknown>(result.text.includes(aws)).toBe(false);
	});

	test("the re-scan comes before the policy: a denied or vetoed send is still refused for the secret", async () => {
		const env = await setup();
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		for (const file of [policy("deny"), policy("allow")]) {
			writePolicy(file);
			const id = await draftOn(env);
			const next = forge(
				env,
				id,
				{ bytes: bytesWith(`leaked ${fakeSecret("npm-token")}`) },
				true,
			);
			expect<unknown>(await runSend(env.seam, env.store, next)).toEqual({
				text: refusal("npm-token"),
				exit: 1,
			});
		}
		nothingStored(env);
	});

	test("a stored draft whose version now holds a secret is refused (12.1: the version is scanned too)", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		for (const kind of [
			"aws-access-key-id",
			"github-token",
			"slack-token",
			"npm-token",
			"api-key-prefix",
		]) {
			const secret = fakeSecret(kind);
			const id = await draftOn(env);
			const bytes = fixedBytes({
				formatVersion: 1,
				kind: "problem",
				...PROBLEM,
				version: secret,
			} as NoteContent);
			const next = forge(env, id, { bytes }, true);
			const result = await runSend(env.seam, env.store, next);
			expect<unknown>(result).toEqual({ text: refusal(kind), exit: 1 });
			expect<unknown>(result.text.includes(secret)).toBe(false);
			nothingStored(env);
		}
	});

	test("ordinary versions are drafted and sent", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const commit = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) =>
			b.toString(16).padStart(2, "0"),
		).join("");
		let n = 0;
		for (const version of [
			"1.2.3+build.5",
			"1.0.0-rc.1",
			commit,
			"2:1.2.3-4ubuntu1",
		]) {
			n += 1;
			const id = await draftOn(env, env.seam, { ...PROBLEM, version });
			expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
				text: SAVED(n),
				exit: 0,
			});
			expect<unknown>(noteRow(env, n)?.bytes.includes(version)).toBe(true);
		}
	});

	test("the re-scan uses the send call's context: a value from the send environment is found", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const value = randomAlnum(40);
		const id = await draftOn(env);
		const next = forge(
			env,
			id,
			{ bytes: bytesWith(`found ${value} in the log`) },
			true,
		);
		const sender = env.at(work, { env: { SERVICE_API_TOKEN: value } });
		const result = await runSend(sender, env.store, next);
		expect<unknown>(result).toEqual({ text: refusal("env-value"), exit: 1 });
		expect<unknown>(result.text.includes(value)).toBe(false);
		nothingStored(env);
	});
});

describe("policy at send time", () => {
	test("allow by the default: saved pending/not-connected with the draft's origin, exit 0, the draft is gone", async () => {
		const env = await setup({
			git: scriptedGit({
				"rev-parse": `${work}\n`,
				config: GIT_REMOTE,
			}),
		});
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const row = stored(env, id);
		expect<unknown>(row.remotes).toEqual(GIT_REMOTES_CANONICAL);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
		expect<unknown>(noteRow(env, 1)).toEqual({
			localId: 1,
			box: BOX,
			kind: "problem",
			bytes: row.bytes,
			status: "pending",
			reason: "not-connected",
			provenance: "pre-read",
			workspaceDir: work,
			callDir: work,
			remotes: GIT_REMOTES_CANONICAL,
			createdAt: TEST_NOW,
			formatVersion: 1,
		});
		expect<unknown>(env.store.getDraft(id, TEST_NOW)).toBeUndefined();
		expect<unknown>(env.store.counts().drafts).toBe(0);
	});

	test("allow by a directory rule over a default of deny, and by a remote rule", async () => {
		const env = await setup({
			git: scriptedGit({ "rev-parse": `${work}\n`, config: GIT_REMOTE }),
		});
		writePolicy(policy("deny", [{ directory: work, mode: "allow" }]));
		const first = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, first)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
		writePolicy(
			policy("deny", [{ remote: "example.com/acme/rtk", mode: "allow" }]),
		);
		const second = await draftOn(env, env.seam, {
			...PROBLEM,
			summary: "a second note",
		});
		expect<unknown>(await runSend(env.seam, env.store, second)).toEqual({
			text: SAVED(2),
			exit: 0,
		});
	});

	test("the note keeps the draft's origin, not the send call's", async () => {
		const env = await setup({
			git: scriptedGit({ "rev-parse": `${work}\n`, config: GIT_REMOTE }),
		});
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const sender = env.at(other, { git: failingGit });
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
		const note = noteRow(env, 1);
		expect<unknown>(note?.workspaceDir).toBe(work);
		expect<unknown>(note?.callDir).toBe(work);
		expect<unknown>(note?.remotes).toEqual(GIT_REMOTES_CANONICAL);
	});

	test("no policy file: the default (deny) applies: deny text, pending/policy, exit 1", async () => {
		const env = await setup();
		const id = await draftOn(env);
		const row = stored(env, id);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: denyText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");
		expect<unknown>(noteRow(env, 1)?.bytes).toBe(row.bytes);
		expect<unknown>(env.store.counts().drafts).toBe(0);
	});

	test("the policy is read at send time: drafted under allow, changed to deny before send", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		writePolicy(policy("deny"));
		const result = await runSend(env.seam, env.store, id);
		expect<unknown>(result).toEqual({ text: denyText(work), exit: 1 });
		expect<unknown>(
			result.text.endsWith(`aimailbox policy allow ${shellQuote(work)}`),
		).toBe(true);
		expectNote(env, 1, "pending", "policy");
	});

	test("the policy is read at send time the other way: drafted under deny, allowed before send", async () => {
		const env = await setup();
		writePolicy(policy("deny"));
		const id = await draftOn(env);
		writePolicy(policy("allow"));
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
	});

	test("confirm-each: the needs-the-human text, pending/needs-human, exit 1", async () => {
		const env = await setup();
		writePolicy(policy("confirm-each"));
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: confirmText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "needs-human");
	});

	test("a policy file that does not parse: deny, plus the could-not-be-read line", async () => {
		const env = await setup();
		writePolicy("{ not json");
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: problemDenyText(work, "not-json"),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");

		writePolicy({ formatVersion: 2, defaultMode: "allow" });
		const second = await draftOn(env);
		const result = await runSend(env.seam, env.store, second);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(
			result.text.endsWith(
				"the policy file could not be read, so the default (deny) applied: unknown-format",
			),
		).toBe(true);
		expectNote(env, 2, "pending", "policy");
	});

	test("no config directory at all (no home): the plain deny", async () => {
		const env = await setup({ homeDir: "", env: { AIMAILBOX_CONFIG_DIR: "" } });
		const seam = env.seam;
		const id = await draftOn(env, seam);
		expect<unknown>(await runSend(seam, env.store, id)).toEqual({
			text: denyText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");
	});

	test("a remote deny rule: the allow command is not offered, the rule line is (the measured case)", async () => {
		const env = await setup({
			git: scriptedGit({ "rev-parse": `${work}\n`, config: GIT_REMOTE }),
		});
		writePolicy(
			policy("deny", [{ remote: "example.com/acme/rtk", mode: "deny" }]),
		);
		const id = await draftOn(env);
		const result = await runSend(env.seam, env.store, id);
		expect<unknown>(result).toEqual({ text: ruleDeniesText(work), exit: 1 });
		expect<unknown>(result.text.includes("policy allow")).toBe(false);
		// the command it no longer offers would not have helped: after it, sending is still denied
		const human = env.at(work);
		human.setInteractive(true);
		expect<unknown>((await allowDirectory(human, work)).exit).toBe(0);
		const again = await draftOn(env, env.seam, {
			...PROBLEM,
			summary: "again",
		});
		expect<unknown>(await runSend(env.seam, env.store, again)).toEqual({
			text: ruleDeniesText(work, 2),
			exit: 1,
		});
	});

	test("a stricter ancestor deny rule: the rule line, never the command", async () => {
		const env = await setup();
		writePolicy(
			policy("allow", [{ directory: path.dirname(work), mode: "deny" }]),
		);
		const id = await draftOn(env);
		const result = await runSend(env.seam, env.store, id);
		expect<unknown>(result).toEqual({ text: ruleDeniesText(work), exit: 1 });
		expect<unknown>(result.text.includes("policy allow")).toBe(false);
	});

	test("an origin the new rule would not cover keeps the deny: the rule line", async () => {
		const env = await setup();
		writePolicy(policy("deny"));
		const id = await draftOn(env);
		// the send place and the origin tie on deny; the send place supplies the directory
		const result = await runSend(env.at(other), env.store, id);
		expect<unknown>(result).toEqual({ text: ruleDeniesText(other), exit: 1 });
	});

	test("where the command would allow, it is offered exactly, and running it lets the next send through", async () => {
		const env = await setup();
		const id = await draftOn(env);
		const result = await runSend(env.seam, env.store, id);
		expect<unknown>(result).toEqual({ text: denyText(work), exit: 1 });
		const command = `aimailbox policy allow ${shellQuote(work)}`;
		expect<unknown>(result.text.endsWith(command)).toBe(true);
		const human = env.at(work);
		human.setInteractive(true);
		expect<unknown>((await allowDirectory(human, work)).exit).toBe(0);
		const next = await draftOn(env, env.seam, { ...PROBLEM, summary: "next" });
		expect<unknown>(await runSend(env.seam, env.store, next)).toEqual({
			text: SAVED(2),
			exit: 0,
		});
	});

	test("a directory name with an apostrophe is quoted by shellQuote in the allow command", async () => {
		const odd = path.join(root, "it's here");
		fs.mkdirSync(odd, { recursive: true });
		const env = await setup();
		const seam = env.at(odd);
		const id = await draftOn(env, seam);
		const result = await runSend(seam, env.store, id);
		expect<unknown>(result).toEqual({ text: denyText(odd), exit: 1 });
		expect<unknown>(result.text.includes("'\\''")).toBe(true);
	});

	test("a directory name that cannot be shown safely: shown escaped and no command is offered", async () => {
		const odd = path.join(root, "line\nfeed");
		fs.mkdirSync(odd, { recursive: true });
		const env = await setup();
		const seam = env.at(odd);
		const id = await draftOn(env, seam);
		const result = await runSend(seam, env.store, id);
		expect<unknown>(result).toEqual({ text: denyText(odd), exit: 1 });
		expect<unknown>(result.text.includes("\n\n")).toBe(false);
		expect<unknown>(result.text.split("\n").length).toBe(3);
		expect<unknown>(
			result.text.endsWith(
				"the directory name has characters that cannot be shown safely, so no command is offered; the human can add the rule by editing the policy file",
			),
		).toBe(true);
		expect<unknown>(result.text.includes("aimailbox policy allow")).toBe(false);
	});
});

describe("veto", () => {
	test("a veto file: the veto text, local-only/veto, exit 1; the veto wins over allow", async () => {
		const env = await setup();
		writePolicy(policy("allow", [{ directory: work, mode: "allow" }]));
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
		expectNote(env, 1, "local-only", "veto");
		expect<unknown>(env.store.counts().drafts).toBe(0);
	});

	test("git failing: a veto at the top of the working tree is seen from a subdirectory", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		fs.mkdirSync(path.join(work, ".git"));
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const sub = path.join(work, "sub", "deep");
		fs.mkdirSync(sub, { recursive: true });
		const seam = env.at(sub);
		const id = await draftOn(env, seam);
		expect<unknown>(await runSend(seam, env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
		expectNote(env, 1, "local-only", "veto");
		expect<unknown>(noteRow(env, 1)?.workspaceDir).toBe(work);
	});

	test("a dangling symbolic link named .aimailbox-veto is a veto, ruling R25 (overturns R8b)", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		fs.symlinkSync(
			path.join(root, "nothing-here"),
			path.join(work, ".aimailbox-veto"),
		);
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
		expectNote(env, 1, "local-only", "veto");
	});

	test("a veto file and a call directory that cannot be resolved: local-only/veto, not pending/policy (R26)", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const id = await draftOn(env);
		const real = env.seam;
		const sender: Seam = {
			...real,
			fs: {
				...real.fs,
				async realPath(p) {
					if (p === work) throw new Error("permission denied");
					return real.fs.realPath(p);
				},
			},
		};
		const result = await runSend(sender, env.store, id);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(result.text.split("\n").slice(0, 2)).toEqual(
			vetoText().split("\n").slice(0, 2),
		);
		expectNote(env, 1, "local-only", "veto");
	});

	test("a veto that is a directory counts too", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		fs.mkdirSync(path.join(work, ".aimailbox-veto"));
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
	});

	test("drafted in a repository with a veto, sent from a directory outside it: still the veto", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const id = await draftOn(env);
		const sender = env.at(other);
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
		expectNote(env, 1, "local-only", "veto");
		expect<unknown>(noteRow(env, 1)?.workspaceDir).toBe(work);
	});

	test("drafted where there was no veto, then sent from a repository with one: the veto", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		fs.writeFileSync(path.join(other, ".aimailbox-veto"), "");
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
		expectNote(env, 1, "local-only", "veto");
	});

	test("a veto added to the origin after the draft is a veto at send time", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
	});

	test("a veto with an unreadable policy file adds the policy line after the veto lines", async () => {
		const env = await setup();
		writePolicy("{ not json");
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: `${vetoText().trimEnd()}\nthe policy file could not be read, so the default (deny) applied: not-json\n`,
			exit: 1,
		});
	});
});

describe("the stricter of the send call and the draft's origin", () => {
	test("drafted under a deny rule, sent from a directory with an allow rule: deny, for the origin's directory", async () => {
		const env = await setup();
		writePolicy(
			policy("deny", [
				{ directory: work, mode: "deny" },
				{ directory: other, mode: "allow" },
			]),
		);
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: denyText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");
	});

	test("drafted where allowed, sent from a directory that is denied: deny, for the send directory", async () => {
		const env = await setup();
		writePolicy(policy("allow", [{ directory: other, mode: "deny" }]));
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: denyText(other),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");
	});

	test("the more restrictive mode wins in both directions across allow, confirm-each and deny", async () => {
		const env = await setup();
		const cases: [Mode, Mode, string][] = [
			["allow", "confirm-each", "needs-human"],
			["confirm-each", "allow", "needs-human"],
			["confirm-each", "deny", "policy"],
			["deny", "confirm-each", "policy"],
			["allow", "allow", "not-connected"],
		];
		let n = 0;
		for (const [originMode, sendMode, reason] of cases) {
			writePolicy(
				policy("allow", [
					{ directory: work, mode: originMode },
					{ directory: other, mode: sendMode },
				]),
			);
			const id = await draftOn(env, env.seam, {
				...PROBLEM,
				summary: `case ${originMode} ${sendMode}`,
			});
			const result = await runSend(env.at(other), env.store, id);
			n += 1;
			expectNote(env, n, "pending", reason);
			expect<unknown>(result.exit).toBe(reason === "not-connected" ? 0 : 1);
		}
	});

	test("a remote rule on the origin's recorded remotes applies when the send call has no remote", async () => {
		const env = await setup({
			git: scriptedGit({ "rev-parse": `${work}\n`, config: GIT_REMOTE }),
		});
		writePolicy(
			policy("allow", [{ remote: "example.com/acme/rtk", mode: "deny" }]),
		);
		const id = await draftOn(env);
		const sender = env.at(other, { git: failingGit });
		// an allow rule for the origin's directory would not beat the remote rule: no command
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: ruleDeniesText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");
	});

	test("a remote rule on the send call applies to a draft from a place with no remote", async () => {
		const env = await setup();
		writePolicy(
			policy("allow", [
				{ remote: "example.com/acme/rtk", mode: "confirm-each" },
			]),
		);
		const id = await draftOn(env);
		const sender = env.at(other, {
			git: scriptedGit({ "rev-parse": `${other}\n`, config: GIT_REMOTE }),
		});
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: confirmText(other),
			exit: 1,
		});
	});

	test("drafted in a subdirectory under a deny rule for that subdirectory, sent from elsewhere: the origin's own call directory is judged (test audit MG-1)", async () => {
		const env = await setup();
		fs.mkdirSync(path.join(work, ".git"));
		const sub = path.join(work, "sub", "deep");
		fs.mkdirSync(sub, { recursive: true });
		// the workspace root is allowed; only the directory the draft was made in is denied
		writePolicy(
			policy("allow", [
				{ directory: work, mode: "allow" },
				{ directory: sub, mode: "deny" },
				{ directory: other, mode: "allow" },
			]),
		);
		const id = await draftOn(env, env.at(sub));
		expect<unknown>(stored(env, id).callDir).toBe(sub);
		expect<unknown>(stored(env, id).workspaceDir).toBe(work);
		const result = await runSend(env.at(other), env.store, id);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(
			result.text.startsWith(
				`not sent: the policy denies sending from ${showPath(sub)} (deny).`,
			),
		).toBe(true);
		expectNote(env, 1, "pending", "policy");
	});

	test("drafted in a subdirectory of a repository with a veto at its top, sent from elsewhere: the origin's workspace directory is checked for the veto (test audit MG-1)", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		fs.mkdirSync(path.join(work, ".git"));
		const sub = path.join(work, "sub", "deep");
		fs.mkdirSync(sub, { recursive: true });
		// the veto is added at the origin's root after the draft; the sender has none
		const id = await draftOn(env, env.at(sub));
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
		expectNote(env, 1, "local-only", "veto");
	});
});

describe("a vanished origin (9.6 rule 4)", () => {
	test("the origin directory is gone and the send directory allows: the vanished text, pending/needs-human", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		fs.rmSync(work, { recursive: true });
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: vanishedText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "needs-human");
		expect<unknown>(noteRow(env, 1)?.workspaceDir).toBe(work);
	});

	test("the clamp never loosens: a deny for the send directory stays the deny text", async () => {
		const env = await setup();
		writePolicy(policy("allow", [{ directory: other, mode: "deny" }]));
		const id = await draftOn(env);
		fs.rmSync(work, { recursive: true });
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: denyText(other),
			exit: 1,
		});
		expectNote(env, 1, "pending", "policy");
	});

	test("a deny rule for the vanished origin stays the deny text", async () => {
		const env = await setup();
		writePolicy(policy("allow", [{ directory: work, mode: "deny" }]));
		const id = await draftOn(env);
		fs.rmSync(work, { recursive: true });
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: denyText(work),
			exit: 1,
		});
	});

	test("a veto at the send directory stays the veto", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		fs.rmSync(work, { recursive: true });
		fs.writeFileSync(path.join(other, ".aimailbox-veto"), "");
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: vetoText(),
			exit: 1,
		});
	});

	test("when the send directory already asks the human, the policy's own text is used", async () => {
		const env = await setup();
		writePolicy(policy("allow", [{ directory: other, mode: "confirm-each" }]));
		const id = await draftOn(env);
		fs.rmSync(work, { recursive: true });
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: confirmText(other),
			exit: 1,
		});
	});

	test("an origin that is still there is not clamped", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.at(other), env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
	});

	test("a file system that cannot answer whether the origin exists counts as vanished", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const real = env.at(other);
		const sender: Seam = {
			...real,
			fs: {
				...real.fs,
				exists: async (file) => {
					if (file === work) throw new Error("EACCES");
					return real.fs.exists(file);
				},
			},
		};
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: vanishedText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "needs-human");
	});
});

describe("one note per draft", () => {
	test("two sends of one id, the second awaited after the first: one note, the second is no such draft", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: noSuch(id),
			exit: 1,
		});
		expect<unknown>(env.store.counts()).toEqual({
			pending: 1,
			localOnly: 0,
			drafts: 0,
		});
		expect<unknown>(env.store.notesForBox(BOX).length).toBe(1);
	});

	test("two sends started together: exactly one saves", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const results = await Promise.all([
			runSend(env.seam, env.store, id),
			runSend(env.seam, env.store, id),
		]);
		const texts = results.map((result) => result.text).sort();
		expect<unknown>(texts).toEqual([noSuch(id), SAVED(1)].sort());
		expect<unknown>(env.store.notesForBox(BOX).length).toBe(1);
	});

	test("a held-back send also uses the draft up: a second send finds nothing", async () => {
		const env = await setup();
		const id = await draftOn(env);
		expect<unknown>((await runSend(env.seam, env.store, id)).exit).toBe(1);
		expect<unknown>(await runSend(env.seam, env.store, id)).toEqual({
			text: noSuch(id),
			exit: 1,
		});
		expect<unknown>(env.store.notesForBox(BOX).length).toBe(1);
	});

	test("notes are numbered one after the other", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const first = await draftOn(env);
		const second = await draftOn(env, env.seam, {
			...PROBLEM,
			summary: "another problem",
		});
		expect<unknown>((await runSend(env.seam, env.store, first)).text).toBe(
			SAVED(1),
		);
		expect<unknown>((await runSend(env.seam, env.store, second)).text).toBe(
			SAVED(2),
		);
	});
});

describe("the client's own failure", () => {
	test("a store call that throws is exit 3 with a fixed line that holds nothing from the error", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const secret = `${home}/leak-${randomAlnum(12)}`;
		for (const method of ["getDraft", "takeDraft", "deleteDraft"] as const) {
			const broken: Store = {
				...env.store,
				[method]: () => {
					throw new Error(secret);
				},
			};
			if (method === "deleteDraft") {
				forge(env, id, { bytes: bytesWith("changed") }, false);
			}
			const result = await runSend(env.seam, broken, id);
			expect<unknown>(result).toEqual({
				text: "the client failed while sending the draft; nothing was sent.",
				exit: 3,
			});
			expect<unknown>(result.text.includes(secret)).toBe(false);
		}
	});

	test("a seam call that throws is exit 3 with the same line", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const real = env.seam;
		const sender: Seam = {
			...real,
			os: {
				...real.os,
				homeDir: () => {
					throw new Error("boom");
				},
			},
		};
		const result = await runSend(sender, env.store, id);
		expect<unknown>(result).toEqual({
			text: "the client failed while sending the draft; nothing was sent.",
			exit: 3,
		});
		expect<unknown>(env.store.getDraft(id, TEST_NOW)).toBeDefined();
	});
});

describe("an origin with a remote that cannot be compared (capstone AB-1)", () => {
	const REPO_REMOTE = "https://example.com/acme/rtk.git";
	const REPO_CANONICAL = "example.com/acme/rtk";
	const PLACEHOLDER = "unparsable-remote";

	/** Runs the real git in `dir`; fails the test on a git error. */
	function gitIn(dir: string, ...args: string[]): void {
		const run = Bun.spawnSync(["git", ...args], {
			cwd: dir,
			env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" },
		});
		if (run.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
	}

	/** A seam over the real git (the test seam's own), called from `cwd`. */
	function realSeam(cwd: string): TestSeam {
		return testSeam(root, {
			cwd,
			homeDir: home,
			env: { AIMAILBOX_CONFIG_DIR: config },
		});
	}

	/** `work` becomes a repository with a parsable remote and, when given, a second one that is not. */
	function makeRepo(unparsable: string | undefined): void {
		gitIn(work, "init", "-q");
		gitIn(work, "remote", "add", "origin", REPO_REMOTE);
		if (unparsable !== undefined) {
			gitIn(work, "remote", "add", "upstream", unparsable);
		}
	}

	async function openEnv(): Promise<Env> {
		const seam = realSeam(work);
		const opened = await openStore(dbPath, seam);
		if (!opened.ok) throw new Error(`openStore: ${opened.error}`);
		return {
			seam,
			store: opened.value,
			at: (cwd, options) =>
				options?.git === undefined ? realSeam(cwd) : makeSeam(cwd, options),
		};
	}

	const rules = (): object =>
		policy("allow", [
			{ remote: "example.com/acme/elsewhere", mode: "deny" },
			{ directory: other, mode: "allow" },
		]);

	test("drafted where git printed a remote that cannot be compared, sent from another directory: pending/needs-human", async () => {
		const unparsable = path.join(root, "upstream-checkout");
		const env = await openEnv();
		makeRepo(unparsable);
		writePolicy(rules());
		const id = await draftOn(env);
		const sender = realSeam(other);
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: confirmText(work),
			exit: 1,
		});
		expectNote(env, 1, "pending", "needs-human");
	});

	test("drafted where every remote can be compared: still pending/not connected", async () => {
		const env = await openEnv();
		makeRepo(undefined);
		writePolicy(rules());
		const id = await draftOn(env);
		const sender = realSeam(other);
		expect<unknown>(await runSend(sender, env.store, id)).toEqual({
			text: SAVED(1),
			exit: 0,
		});
		expectNote(env, 1, "pending", "not-connected");
		expect<unknown>(noteRow(env, 1)?.remotes).toEqual([REPO_CANONICAL]);
	});

	test("the draft row and the note keep a placeholder for the remote, never its URL", async () => {
		const unparsable = path.join(root, "upstream-checkout");
		const env = await openEnv();
		makeRepo(unparsable);
		writePolicy(rules());
		const id = await draftOn(env);
		const row = stored(env, id);
		expect<unknown>(row.remotes).toEqual([REPO_CANONICAL, PLACEHOLDER]);
		await runSend(realSeam(other), env.store, id);
		expect<unknown>(noteRow(env, 1)?.remotes).toEqual([
			REPO_CANONICAL,
			PLACEHOLDER,
		]);
		const everything = JSON.stringify([row, noteRow(env, 1)]);
		expect<unknown>(everything.includes("upstream-checkout")).toBe(false);
	});

	test("two remotes that cannot be compared keep two placeholders", async () => {
		const env = await openEnv();
		makeRepo(path.join(root, "one-checkout"));
		gitIn(work, "remote", "add", "second", path.join(root, "two-checkout"));
		writePolicy(rules());
		const id = await draftOn(env);
		expect<unknown>(stored(env, id).remotes).toEqual([
			REPO_CANONICAL,
			PLACEHOLDER,
			PLACEHOLDER,
		]);
	});

	test("a veto note from such a repository still shows from a directory sharing its parsable remote, and from no other", async () => {
		const env = await openEnv();
		makeRepo(path.join(root, "upstream-checkout"));
		writePolicy(rules());
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const id = await draftOn(env);
		expect<unknown>(
			(await runSend(realSeam(other), env.store, id)).text.includes(
				"not sent: this repository has a veto file",
			),
		).toBe(true);
		expectNote(env, 1, "local-only", "veto");
		const sharing = env.at(other, {
			git: scriptedGit({
				"rev-parse": `${other}\n`,
				config: `remote.origin.url ${REPO_REMOTE}\n`,
			}),
		});
		const shown = await runLookup(sharing, env.store, {
			target: BOX,
			group: 1,
		});
		expect<unknown>(shown.text.includes("local only: veto")).toBe(true);
		const stranger = env.at(other, {
			git: scriptedGit({
				"rev-parse": `${other}\n`,
				config: "remote.origin.url https://example.com/acme/unrelated.git\n",
			}),
		});
		const hidden = await runLookup(stranger, env.store, {
			target: BOX,
			group: 1,
		});
		expect<unknown>(hidden.text.includes("local only: veto")).toBe(false);
	});

	test("a veto note stays hidden from a repository whose only remote cannot be compared, and shows from its origin", async () => {
		const env = await openEnv();
		makeRepo(path.join(root, "upstream-checkout"));
		writePolicy(rules());
		fs.writeFileSync(path.join(work, ".aimailbox-veto"), "");
		const id = await draftOn(env);
		await runSend(realSeam(other), env.store, id);
		expectNote(env, 1, "local-only", "veto");
		expect<unknown>(noteRow(env, 1)?.remotes).toEqual([
			REPO_CANONICAL,
			PLACEHOLDER,
		]);
		const stranger = env.at(other, {
			git: scriptedGit({
				"rev-parse": `${other}\n`,
				config: `remote.up.url ${path.join(root, "another-checkout")}\n`,
			}),
		});
		const hidden = await runLookup(stranger, env.store, {
			target: BOX,
			group: 1,
		});
		expect<unknown>(hidden.text.includes("local only: veto")).toBe(false);
		const origin = await runLookup(realSeam(work), env.store, {
			target: BOX,
			group: 1,
		});
		expect<unknown>(origin.text.includes("local only: veto")).toBe(true);
	});
});

describe("the problem line names its cause (capstone BA3-1)", () => {
	const OLD_LINE = (problem: string) =>
		`the policy file could not be read, so the default (deny) applied: ${problem}`;
	const NEW_LINE =
		"a directory could not be resolved, so the default (deny) applied: unresolvable";

	test("a call directory that cannot be resolved names the directory, not the policy file", async () => {
		const env = await setup();
		writePolicy(policy("allow"));
		const id = await draftOn(env);
		const real = env.at(other);
		const sender: Seam = {
			...real,
			fs: {
				...real.fs,
				async realPath(p) {
					if (p === other) throw new Error("permission denied");
					return real.fs.realPath(p);
				},
			},
		};
		const result = await runSend(sender, env.store, id);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(result.text.split("\n")).toContain(NEW_LINE);
		expect<unknown>(result.text).not.toContain("policy file could not be read");
		expectNote(env, 1, "pending", "policy");
	});

	test("a policy file problem keeps the policy-file line", async () => {
		const env = await setup();
		writePolicy("{ not json");
		const id = await draftOn(env);
		const result = await runSend(env.seam, env.store, id);
		expect<unknown>(result.text.split("\n")).toContain(OLD_LINE("not-json"));
		expect<unknown>(result.text).not.toContain("a directory could not");
	});
});
