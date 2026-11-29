// The whole flow against a temporary directory with a real `git init`: the test runs the
// script of Task 8 through `runCli` and compares the WHOLE text and exit code of every step
// with a literal written out here from the Surface templates (the paths, ids and summaries
// filled in). Nothing below calls the code under test to build an expected text. The only
// computed values are the draft ids: a draft id is the first 16 hexadecimal characters of the
// SHA-256 of the JSON array [box, bytes, call directory, workspace directory] (the rule of
// src/client/fixed.ts, Ruling R11), worked out here with node:crypto over bytes written by hand.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "./cli.ts";
import { type TestSeam, testSeam } from "./testing.ts";

const BOX = "npm/left-pad";

let root = "";
let work = "";
let sub = "";
let outside = "";
let work2 = "";
let home = "";
let config = "";
let data = "";

const idOf = (bytes: string, callDir: string, workspaceDir: string): string =>
	createHash("sha256")
		.update(JSON.stringify([BOX, bytes, callDir, workspaceDir]))
		.digest("hex")
		.slice(0, 16);

const SUMMARY_A = "left-pad drops the last character";
const SUMMARY_C = "left-pad pads on the wrong side";
const SUMMARY_V = "left-pad ignores a custom fill character";
const SUMMARY_Q = "does left-pad accept a negative width";

// the fixed bytes of each draft, written out by hand (two-space JSON, the key order of the
// note format, one line feed at the end)
const BYTES_A = `{
  "formatVersion": 1,
  "kind": "problem",
  "summary": "${SUMMARY_A}",
  "version": "1.3.0",
  "whatWasDone": "ran left-pad on a short string",
  "whatHappened": "it wrote ~/out.log and stopped"
}
`;
const BYTES_C = `{
  "formatVersion": 1,
  "kind": "problem",
  "summary": "${SUMMARY_C}",
  "version": "1.3.0",
  "whatWasDone": "ran left-pad on a short string",
  "whatHappened": "it wrote ~/out.log and stopped"
}
`;
const BYTES_V = `{
  "formatVersion": 1,
  "kind": "problem",
  "summary": "${SUMMARY_V}",
  "version": "1.3.0",
  "whatWasDone": "ran left-pad with a fill character",
  "whatHappened": "the fill character was ignored"
}
`;
const BYTES_Q = `{
  "formatVersion": 1,
  "kind": "question",
  "summary": "${SUMMARY_Q}",
  "freeText": "the documentation does not say"
}
`;

/** One run of the command line from `cwd`, with a fresh test seam over the shared directories. */
function run(
	cwd: string,
	argv: string[],
	options: { interactive?: boolean; stdin?: string } = {},
) {
	const seam: TestSeam = testSeam(root, {
		cwd,
		homeDir: home,
		env: { AIMAILBOX_CONFIG_DIR: config, AIMAILBOX_DATA_DIR: data },
		interactive: options.interactive ?? false,
		stdin: options.stdin ?? "",
	});
	return runCli(seam, argv);
}

function gitInit(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	const made = Bun.spawnSync(["git", "init", "-q", dir], {
		env: { PATH: process.env.PATH, HOME: home },
	});
	if (made.exitCode !== 0) throw new Error("git init failed");
}

beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-flow-")));
	// a path the Surface prints as it is: plain ASCII, no character a shell would quote
	if (!/^[A-Za-z0-9._/@:+~-]+$/.test(root)) throw new Error("odd temp path");
	work = `${root}/work/project`;
	sub = `${work}/sub`;
	outside = `${root}/outside`;
	work2 = `${root}/work2/project`;
	home = `${root}/home`;
	config = `${root}/config`;
	data = `${root}/data`;
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(outside, { recursive: true });
	gitInit(work);
	fs.mkdirSync(sub);
	// a lock file that records one version of the package
	fs.writeFileSync(
		`${work}/package-lock.json`,
		JSON.stringify({
			name: "fixture",
			lockfileVersion: 3,
			packages: {
				"": { name: "fixture" },
				"node_modules/left-pad": { version: "1.3.0" },
			},
		}),
	);
	// a policy file that says what the default says: deny, with no rule
	fs.mkdirSync(config, { recursive: true });
	fs.writeFileSync(
		`${config}/policy.json`,
		JSON.stringify({
			formatVersion: 1,
			defaultMode: "deny",
			unattendedPostRead: false,
			rules: [],
		}),
	);
});

afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

const INPUT = (summary: string): string =>
	JSON.stringify({
		summary,
		version: "1.3.0",
		whatWasDone: "ran left-pad on a short string",
		whatHappened: `it wrote ${home}/out.log and stopped`,
	});

describe("the whole flow, in order, each step against the state the earlier ones left", () => {
	test("1. lookup on the empty store, from the working tree: the version comes from package-lock.json", async () => {
		expect<unknown>(await run(work, ["lookup", BOX])).toEqual({
			text: `lookup npm/left-pad
installed version: 1.3.0 (from package-lock.json)
this machine has no notes for this box.
mailbox notes: none (this client is not connected; only this machine's notes are listed)
next: aimailbox draft npm/left-pad <problem|question> --file <draft.json>   (run without input to see the fields)`,
			exit: 0,
		});
	});

	test("2. draft of a note that names the home directory is held back, exit 1, nothing saved", async () => {
		expect<unknown>(
			await run(work, ["draft", BOX, "problem"], { stdin: INPUT(SUMMARY_A) }),
		).toEqual({
			text: `held back: this draft names local context (home-dir); nothing was sent or saved.
a fixed redaction replaces a home directory with "~" and a working directory with "<workspace>".
to accept it, run the same draft command again with --redact`,
			exit: 1,
		});
	});

	test("3. draft --redact is ok", async () => {
		const id = idOf(BYTES_A, work, work);
		expect<unknown>(
			await run(work, ["draft", BOX, "problem", "--redact"], {
				stdin: INPUT(SUMMARY_A),
			}),
		).toEqual({
			text: `draft ok: ${id}
box: npm/left-pad  kind: problem
This note will be public and dedicated to the public domain (CC0 1.0).
exact bytes (send stores exactly these):
${BYTES_A}this machine's notes in this box:
  (none)
mailbox matches: none (this client is not connected)
next: aimailbox send ${id}`,
			exit: 0,
		});
	});

	test("4. send under default deny: the deny text, L1 pending: policy, exit 1", async () => {
		const id = idOf(BYTES_A, work, work);
		expect<unknown>(await run(work, ["send", id])).toEqual({
			text: `not sent: the policy denies sending from ${work} (deny).
saved on this machine as L1 (pending: policy), in its fixed form. This client version cannot publish; the note waits on this machine.
so that later sends from here are accepted, the human can run, at an interactive terminal (an agent must not run this): aimailbox policy allow ${work}`,
			exit: 1,
		});
	});

	test("4b. policy show before the rule: the default applies here", async () => {
		expect<unknown>(await run(work, ["policy", "show"])).toEqual({
			text: `policy file: ${config}/policy.json
default mode: deny; unattended post-read sends: no
rules:
(no rules)
this directory ${work}: deny; veto: no
`,
			exit: 0,
		});
	});

	test("5. policy allow with the terminal flag on adds the rule", async () => {
		// the whole temporary tree is allowed, so the later steps in the other directories are too
		expect<unknown>(
			await run(work, ["policy", "allow", root], { interactive: true }),
		).toEqual({
			text: `rule added: ${root} allow
effective mode for ${root}: allow`,
			exit: 0,
		});
		expect<unknown>(await run(work, ["policy", "show"])).toEqual({
			text: `policy file: ${config}/policy.json
default mode: deny; unattended post-read sends: no
rules:
directory ${root}: allow
this directory ${work}: allow; veto: no
`,
			exit: 0,
		});
	});

	test("6. a second draft --redact lists L1, and its send is accepted: L2 pending: not connected, exit 0", async () => {
		const id = idOf(BYTES_A, work, work);
		expect<unknown>(
			await run(work, ["draft", BOX, "problem", "--redact"], {
				stdin: INPUT(SUMMARY_A),
			}),
		).toEqual({
			text: `draft ok: ${id}
box: npm/left-pad  kind: problem
This note will be public and dedicated to the public domain (CC0 1.0).
exact bytes (send stores exactly these):
${BYTES_A}this machine's notes in this box:
  L1 problem | pending: policy | ${SUMMARY_A}
mailbox matches: none (this client is not connected)
next: aimailbox send ${id}`,
			exit: 0,
		});
		expect<unknown>(await run(work, ["send", id])).toEqual({
			text: "saved: L2 (pending: not connected). Nothing was published; this client version has no connection.",
			exit: 0,
		});
	});

	test("7. a draft from a subdirectory, then the working tree is deleted: the vanished-origin text, L3 pending: needs the human, exit 1", async () => {
		const id = idOf(BYTES_C, sub, work);
		expect<unknown>(
			await run(sub, ["draft", BOX, "problem", "--redact"], {
				stdin: INPUT(SUMMARY_C),
			}),
		).toEqual({
			text: `draft ok: ${id}
box: npm/left-pad  kind: problem
This note will be public and dedicated to the public domain (CC0 1.0).
exact bytes (send stores exactly these):
${BYTES_C}this machine's notes in this box:
  L2 problem | pending: not connected | ${SUMMARY_A}
  L1 problem | pending: policy | ${SUMMARY_A}
mailbox matches: none (this client is not connected)
next: aimailbox send ${id}`,
			exit: 0,
		});
		fs.rmSync(`${root}/work`, { recursive: true });
		expect<unknown>(await run(outside, ["send", id])).toEqual({
			text: `not sent: the directory this draft was written in (${work}) no longer exists, so no policy can be established for it; the human must confirm.
saved on this machine as L3 (pending: needs the human). This client version cannot publish or ask; the note waits on this machine.`,
			exit: 1,
		});
	});

	test("8. lookup from a directory outside the working tree: the three notes, newest first, all visible", async () => {
		expect<unknown>(await run(outside, ["lookup", BOX])).toEqual({
			text: `lookup npm/left-pad
installed version: unknown
this machine's notes for this box (written here; not from the mailbox):
  L3 problem | pending: needs the human | ${SUMMARY_C} | version 1.3.0
  L2 problem | pending: not connected | ${SUMMARY_A} | version 1.3.0
  L1 problem | pending: policy | ${SUMMARY_A} | version 1.3.0
mailbox notes: none (this client is not connected; only this machine's notes are listed)
next: aimailbox draft npm/left-pad <problem|question> --file <draft.json>   (run without input to see the fields)`,
			exit: 0,
		});
	});

	test("9. read L1 and read L3 print the stored bytes", async () => {
		expect<unknown>(await run(outside, ["read", "L1"])).toEqual({
			text: `L1 npm/left-pad problem (pending: policy)
${BYTES_A}end of L1
`,
			exit: 0,
		});
		expect<unknown>(await run(outside, ["read", "L3"])).toEqual({
			text: `L3 npm/left-pad problem (pending: needs the human)
${BYTES_C}end of L3
`,
			exit: 0,
		});
	});

	test("10. a veto file in a fresh working tree: the veto text, L4 local only: veto, exit 1", async () => {
		gitInit(work2);
		fs.writeFileSync(`${work2}/.aimailbox-veto`, "");
		const id = idOf(BYTES_V, work2, work2);
		expect<unknown>(
			await run(work2, ["draft", BOX, "problem"], {
				stdin: JSON.stringify({
					summary: SUMMARY_V,
					version: "1.3.0",
					whatWasDone: "ran left-pad with a fill character",
					whatHappened: "the fill character was ignored",
				}),
			}),
		).toEqual({
			text: `draft ok: ${id}
box: npm/left-pad  kind: problem
This note will be public and dedicated to the public domain (CC0 1.0).
exact bytes (send stores exactly these):
${BYTES_V}this machine's notes in this box:
  L3 problem | pending: needs the human | ${SUMMARY_C}
  L2 problem | pending: not connected | ${SUMMARY_A}
  L1 problem | pending: policy | ${SUMMARY_A}
mailbox matches: none (this client is not connected)
next: aimailbox send ${id}`,
			exit: 0,
		});
		expect<unknown>(await run(work2, ["send", id])).toEqual({
			text: `not sent: this repository has a veto file (.aimailbox-veto), which switches off sending.
saved on this machine as L4 (local only: veto); it is shown only for lookups made from this repository.
`,
			exit: 1,
		});
	});

	test("11. a question drafted from a file leaves one draft waiting", async () => {
		fs.writeFileSync(
			`${outside}/question.json`,
			JSON.stringify({
				summary: SUMMARY_Q,
				freeText: "the documentation does not say",
			}),
		);
		const id = idOf(BYTES_Q, outside, outside);
		expect<unknown>(
			await run(outside, ["draft", BOX, "question", "--file", "question.json"]),
		).toEqual({
			text: `draft ok: ${id}
box: npm/left-pad  kind: question
This note will be public and dedicated to the public domain (CC0 1.0).
exact bytes (send stores exactly these):
${BYTES_Q}this machine's notes in this box:
  L3 problem | pending: needs the human | ${SUMMARY_C}
  L2 problem | pending: not connected | ${SUMMARY_A}
  L1 problem | pending: policy | ${SUMMARY_A}
mailbox matches: none (this client is not connected)
next: aimailbox send ${id}`,
			exit: 0,
		});
	});

	test("12. status with the counts", async () => {
		expect<unknown>(await run(outside, ["status"])).toEqual({
			text: `aimailbox status (local only; not connected)
store: ${data}/store.db (format 1)
policy: ${config}/policy.json (1 rules)
this directory: ${outside}; workspace: ${outside}
decision here: allow
notes on this machine: 3 pending, 1 local only; drafts waiting: 1
`,
			exit: 0,
		});
	});
});
