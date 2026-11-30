import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import { NO_HOME } from "./paths.ts";
import { agyRuleText, claudeRuleText } from "./rule-files.ts";
import { NotARegularFile, type Runtime, type Seam } from "./seam.ts";
import { runSetup } from "./setup.ts";
import { type DraftRow, type NewNote, openStore } from "./store.ts";
import { TEST_NOW, type TestSeam, testSeam } from "./testing.ts";
import {
	NO_TERMINAL_UNINSTALL,
	runUninstall,
	type UninstallOptions,
} from "./uninstall.ts";

let root = "";
let counter = 0;
beforeAll(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "aimb-uninstall-")),
	);
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

type Place = {
	dir: string;
	home: string;
	bin: string;
	launcher: string;
	data: string;
	store: string;
	journal: string;
	policy: string;
	claude: string;
	claudeRule: string;
	agy: string;
	agyRule: string;
	runtime: Runtime;
};

/** A fresh temporary base directory and every path uninstall looks at under its home. */
function place(): Place {
	counter += 1;
	const dir = path.join(root, `case-${counter}`);
	const home = `${dir}/home`;
	fs.mkdirSync(`${dir}/checkout/src/client`, { recursive: true });
	fs.writeFileSync(`${dir}/checkout/src/client/main.ts`, "");
	fs.mkdirSync(home, { recursive: true });
	return {
		dir,
		home,
		bin: `${home}/.local/bin`,
		launcher: `${home}/.local/bin/aimailbox`,
		data: `${home}/.local/share/aimailbox`,
		store: `${home}/.local/share/aimailbox/store.db`,
		journal: `${home}/.local/share/aimailbox/store.db-journal`,
		policy: `${home}/.config/aimailbox/policy.json`,
		claude: `${home}/.claude`,
		claudeRule: `${home}/.claude/rules/aimailbox.md`,
		agy: `${home}/.gemini`,
		agyRule: `${home}/.gemini/config/rules/aimailbox.md`,
		runtime: {
			bunPath: "/opt/bun/bin/bun",
			entryPath: `${dir}/checkout/src/client/main.ts`,
			bunVersion: "1.4.4",
		},
	};
}

type Options = {
	interactive?: boolean;
	homeDir?: string;
	env?: Record<string, string | undefined>;
};

function seamFor(p: Place, options: Options = {}): TestSeam {
	return testSeam(p.dir, {
		interactive: options.interactive ?? true,
		env: options.env ?? { PATH: `/usr/bin:${p.bin}` },
		homeDir: options.homeDir ?? p.home,
		runtime: p.runtime,
	});
}

const lines = (text: string): string[] => text.split("\n");

const FULL: UninstallOptions = { policy: false, store: false, dryRun: false };

/** Both harness directories, then setup: every file setup creates exists. */
async function installed(p: Place): Promise<void> {
	fs.mkdirSync(p.claude, { recursive: true });
	fs.mkdirSync(p.agy, { recursive: true });
	const result = await runSetup(seamFor(p), { dryRun: false });
	if (result.exit !== 0) throw new Error(`setup: ${result.text}`);
}

const exists = (file: string): boolean => {
	try {
		fs.lstatSync(file);
		return true;
	} catch {
		return false;
	}
};

/** Every regular file below `dir` (links are not followed), as sorted paths. */
function files(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current).sort()) {
			const full = path.join(current, name);
			const info = fs.lstatSync(full);
			if (info.isDirectory()) walk(full);
			else out.push(full);
		}
	};
	walk(dir);
	return out;
}

/** Every entry below `dir` without following links: kind, mode, mtime and a hash of the text. */
function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current).sort()) {
			const full = path.join(current, name);
			const info = fs.lstatSync(full);
			const head = `${full} ${(info.mode & 0o7777).toString(8)} ${info.mtimeMs}`;
			if (info.isSymbolicLink()) {
				out.push(`${head} link ${fs.readlinkSync(full)}`);
			} else if (info.isDirectory()) {
				out.push(`${head} dir`);
				walk(full);
			} else if (info.isFile()) {
				out.push(`${head} file ${Bun.hash(fs.readFileSync(full))}`);
			} else {
				out.push(`${head} other`);
			}
		}
	};
	walk(dir);
	return out;
}

/** Sets every entry below `dir` to a time in the past, so that any later write shows. */
function age(dir: string): void {
	const past = new Date("2001-02-03T04:05:06Z");
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current)) {
			const full = path.join(current, name);
			if (fs.lstatSync(full).isDirectory()) walk(full);
			fs.lutimesSync(full, past, past);
		}
	};
	walk(dir);
}

type Expect = {
	claude?: string;
	agy?: string;
	launcher: string;
	policy: string;
	store: string;
	journal: string;
};

function report(p: Place, e: Expect): string[] {
	const out: string[] = [];
	if (e.claude !== undefined) {
		out.push(`rule (claude) ${p.claudeRule}: ${e.claude}`);
	}
	if (e.agy !== undefined) out.push(`rule (agy) ${p.agyRule}: ${e.agy}`);
	out.push(`launcher ${p.launcher}: ${e.launcher}`);
	out.push(`policy ${p.policy}: ${e.policy}`);
	out.push(`store ${p.store}: ${e.store}`);
	out.push(`store journal ${p.journal}: ${e.journal}`);
	return out;
}

function writePolicy(p: Place, value: unknown): string {
	fs.mkdirSync(path.dirname(p.policy), { recursive: true });
	const text = typeof value === "string" ? value : JSON.stringify(value);
	fs.writeFileSync(p.policy, text, { mode: 0o600 });
	return text;
}

const policyOf = (rules: unknown[]): unknown => ({
	formatVersion: 1,
	defaultMode: "deny",
	unattendedPostRead: false,
	rules,
});

const validBytes = (): string =>
	`${JSON.stringify({ formatVersion: 1, kind: "question", summary: "rtk cuts output", freeText: "does it read stdin" })}\n`;

function note(overrides: Partial<NewNote> = {}): NewNote {
	return {
		box: "npm/left-pad",
		kind: "question",
		bytes: validBytes(),
		status: "pending",
		reason: "not-connected",
		provenance: "pre-read",
		workspaceDir: "/work/space",
		callDir: "/work/space/sub",
		remotes: [],
		createdAt: TEST_NOW,
		formatVersion: 1,
		...overrides,
	};
}

function draft(): DraftRow {
	return {
		draftId: "3f9a1c0b7d2e4a68",
		box: "npm/left-pad",
		kind: "question",
		bytes: validBytes(),
		workspaceDir: "/work/space",
		callDir: "/work/space/sub",
		remotes: ["github.com/acme/rtk"],
		createdAt: TEST_NOW,
	};
}

/** A real store at the store path: `notes` pending, `local` local-only and `drafts` drafts. */
async function makeStore(
	p: Place,
	counts: { pending: number; local: number; drafts: number },
): Promise<void> {
	const result = await openStore(p.store, seamFor(p));
	if (!result.ok) throw new Error(`openStore: ${result.error}`);
	for (let i = 0; i < counts.pending; i += 1) result.value.putNote(note());
	for (let i = 0; i < counts.local; i += 1) {
		result.value.putNote(note({ status: "local-only", reason: "context" }));
	}
	for (let i = 0; i < counts.drafts; i += 1) {
		result.value.putDraft({ ...draft(), draftId: `3f9a1c0b7d2e4a6${i}` });
	}
}

describe("a full uninstall", () => {
	test("the round trip leaves no file setup created", async () => {
		const p = place();
		fs.mkdirSync(`${p.claude}/rules`, { recursive: true });
		fs.writeFileSync(`${p.claude}/rules/other.md`, "the human's own rule\n");
		fs.mkdirSync(`${p.agy}/config/rules`, { recursive: true });
		fs.writeFileSync(`${p.agy}/config/rules/mine.md`, "another rule\n");
		fs.mkdirSync(p.bin, { recursive: true });
		fs.writeFileSync(`${p.bin}/other-tool`, "#!/bin/sh\n", { mode: 0o755 });
		const before = files(p.home);
		const setup = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(setup.exit).toBe(0);
		expect<unknown>(files(p.home).length).toBeGreaterThan(before.length);
		const result = await runUninstall(seamFor(p), {
			policy: true,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "removed",
				agy: "removed",
				launcher: "removed",
				policy: "removed (held 0 rules)",
				store: "absent",
				journal: "absent",
			}),
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(files(p.home)).toEqual(before);
	});

	test("the round trip with a store the test created leaves nothing of it either", async () => {
		const p = place();
		await installed(p);
		const before = files(p.home).filter(
			(file) => ![p.claudeRule, p.agyRule, p.launcher, p.policy].includes(file),
		);
		await makeStore(p, { pending: 1, local: 1, drafts: 1 });
		fs.writeFileSync(p.journal, "");
		const result = await runUninstall(seamFor(p), {
			policy: true,
			store: true,
			dryRun: false,
		});
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(files(p.home)).toEqual(
			before.filter((file) => file !== p.store && file !== p.journal),
		);
	});

	test("the policy and the store stay when the flags are absent, byte for byte", async () => {
		const p = place();
		await installed(p);
		const policy = writePolicy(
			p,
			policyOf([{ directory: "/work", mode: "allow" }]),
		);
		await makeStore(p, { pending: 1, local: 0, drafts: 0 });
		fs.writeFileSync(p.journal, "journal bytes");
		const storeBytes = fs.readFileSync(p.store);
		const result = await runUninstall(seamFor(p), FULL);
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "removed",
				agy: "removed",
				launcher: "removed",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(fs.readFileSync(p.policy, "utf8")).toBe(policy);
		expect<unknown>(Buffer.compare(fs.readFileSync(p.store), storeBytes)).toBe(
			0,
		);
		expect<unknown>(fs.readFileSync(p.journal, "utf8")).toBe("journal bytes");
		expect<unknown>(exists(p.data)).toBe(true);
	});

	test("a second uninstall prints absent for every removable item", async () => {
		const p = place();
		await installed(p);
		await makeStore(p, { pending: 1, local: 0, drafts: 0 });
		const options = { policy: true, store: true, dryRun: false };
		await runUninstall(seamFor(p), options);
		const second = await runUninstall(seamFor(p), options);
		expect<unknown>(lines(second.text)).toEqual(
			report(p, {
				claude: "absent",
				agy: "absent",
				launcher: "absent",
				policy: "absent",
				store: "absent",
				journal: "absent",
			}),
		);
		expect<unknown>(second.exit).toBe(0);
	});

	test("an unselected harness prints nothing: with only one harness directory, one rule line", async () => {
		const p = place();
		fs.mkdirSync(p.claude, { recursive: true });
		await runSetup(seamFor(p), { dryRun: false });
		const result = await runUninstall(seamFor(p), FULL);
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "removed",
				launcher: "removed",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(exists(p.agy)).toBe(false);
	});

	test("never removes a directory or touches the state directory", async () => {
		const p = place();
		await installed(p);
		await runUninstall(seamFor(p), {
			policy: true,
			store: true,
			dryRun: false,
		});
		for (const dir of [
			`${p.claude}/rules`,
			`${p.agy}/config/rules`,
			p.bin,
			p.data,
			path.dirname(p.policy),
		]) {
			expect<unknown>(fs.lstatSync(dir).isDirectory()).toBe(true);
		}
	});
});

describe("the harness choice and the launcher", () => {
	test("--harness claude removes only the Claude rule and keeps the launcher", async () => {
		const p = place();
		await installed(p);
		const result = await runUninstall(seamFor(p), {
			...FULL,
			harness: "claude",
		});
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "removed",
				launcher: "kept (an own rule file remains: agy)",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		expect<unknown>(fs.readFileSync(p.agyRule, "utf8")).toBe(agyRuleText());
		expect<unknown>(exists(p.launcher)).toBe(true);
	});

	test("--harness agy keeps the launcher while the Claude rule remains", async () => {
		const p = place();
		await installed(p);
		const result = await runUninstall(seamFor(p), { ...FULL, harness: "agy" });
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				agy: "removed",
				launcher: "kept (an own rule file remains: claude)",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(
			claudeRuleText(),
		);
		expect<unknown>(exists(p.launcher)).toBe(true);
	});

	test("--harness all removes both rules and the launcher", async () => {
		const p = place();
		await installed(p);
		const result = await runUninstall(seamFor(p), { ...FULL, harness: "all" });
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "removed",
				agy: "removed",
				launcher: "removed",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(exists(p.launcher)).toBe(false);
	});

	test("--harness claude removes the launcher when no own agy rule exists", async () => {
		const p = place();
		fs.mkdirSync(p.claude, { recursive: true });
		await runSetup(seamFor(p), { dryRun: false });
		const result = await runUninstall(seamFor(p), {
			...FULL,
			harness: "claude",
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`launcher ${p.launcher}: removed`,
		);
		expect<unknown>(exists(p.launcher)).toBe(false);
	});

	test("a foreign file at the agy rule path is not an own rule file: it does not keep the launcher", async () => {
		const p = place();
		await installed(p);
		fs.writeFileSync(p.agyRule, "someone else's rule\n");
		const result = await runUninstall(seamFor(p), {
			...FULL,
			harness: "claude",
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`launcher ${p.launcher}: removed`,
		);
		expect<unknown>(fs.readFileSync(p.agyRule, "utf8")).toBe(
			"someone else's rule\n",
		);
	});

	test("--harness none with --policy removes only the policy", async () => {
		const p = place();
		await installed(p);
		const before = files(p.home);
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				launcher: "kept (--harness none)",
				policy: "removed (held 0 rules)",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(files(p.home)).toEqual(
			before.filter((file) => file !== p.policy),
		);
	});

	for (const [label, make] of [
		[
			"a foreign file",
			(p: Place) => fs.writeFileSync(p.launcher, "#!/bin/sh\necho mine\n"),
		],
		[
			"a symlink",
			(p: Place) => {
				fs.writeFileSync(`${p.dir}/target`, "target\n");
				fs.symlinkSync(`${p.dir}/target`, p.launcher);
			},
		],
		["a directory", (p: Place) => fs.mkdirSync(p.launcher)],
	] as const) {
		test(`--harness none --policy with ${label} at the launcher path: kept, untouched, exit 0 (capstone PP-1)`, async () => {
			const p = place();
			fs.mkdirSync(p.bin, { recursive: true });
			make(p);
			writePolicy(p, policyOf([]));
			age(p.home);
			const before = snapshot(p.home).filter(
				(entry) =>
					!entry.startsWith(`${p.policy} `) &&
					!entry.startsWith(`${path.dirname(p.policy)} `),
			);
			const base = seamFor(p);
			const reads: string[] = [];
			const watched: Seam = {
				...base,
				fs: {
					...base.fs,
					async readText(file, cap) {
						reads.push(file);
						return base.fs.readText(file, cap);
					},
				},
			};
			const result = await runUninstall(watched, {
				harness: "none",
				policy: true,
				store: false,
				dryRun: false,
			});
			expect<unknown>(lines(result.text)).toEqual(
				report(p, {
					launcher: "kept (--harness none)",
					policy: "removed (held 0 rules)",
					store: "kept",
					journal: "kept",
				}),
			);
			expect<unknown>(result.exit).toBe(0);
			expect<unknown>(reads.includes(p.launcher)).toBe(false);
			expect<unknown>(
				snapshot(p.home).filter(
					(entry) => !entry.startsWith(`${path.dirname(p.policy)} `),
				),
			).toEqual(before);
		});
	}

	test("--harness none reads nothing about the rule files: a rule path that cannot be read changes neither the lines nor the exit (capstone R2-4)", async () => {
		const p = place();
		await installed(p);
		fs.writeFileSync(p.agyRule, "# a foreign rule\n");
		const base = seamFor(p);
		const touched: string[] = [];
		const ruleDirs = [p.claude, p.agy];
		const watched: Seam = {
			...base,
			fs: {
				...base.fs,
				async kind(file) {
					if (ruleDirs.some((dir) => file.startsWith(`${dir}/`))) {
						touched.push(file);
						throw new Error("permission denied");
					}
					return base.fs.kind(file);
				},
				async readText(file, cap) {
					if (ruleDirs.some((dir) => file.startsWith(`${dir}/`))) {
						touched.push(file);
					}
					return base.fs.readText(file, cap);
				},
			},
		};
		const result = await runUninstall(watched, {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				launcher: "kept (--harness none)",
				policy: "removed (held 0 rules)",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(touched).toEqual([]);
		expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(
			claudeRuleText(),
		);
	});

	test("--harness none with nothing at the launcher path says absent", async () => {
		const p = place();
		writePolicy(p, policyOf([]));
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toContain(
			`launcher ${p.launcher}: absent`,
		);
		expect<unknown>(result.exit).toBe(0);
	});

	test("a foreign launcher while an own agy rule remains under --harness claude is refused, not kept", async () => {
		const p = place();
		await installed(p);
		const text = "#!/bin/sh\necho someone else's program\n";
		fs.writeFileSync(p.launcher, text);
		const result = await runUninstall(seamFor(p), {
			...FULL,
			harness: "claude",
		});
		expect<unknown>(lines(result.text)).toContain(
			`launcher ${p.launcher}: refused (not a file setup owns)`,
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readFileSync(p.launcher, "utf8")).toBe(text);
	});

	test("both own rule files remaining are named, claude then agy", async () => {
		const p = place();
		await installed(p);
		const base = seamFor(p);
		// a removal that finds a non-file swapped in (the seam's NotARegularFile): every rule file is
		// refused and stays, so both remain (capstone OQ1: only that throw is a refusal)
		const stuck: Seam = {
			...base,
			fs: {
				...base.fs,
				remove: async () => {
					throw new NotARegularFile();
				},
			},
		};
		const result = await runUninstall(stuck, { ...FULL, harness: "all" });
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "refused (not a file setup owns)",
				agy: "refused (not a file setup owns)",
				launcher: "kept (an own rule file remains: claude, agy)",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(result.exit).toBe(1);
	});

	test("a foreign launcher and foreign rule files are refused and untouched", async () => {
		const p = place();
		fs.mkdirSync(`${p.claude}/rules`, { recursive: true });
		fs.mkdirSync(`${p.agy}/config/rules`, { recursive: true });
		fs.mkdirSync(p.bin, { recursive: true });
		fs.writeFileSync(p.claudeRule, "claude: not ours\n");
		fs.writeFileSync(p.agyRule, "agy: not ours\n");
		fs.writeFileSync(p.launcher, "#!/bin/sh\necho someone else's\n", {
			mode: 0o755,
		});
		const before = snapshot(p.home);
		const result = await runUninstall(seamFor(p), { ...FULL, harness: "all" });
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "refused (not a file setup owns)",
				agy: "refused (not a file setup owns)",
				launcher: "refused (not a file setup owns)",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(snapshot(p.home)).toEqual(before);
	});

	test("a rule file that is a link is refused, and its target stays", async () => {
		const p = place();
		await installed(p);
		const target = `${p.dir}/target.md`;
		fs.writeFileSync(target, claudeRuleText());
		fs.rmSync(p.claudeRule);
		fs.symlinkSync(target, p.claudeRule);
		const result = await runUninstall(seamFor(p), { ...FULL, harness: "all" });
		expect<unknown>(lines(result.text)[0]).toBe(
			`rule (claude) ${p.claudeRule}: refused (not a file setup owns)`,
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readFileSync(target, "utf8")).toBe(claudeRuleText());
		expect<unknown>(fs.lstatSync(p.claudeRule).isSymbolicLink()).toBe(true);
	});
});

describe("--policy", () => {
	test("a policy with 2 rules prints held 2 rules and is removed", async () => {
		const p = place();
		writePolicy(
			p,
			policyOf([
				{ directory: "/work", mode: "allow" },
				{ remote: "github.com/acme/rtk", mode: "deny" },
			]),
		);
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`policy ${p.policy}: removed (held 2 rules)`,
		);
		expect<unknown>(exists(p.policy)).toBe(false);
	});

	test("a policy with 1 rule says rule", async () => {
		const p = place();
		writePolicy(p, policyOf([{ directory: "/work", mode: "allow" }]));
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`policy ${p.policy}: removed (held 1 rule)`,
		);
	});

	test("a corrupt policy says its content could not be read and is removed", async () => {
		const p = place();
		writePolicy(p, "{ this is not json");
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`policy ${p.policy}: removed (its content could not be read)`,
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(exists(p.policy)).toBe(false);
	});

	test("a directory at the path is refused and stays", async () => {
		const p = place();
		fs.mkdirSync(`${p.policy}/inner`, { recursive: true });
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`policy ${p.policy}: refused (not a regular file)`,
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.lstatSync(`${p.policy}/inner`).isDirectory()).toBe(true);
	});

	test("a link at the path is refused and its target stays", async () => {
		const p = place();
		const target = `${p.dir}/real-policy.json`;
		fs.writeFileSync(target, JSON.stringify(policyOf([])));
		fs.mkdirSync(path.dirname(p.policy), { recursive: true });
		fs.symlinkSync(target, p.policy);
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`policy ${p.policy}: refused (not a regular file)`,
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(exists(target)).toBe(true);
		expect<unknown>(fs.lstatSync(p.policy).isSymbolicLink()).toBe(true);
	});

	test("a missing policy is absent", async () => {
		const p = place();
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[1]).toBe(`policy ${p.policy}: absent`);
		expect<unknown>(result.exit).toBe(0);
	});

	test("a dry run says would remove (holds N rules) and removes nothing", async () => {
		const p = place();
		writePolicy(
			p,
			policyOf([
				{ directory: "/work", mode: "allow" },
				{ directory: "/other", mode: "deny" },
			]),
		);
		const result = await runUninstall(seamFor(p, { interactive: false }), {
			harness: "none",
			policy: true,
			store: false,
			dryRun: true,
		});
		expect<unknown>(lines(result.text)[1]).toBe(
			`policy ${p.policy}: would remove (holds 2 rules)`,
		);
		expect<unknown>(exists(p.policy)).toBe(true);
	});
});

describe("--store", () => {
	test("a real store prints its counts and is removed with its journal", async () => {
		const p = place();
		await makeStore(p, { pending: 1, local: 1, drafts: 1 });
		fs.writeFileSync(p.journal, "");
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(result.text).slice(2)).toEqual([
			`store ${p.store}: removed (held 2 notes and 1 draft)`,
			`store journal ${p.journal}: removed`,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(exists(p.store)).toBe(false);
		expect<unknown>(exists(p.journal)).toBe(false);
		expect<unknown>(fs.lstatSync(p.data).isDirectory()).toBe(true);
	});

	test("the plural rules: 3 notes and 2 drafts, then 1 note and 0 drafts", async () => {
		const p = place();
		await makeStore(p, { pending: 2, local: 1, drafts: 2 });
		const first = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(first.text)[2]).toBe(
			`store ${p.store}: removed (held 3 notes and 2 drafts)`,
		);
		await makeStore(p, { pending: 1, local: 0, drafts: 0 });
		const second = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(second.text)[2]).toBe(
			`store ${p.store}: removed (held 1 note and 0 drafts)`,
		);
	});

	test("a garbage store.db says its content could not be read and is removed", async () => {
		const p = place();
		fs.mkdirSync(p.data, { recursive: true });
		fs.writeFileSync(p.store, "this is not a database, only text\n".repeat(20));
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(result.text)[2]).toBe(
			`store ${p.store}: removed (its content could not be read)`,
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(exists(p.store)).toBe(false);
	});

	test("no store: absent twice, and none is created", async () => {
		const p = place();
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(result.text).slice(2)).toEqual([
			`store ${p.store}: absent`,
			`store journal ${p.journal}: absent`,
		]);
		expect<unknown>(exists(p.data)).toBe(false);
	});

	test("a directory at the store path and at the journal path is refused and stays", async () => {
		const p = place();
		fs.mkdirSync(p.store, { recursive: true });
		fs.mkdirSync(p.journal, { recursive: true });
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(result.text).slice(2)).toEqual([
			`store ${p.store}: refused (not a regular file)`,
			`store journal ${p.journal}: refused (not a regular file)`,
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.lstatSync(p.store).isDirectory()).toBe(true);
		expect<unknown>(fs.lstatSync(p.journal).isDirectory()).toBe(true);
	});

	test("a link at the store path is refused, not followed, and its target stays", async () => {
		const p = place();
		// an empty target is a valid empty database: opening it through the link would write a
		// schema into it, so a target that stays empty shows the link was never opened
		const target = `${p.dir}/elsewhere.db`;
		fs.writeFileSync(target, "");
		fs.mkdirSync(p.data, { recursive: true });
		fs.symlinkSync(target, p.store);
		fs.symlinkSync(target, p.journal);
		for (const dryRun of [true, false]) {
			const result = await runUninstall(seamFor(p, { interactive: !dryRun }), {
				harness: "none",
				policy: false,
				store: true,
				dryRun,
			});
			expect<unknown>(lines(result.text).slice(2)).toEqual([
				`store ${p.store}: refused (not a regular file)`,
				`store journal ${p.journal}: refused (not a regular file)`,
			]);
			expect<unknown>(result.exit).toBe(1);
		}
		expect<unknown>(fs.statSync(target).size).toBe(0);
		expect<unknown>(fs.lstatSync(p.store).isSymbolicLink()).toBe(true);
		expect<unknown>(fs.lstatSync(p.journal).isSymbolicLink()).toBe(true);
	});

	test("a dry run says would remove (holds ...) and changes nothing", async () => {
		const p = place();
		await makeStore(p, { pending: 1, local: 1, drafts: 1 });
		fs.writeFileSync(p.journal, "");
		const storeBytes = fs.readFileSync(p.store);
		const result = await runUninstall(seamFor(p, { interactive: false }), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: true,
		});
		expect<unknown>(lines(result.text).slice(2)).toEqual([
			`store ${p.store}: would remove (holds 2 notes and 1 draft)`,
			`store journal ${p.journal}: would remove`,
		]);
		expect<unknown>(Buffer.compare(fs.readFileSync(p.store), storeBytes)).toBe(
			0,
		);
		expect<unknown>(exists(p.journal)).toBe(true);
	});

	test("a dry run on a 0-byte store changes nothing: it stays empty", async () => {
		const p = place();
		fs.mkdirSync(p.data, { recursive: true });
		fs.writeFileSync(p.store, "");
		const result = await runUninstall(seamFor(p, { interactive: false }), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: true,
		});
		expect<unknown>(lines(result.text)[2]).toBe(
			`store ${p.store}: would remove (holds 0 notes and 0 drafts)`,
		);
		expect<unknown>(fs.statSync(p.store).size).toBe(0);
	});

	test("a store with an old draft: a dry run keeps the row and counts it, and so does the real run", async () => {
		const p = place();
		await makeStore(p, { pending: 0, local: 0, drafts: 0 });
		const db = new Database(p.store);
		db.run(
			"INSERT INTO drafts (draft_id, box, kind, bytes, workspace_dir, call_dir, remotes_json, created_at) VALUES ('old', 'npm/left-pad', 'question', 'x', '/w', '/w', '[]', ?)",
			[TEST_NOW - LIMITS.draftKeepMs - 1],
		);
		db.close();
		const before = Bun.hash(fs.readFileSync(p.store));
		const dry = await runUninstall(seamFor(p, { interactive: false }), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: true,
		});
		expect<unknown>(lines(dry.text)[2]).toBe(
			`store ${p.store}: would remove (holds 0 notes and 1 draft)`,
		);
		expect<unknown>(Bun.hash(fs.readFileSync(p.store))).toBe(before);
		const real = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: false,
		});
		expect<unknown>(lines(real.text)[2]).toBe(
			`store ${p.store}: removed (held 0 notes and 1 draft)`,
		);
		expect<unknown>(exists(p.store)).toBe(false);
	});

	test("a dry run on an unreadable store says would remove (its content could not be read)", async () => {
		const p = place();
		fs.mkdirSync(p.data, { recursive: true });
		fs.writeFileSync(p.store, "not a database ".repeat(40));
		const result = await runUninstall(seamFor(p), {
			harness: "none",
			policy: false,
			store: true,
			dryRun: true,
		});
		expect<unknown>(lines(result.text)[2]).toBe(
			`store ${p.store}: would remove (its content could not be read)`,
		);
		expect<unknown>(exists(p.store)).toBe(true);
	});
});

describe("a dry run and the terminal", () => {
	test("a dry run with everything named changes nothing, needs no terminal and says would remove", async () => {
		const p = place();
		await installed(p);
		writePolicy(p, policyOf([{ directory: "/work", mode: "allow" }]));
		await makeStore(p, { pending: 1, local: 0, drafts: 1 });
		age(p.home);
		const before = snapshot(p.home);
		const result = await runUninstall(seamFor(p, { interactive: false }), {
			policy: true,
			store: true,
			dryRun: true,
		});
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "would remove",
				agy: "would remove",
				launcher: "would remove",
				policy: "would remove (holds 1 rule)",
				store: "would remove (holds 1 note and 1 draft)",
				journal: "absent",
			}),
		);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(snapshot(p.home)).toEqual(before);
	});

	test("a dry run for one harness still keeps the launcher for the other", async () => {
		const p = place();
		await installed(p);
		const result = await runUninstall(seamFor(p, { interactive: false }), {
			...FULL,
			harness: "claude",
			dryRun: true,
		});
		expect<unknown>(lines(result.text)).toEqual(
			report(p, {
				claude: "would remove",
				launcher: "kept (an own rule file remains: agy)",
				policy: "kept",
				store: "kept",
				journal: "kept",
			}),
		);
	});

	test("a write run without a terminal returns NO_TERMINAL_UNINSTALL and changes nothing", async () => {
		const p = place();
		await installed(p);
		writePolicy(p, policyOf([]));
		age(p.home);
		const before = snapshot(p.home);
		const result = await runUninstall(seamFor(p, { interactive: false }), {
			policy: true,
			store: true,
			dryRun: false,
		});
		expect<unknown>(result).toEqual({ text: NO_TERMINAL_UNINSTALL, exit: 1 });
		expect<unknown>(NO_TERMINAL_UNINSTALL).toBe(
			"uninstall needs a human at an interactive terminal; nothing was changed.",
		);
		expect<unknown>(snapshot(p.home)).toEqual(before);
	});
});

describe("no home", () => {
	test("an empty home is NO_HOME with exit 3 and nothing is removed", async () => {
		const p = place();
		const result = await runUninstall(
			seamFor(p, { homeDir: "", env: {} }),
			FULL,
		);
		expect<unknown>(result).toEqual({ text: NO_HOME, exit: 3 });
	});

	test("a harness named with no home is NO_HOME, though the config variable names a place", async () => {
		const p = place();
		const result = await runUninstall(
			seamFor(p, {
				homeDir: "",
				env: {
					AIMAILBOX_DATA_DIR: `${p.dir}/data`,
					AIMAILBOX_CONFIG_DIR: `${p.dir}/config`,
					AIMAILBOX_BIN_DIR: `${p.dir}/bin`,
				},
			}),
			{ ...FULL, harness: "agy" },
		);
		expect<unknown>(result).toEqual({ text: NO_HOME, exit: 3 });
	});
});

describe("a remove that fails for another reason stops at the item (capstone OQ1, errata 7)", () => {
	const isRoot = process.getuid?.() === 0;
	if (isRoot) {
		console.log(
			"SKIPPED: the unwritable-directory uninstall tests, because root can write a mode 0500 directory",
		);
	}

	test.skipIf(isRoot)(
		"an own rule file in an unwritable rules directory (mode 0500): stopped at rule (claude), exit 3, the file stays",
		async () => {
			const p = place();
			await installed(p);
			const rules = path.dirname(p.claudeRule);
			fs.chmodSync(rules, 0o500);
			try {
				const result = await runUninstall(seamFor(p), FULL);
				expect<unknown>(lines(result.text)).toEqual([
					"stopped at rule (claude): the client failed; the items above were done; run it again after fixing the cause",
				]);
				expect<unknown>(result.exit).toBe(3);
				expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(
					claudeRuleText(),
				);
				expect<unknown>(exists(p.agyRule)).toBe(true);
				expect<unknown>(exists(p.launcher)).toBe(true);
			} finally {
				fs.chmodSync(rules, 0o755);
			}
		},
	);

	test.skipIf(isRoot)(
		"a store in an unwritable state directory (mode 0500): the items before it are done, then stopped at store, exit 3",
		async () => {
			const p = place();
			await installed(p);
			await makeStore(p, { pending: 1, local: 0, drafts: 0 });
			fs.rmSync(p.journal, { force: true });
			fs.chmodSync(p.data, 0o500);
			try {
				const result = await runUninstall(seamFor(p), {
					...FULL,
					harness: "none",
					store: true,
				});
				expect<unknown>(lines(result.text)).toEqual([
					`launcher ${p.launcher}: kept (--harness none)`,
					`policy ${p.policy}: kept`,
					"stopped at store: the client failed; the items above were done; run it again after fixing the cause",
				]);
				expect<unknown>(result.exit).toBe(3);
				expect<unknown>(exists(p.store)).toBe(true);
			} finally {
				fs.chmodSync(p.data, 0o700);
			}
		},
	);

	for (const item of ["policy", "store"] as const) {
		test(`--${item}: a remove that throws NotARegularFile (a non-file swapped in) is refused (not a regular file), exit 1 (capstone round 4)`, async () => {
			const p = place();
			await installed(p);
			await makeStore(p, { pending: 0, local: 0, drafts: 0 });
			const target = item === "policy" ? p.policy : p.store;
			const base = seamFor(p);
			const failing: Seam = {
				...base,
				fs: {
					...base.fs,
					async remove(file) {
						if (file === target) throw new NotARegularFile();
						return base.fs.remove(file);
					},
				},
			};
			const result = await runUninstall(failing, {
				...FULL,
				harness: "none",
				[item]: true,
			});
			const line = lines(result.text).find((l) =>
				l.startsWith(`${item} ${target}: `),
			);
			expect<unknown>(line).toBe(
				`${item} ${target}: refused (not a regular file)`,
			);
			expect<unknown>(result.exit).toBe(1);
			expect<unknown>(exists(target)).toBe(true);
		});

		for (const [name, thrown] of [
			["EROFS", Object.assign(new Error("read-only"), { code: "EROFS" })],
			["ENOENT", Object.assign(new Error("gone"), { code: "ENOENT" })],
			["EISDIR", Object.assign(new Error("a directory"), { code: "EISDIR" })],
			["a plain Error with the old message", new Error("not a regular file")],
		] as const) {
			test(`--${item}: a remove that throws ${name} stops at ${item}, exit 3`, async () => {
				const p = place();
				await installed(p);
				await makeStore(p, { pending: 0, local: 0, drafts: 0 });
				const target = item === "policy" ? p.policy : p.store;
				const base = seamFor(p);
				const failing: Seam = {
					...base,
					fs: {
						...base.fs,
						async remove(file) {
							if (file === target) throw thrown;
							return base.fs.remove(file);
						},
					},
				};
				const result = await runUninstall(failing, {
					...FULL,
					harness: "none",
					[item]: true,
				});
				expect<unknown>(lines(result.text).at(-1)).toBe(
					`stopped at ${item}: the client failed; the items above were done; run it again after fixing the cause`,
				);
				expect<unknown>(result.exit).toBe(3);
				// never the error's text, and never taken for a refusal
				expect<unknown>(result.text.includes(thrown.message)).toBe(false);
				expect<unknown>(result.text.includes("refused")).toBe(false);
				expect<unknown>(exists(target)).toBe(true);
			});
		}
	}

	test("the launcher remove throws (EACCES): both rule files are removed first, then stopped at launcher, exit 3, the launcher stays and policy and store are not touched", async () => {
		const p = place();
		await installed(p);
		await makeStore(p, { pending: 1, local: 0, drafts: 0 });
		const base = seamFor(p);
		const thrown = Object.assign(new Error("EACCES: permission denied"), {
			code: "EACCES",
		});
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async remove(file) {
					if (file === p.launcher) throw thrown;
					return base.fs.remove(file);
				},
			},
		};
		const result = await runUninstall(failing, {
			...FULL,
			policy: true,
			store: true,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`rule (claude) ${p.claudeRule}: removed`,
			`rule (agy) ${p.agyRule}: removed`,
			"stopped at launcher: the client failed; the items above were done; run it again after fixing the cause",
		]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("EACCES")).toBe(false);
		expect<unknown>(result.text.includes("refused")).toBe(false);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		expect<unknown>(exists(p.agyRule)).toBe(false);
		expect<unknown>(exists(p.launcher)).toBe(true);
		expect<unknown>(exists(p.policy)).toBe(true);
		expect<unknown>(exists(p.store)).toBe(true);
	});

	test("--store: the store is removed, then the journal remove throws (EISDIR): stopped at store journal, exit 3", async () => {
		const p = place();
		await installed(p);
		await makeStore(p, { pending: 1, local: 0, drafts: 0 });
		fs.writeFileSync(p.journal, "");
		const base = seamFor(p);
		const thrown = Object.assign(new Error("EISDIR: a directory"), {
			code: "EISDIR",
		});
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async remove(file) {
					if (file === p.journal) throw thrown;
					return base.fs.remove(file);
				},
			},
		};
		const result = await runUninstall(failing, {
			...FULL,
			harness: "none",
			store: true,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`launcher ${p.launcher}: kept (--harness none)`,
			`policy ${p.policy}: kept`,
			`store ${p.store}: removed (held 1 note and 0 drafts)`,
			"stopped at store journal: the client failed; the items above were done; run it again after fixing the cause",
		]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("EISDIR")).toBe(false);
		expect<unknown>(result.text.includes("refused")).toBe(false);
		expect<unknown>(exists(p.store)).toBe(false);
		expect<unknown>(exists(p.journal)).toBe(true);
		expect<unknown>(exists(p.policy)).toBe(true);
		expect<unknown>(exists(p.launcher)).toBe(true);
	});

	test("a remove that throws a plain error (not NotARegularFile) stops instead of reporting a refusal", async () => {
		const p = place();
		await installed(p);
		const base = seamFor(p);
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				remove: async () => {
					throw new Error("not a regular file");
				},
			},
		};
		const result = await runUninstall(failing, FULL);
		expect<unknown>(lines(result.text)).toEqual([
			"stopped at rule (claude): the client failed; the items above were done; run it again after fixing the cause",
		]);
		expect<unknown>(result.exit).toBe(3);
	});
});

describe("a seam that fails halfway", () => {
	test("a kind that throws at the second item stops there: the first item is removed, nothing else changes, exit 3", async () => {
		const p = place();
		await installed(p);
		age(p.home);
		const base = seamFor(p);
		// the agy rule's path turns unreadable once the Claude rule is gone (for example EACCES)
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async kind(file) {
					if (file === p.agyRule && !exists(p.claudeRule)) {
						throw new Error("permission denied");
					}
					return base.fs.kind(file);
				},
			},
		};
		const before = snapshot(p.home).filter(
			(entry) => !entry.startsWith(`${p.claudeRule} `),
		);
		const result = await runUninstall(failing, {
			...FULL,
			policy: true,
			store: true,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`rule (claude) ${p.claudeRule}: removed`,
			"stopped at rule (agy): the client failed; the items above were done; run it again after fixing the cause",
		]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("permission denied")).toBe(false);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		// only the Claude rule went (its directory's mtime changed with it)
		const dirOf = path.dirname(p.claudeRule);
		const strip = (entries: string[]): string[] =>
			entries.filter((entry) => !entry.startsWith(`${dirOf} `));
		expect<unknown>(strip(snapshot(p.home))).toEqual(strip(before));
	});
});
