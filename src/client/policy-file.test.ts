import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import type { Resolution } from "../core/policy.ts";
import { DEFAULT_POLICY, policyPermission } from "../core/policy.ts";
import { showPath } from "./paths.ts";
import type { Decision } from "./policy-file.ts";
import {
	allowDirectory,
	countPolicyRules,
	decide,
	isVetoed,
	loadPolicy,
	showPolicy,
	stricter,
	wouldAllow,
} from "./policy-file.ts";
import type { Seam } from "./seam.ts";
import type { TestSeam } from "./testing.ts";
import { testSeam } from "./testing.ts";

const BS = String.fromCharCode(92); // a backslash, so no escape sequence is written in this file
const SENTINEL = "SENTINEL-FILE-CONTENT-do-not-print";
const WARNING = "warning: this rule covers every directory under it";

let root = "";
beforeAll(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "aimb-policy-file-")),
	);
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

type Env = {
	dir: string;
	/** `<dir>/work`, an existing working tree; `<dir>/work/sub` exists too. */
	work: string;
	file: string;
	seam: TestSeam;
};

function setup(): Env {
	const dir = fs.mkdtempSync(path.join(root, "t-"));
	fs.mkdirSync(`${dir}/work/sub`, { recursive: true });
	fs.mkdirSync(`${dir}/home`, { recursive: true });
	const seam = testSeam(dir, {
		env: { AIMAILBOX_CONFIG_DIR: `${dir}/config` },
	});
	return { dir, work: `${dir}/work`, file: `${dir}/config/policy.json`, seam };
}

function writeFile(file: string, text: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, text);
}

type RuleSpec = Record<string, unknown>;

function policyOf(
	rules: RuleSpec[],
	extra: Record<string, unknown> = {},
): Record<string, unknown> {
	return {
		formatVersion: 1,
		defaultMode: "deny",
		unattendedPostRead: false,
		rules,
		...extra,
	};
}

function writePolicy(env: Env, value: unknown): void {
	writeFile(env.file, JSON.stringify(value));
}

const place = (callDir: string, rawRemotes: string[] = []) => ({
	callDir,
	workspaceDir: callDir,
	rawRemotes,
});

function mk(
	mode: Resolution["mode"],
	options: {
		vetoed?: boolean;
		unattended?: boolean;
		directory?: string;
		problem?: Decision["problem"];
	} = {},
): Decision {
	const resolution: Resolution = {
		mode: options.vetoed === true ? "deny" : mode,
		vetoed: options.vetoed === true,
		unattendedPostRead: options.unattended === true,
	};
	const decision: Decision = {
		resolution,
		permission: policyPermission(resolution, "other"),
		directory: options.directory ?? "/d",
	};
	if (options.problem !== undefined) decision.problem = options.problem;
	return decision;
}

describe("loadPolicy and decide", () => {
	test("no policy file: the default applies, deny and no, with no problem", async () => {
		const { seam, work } = setup();
		const loaded = await loadPolicy(seam);
		expect<unknown>(loaded.policy.defaultMode).toBe("deny");
		expect<unknown>(loaded.policy.rules).toEqual([]);
		expect<unknown>(loaded.problem).toBeUndefined();
		const d = await decide(seam, place(work));
		expect<unknown>(d.resolution).toEqual({
			mode: "deny",
			vetoed: false,
			unattendedPostRead: false,
		});
		expect<unknown>(d.permission).toBe("no");
		expect<unknown>(d.problem).toBeUndefined();
		expect<unknown>(d.directory).toBe(work);
	});

	test("no home directory and no variable: no file can be named, so the default applies", async () => {
		const { dir } = setup();
		const seam = testSeam(dir, { env: {}, homeDir: "" });
		const d = await decide(seam, place(dir));
		expect<unknown>(d.permission).toBe("no");
	});

	test("one directory rule allow: a subdirectory is allow and yes, a sibling is deny", async () => {
		const env = setup();
		writePolicy(env, policyOf([{ directory: env.work, mode: "allow" }]));
		const inside = await decide(env.seam, place(`${env.work}/sub`));
		expect<unknown>(inside.resolution.mode).toBe("allow");
		expect<unknown>(inside.permission).toBe("yes");
		expect<unknown>(inside.directory).toBe(`${env.work}/sub`);
		fs.mkdirSync(`${env.dir}/sibling`);
		const sibling = await decide(env.seam, place(`${env.dir}/sibling`));
		expect<unknown>(sibling.resolution.mode).toBe("deny");
		expect<unknown>(sibling.permission).toBe("no");
		// a name that only starts with the rule's text is not under it
		fs.mkdirSync(`${env.work}-other`);
		const prefix = await decide(env.seam, place(`${env.work}-other`));
		expect<unknown>(prefix.resolution.mode).toBe("deny");
	});

	test("a rule directory that is a symbolic link to the real directory, called from the real one: allow", async () => {
		const env = setup();
		fs.symlinkSync(env.work, `${env.dir}/link`);
		writePolicy(
			env,
			policyOf([{ directory: `${env.dir}/link`, mode: "allow" }]),
		);
		const d = await decide(env.seam, place(`${env.work}/sub`));
		expect<unknown>(d.resolution.mode).toBe("allow");
		expect<unknown>(d.permission).toBe("yes");
	});

	test("the reverse: the rule names the real directory and the call comes through the link: allow", async () => {
		const env = setup();
		fs.symlinkSync(env.work, `${env.dir}/link`);
		writePolicy(env, policyOf([{ directory: env.work, mode: "allow" }]));
		const d = await decide(env.seam, place(`${env.dir}/link/sub`));
		expect<unknown>(d.resolution.mode).toBe("allow");
		expect<unknown>(d.directory).toBe(`${env.work}/sub`);
	});

	test("a rule directory that does not exist stays as written", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([{ directory: `${env.dir}/not-there`, mode: "allow" }]),
		);
		const loaded = await loadPolicy(env.seam);
		expect<unknown>(loaded.policy.rules).toEqual([
			{ directory: `${env.dir}/not-there`, mode: "allow" },
		]);
		const d = await decide(env.seam, place(`${env.dir}/not-there/sub`));
		expect<unknown>(d.resolution.mode).toBe("allow");
	});

	test("a remote rule is left as stored and matches a raw remote", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([{ remote: "github.com/acme/rtk", mode: "allow" }]),
		);
		const loaded = await loadPolicy(env.seam);
		expect<unknown>(loaded.policy.rules).toEqual([
			{ remote: "github.com/acme/rtk", mode: "allow" },
		]);
		const d = await decide(
			env.seam,
			place(env.work, ["git@github.com:acme/rtk.git"]),
		);
		expect<unknown>(d.resolution.mode).toBe("allow");
		const stored = await decide(
			env.seam,
			place(env.work, ["github.com/acme/rtk"]),
		);
		expect<unknown>(stored.resolution.mode).toBe("allow");
		const other = await decide(
			env.seam,
			place(env.work, ["github.com/acme/x"]),
		);
		expect<unknown>(other.resolution.mode).toBe("deny");
	});

	test("several matching rules: the most restrictive wins", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([
				{ directory: env.dir, mode: "allow" },
				{ directory: env.work, mode: "confirm-each" },
			]),
		);
		const d = await decide(env.seam, place(`${env.work}/sub`));
		expect<unknown>(d.resolution.mode).toBe("confirm-each");
		expect<unknown>(d.permission).toBe("needs-human");
	});

	const BAD_FILES: [string, string, Decision["problem"]][] = [
		[
			"an unknown formatVersion",
			JSON.stringify({ ...policyOf([]), formatVersion: 2 }),
			"unknown-format",
		],
		["invalid JSON", `{ not json ${SENTINEL}`, "not-json"],
		["a JSON value that is not an object", "[1]", "not-an-object"],
		[
			"an unknown key",
			JSON.stringify(policyOf([], { [SENTINEL]: true })),
			"bad-field",
		],
		[
			"an invalid rule",
			JSON.stringify(policyOf([{ directory: "relative", mode: "allow" }])),
			"bad-field",
		],
		[
			"a file over the limit",
			" ".repeat(LIMITS.policyFileBytes + 1),
			"too-long",
		],
	];

	for (const [name, text, problem] of BAD_FILES) {
		test(`${name}: default deny, and a problem that names the error and not the content`, async () => {
			const env = setup();
			// an allow rule next to the damage must not apply
			writeFile(env.file, text);
			const loaded = await loadPolicy(env.seam);
			expect<unknown>(loaded.problem).toBe(problem);
			expect<unknown>(loaded.policy.defaultMode).toBe("deny");
			expect<unknown>(loaded.policy.rules).toEqual([]);
			const d = await decide(env.seam, place(env.work));
			expect<unknown>(d.problem).toBe(problem);
			expect<unknown>(d.permission).toBe("no");
			const shown = await showPolicy(env.seam, place(env.work));
			expect<unknown>(shown.text).toContain(
				`(problem: ${problem}; the default applies)`,
			);
			expect<unknown>(shown.text).not.toContain(SENTINEL);
			expect<unknown>(JSON.stringify(loaded)).not.toContain(SENTINEL);
		});
	}

	test("a file exactly at the limit is read", async () => {
		const env = setup();
		const base = JSON.stringify(policyOf([]));
		writeFile(
			env.file,
			base + " ".repeat(LIMITS.policyFileBytes - base.length),
		);
		const loaded = await loadPolicy(env.seam);
		expect<unknown>(loaded.problem).toBeUndefined();
	});

	test("the policy file is a directory: a throw from the seam is not-json and deny, not an escape", async () => {
		const env = setup();
		fs.mkdirSync(env.file, { recursive: true });
		const loaded = await loadPolicy(env.seam);
		expect<unknown>(loaded.problem).toBe("not-json");
		const d = await decide(env.seam, place(env.work));
		expect<unknown>(d.permission).toBe("no");
		expect<unknown>(d.problem).toBe("not-json");
		const shown = await showPolicy(env.seam, place(env.work));
		expect<unknown>(shown.exit).toBe(0);
		expect<unknown>(shown.text).toContain("problem: not-json");
	});

	/** A seam whose `realPath` throws for the listed paths only. */
	function throwingRealPath(env: Env, bad: string[]): TestSeam {
		return {
			...env.seam,
			fs: {
				...env.seam.fs,
				async realPath(p) {
					if (bad.includes(p)) throw new Error("permission denied");
					return env.seam.fs.realPath(p);
				},
			},
		};
	}

	test("a rule directory that cannot be resolved: the whole file is refused, default deny, problem unresolvable", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([{ directory: env.work, mode: "allow" }], {
				defaultMode: "allow",
			}),
		);
		fs.mkdirSync(`${env.dir}/elsewhere`);
		const scripted = throwingRealPath(env, [env.work]);
		const loaded = await loadPolicy(scripted);
		expect<unknown>(loaded.problem).toBe("unresolvable");
		expect<unknown>(loaded.policy.defaultMode).toBe("deny");
		expect<unknown>(loaded.policy.rules).toEqual([]);
		const d = await decide(scripted, place(`${env.dir}/elsewhere`));
		expect<unknown>(d.resolution.mode).toBe("deny");
		expect<unknown>(d.permission).toBe("no");
		expect<unknown>(d.problem).toBe("unresolvable");
		const shown = await showPolicy(scripted, place(`${env.dir}/elsewhere`));
		expect<unknown>(shown.text).toContain(
			"(problem: unresolvable; the default applies)",
		);
	});

	test("a call directory that cannot be resolved is denied and the default mode is never consulted", async () => {
		const env = setup();
		fs.symlinkSync(env.work, `${env.dir}/link`);
		// the default allows and the real directory is denied: only a fail-open fallback to the
		// raw call directory would let the call through
		writePolicy(
			env,
			policyOf([{ directory: env.work, mode: "deny" }], {
				defaultMode: "allow",
				unattendedPostRead: true,
			}),
		);
		const link = `${env.dir}/link`;
		const scripted = throwingRealPath(env, [link]);
		const d = await decide(scripted, place(link));
		expect<unknown>(d.resolution).toEqual({
			mode: "deny",
			vetoed: false,
			unattendedPostRead: false,
		});
		expect<unknown>(d.permission).toBe("no");
		expect<unknown>(d.problem).toBe("unresolvable");
		expect<unknown>(d.directory).toBe(link);
		// the same call with a working file system is denied by the rule, and a directory
		// the rules do not name gets the default allow: the default is live in this setup
		const open = `${env.dir}/open`;
		fs.mkdirSync(open);
		expect<unknown>((await decide(env.seam, place(open))).resolution.mode).toBe(
			"allow",
		);
		const unresolvable = await decide(
			throwingRealPath(env, [open]),
			place(open),
		);
		expect<unknown>(unresolvable.resolution.mode).toBe("deny");
		expect<unknown>(unresolvable.problem).toBe("unresolvable");
		const shown = await showPolicy(scripted, place(link));
		expect<unknown>(shown.text).toContain(
			`this directory ${link}: deny; veto: no`,
		);
	});

	test("a call directory that cannot be resolved, in a workspace with a veto file: vetoed (R26)", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([{ directory: env.work, mode: "allow" }], {
				defaultMode: "allow",
				unattendedPostRead: true,
			}),
		);
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		const sub = `${env.work}/sub`;
		const ws = { callDir: sub, workspaceDir: env.work, rawRemotes: [] };
		const d = await decide(throwingRealPath(env, [sub]), ws);
		expect<unknown>(d.resolution).toEqual({
			mode: "deny",
			vetoed: true,
			unattendedPostRead: false,
		});
		expect<unknown>(d.permission).toBe("no");
		expect<unknown>(d.problem).toBe("unresolvable");
		expect<unknown>(d.directory).toBe(sub);
		// the same call without the veto file is the unchanged unresolvable deny
		fs.rmSync(`${env.work}/.aimailbox-veto`);
		const plain = await decide(throwingRealPath(env, [sub]), ws);
		expect<unknown>(plain.resolution.vetoed).toBe(false);
		expect<unknown>(plain.resolution.mode).toBe("deny");
		expect<unknown>(plain.problem).toBe("unresolvable");
	});

	test("a readText throw is still not-json, not unresolvable", async () => {
		const env = setup();
		writePolicy(env, policyOf([]));
		const scripted: TestSeam = {
			...env.seam,
			fs: {
				...env.seam.fs,
				async readText() {
					throw new Error("not a regular file");
				},
			},
		};
		expect<unknown>((await loadPolicy(scripted)).problem).toBe("not-json");
		expect<unknown>((await decide(scripted, place(env.work))).problem).toBe(
			"not-json",
		);
	});

	test("the shared default policy is unchanged and frozen after a load, a decide and an allowDirectory call", async () => {
		const env = setup();
		const before = JSON.stringify(DEFAULT_POLICY);
		const loaded = await loadPolicy(env.seam);
		expect<unknown>(loaded.policy).toBe(DEFAULT_POLICY);
		await decide(env.seam, place(env.work));
		env.seam.setInteractive(true);
		const r = await allowDirectory(env.seam, env.work);
		expect<unknown>(r.exit).toBe(0);
		expect<unknown>(JSON.stringify(DEFAULT_POLICY)).toBe(before);
		expect<unknown>(Object.isFrozen(DEFAULT_POLICY)).toBe(true);
		expect<unknown>(Object.isFrozen(DEFAULT_POLICY.rules)).toBe(true);
		expect<unknown>(DEFAULT_POLICY.rules).toEqual([]);
	});
});

describe("the veto file", () => {
	test("a veto in the workspace directory: deny and vetoed, even under an allow rule", async () => {
		const env = setup();
		writePolicy(env, policyOf([{ directory: env.dir, mode: "allow" }]));
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		const d = await decide(env.seam, place(env.work));
		expect<unknown>(d.resolution.mode).toBe("deny");
		expect<unknown>(d.resolution.vetoed).toBe(true);
		expect<unknown>(d.resolution.unattendedPostRead).toBe(false);
		expect<unknown>(d.permission).toBe("no");
	});

	test("a veto in a parent of the workspace directory does not count", async () => {
		const env = setup();
		writePolicy(env, policyOf([{ directory: env.dir, mode: "allow" }]));
		fs.writeFileSync(`${env.dir}/.aimailbox-veto`, "");
		const d = await decide(env.seam, place(env.work));
		expect<unknown>(d.resolution.vetoed).toBe(false);
		expect<unknown>(d.resolution.mode).toBe("allow");
		expect<unknown>(await isVetoed(env.seam, place(env.work))).toBe(false);
	});

	test("the veto is looked for in the workspace directory, not the call directory", async () => {
		const env = setup();
		fs.writeFileSync(`${env.work}/sub/.aimailbox-veto`, "");
		const ws = {
			callDir: `${env.work}/sub`,
			workspaceDir: env.work,
			rawRemotes: [],
		};
		expect<unknown>(await isVetoed(env.seam, ws)).toBe(false);
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		expect<unknown>(await isVetoed(env.seam, ws)).toBe(true);
	});

	test("any kind of entry counts, ruling R25 (overturns R8b): a dangling link, a loop and a link to a directory", async () => {
		const env = setup();
		const dangling = `${env.dir}/dangling`;
		fs.mkdirSync(dangling);
		fs.symlinkSync(`${env.dir}/nothing`, `${dangling}/.aimailbox-veto`);
		expect<unknown>(await isVetoed(env.seam, place(dangling))).toBe(true);
		const loop = `${env.dir}/loop`;
		fs.mkdirSync(loop);
		fs.symlinkSync(`${loop}/.aimailbox-veto`, `${loop}/.aimailbox-veto`);
		expect<unknown>(await isVetoed(env.seam, place(loop))).toBe(true);
		const toDir = `${env.dir}/to-dir`;
		fs.mkdirSync(toDir);
		fs.symlinkSync(env.work, `${toDir}/.aimailbox-veto`);
		expect<unknown>(await isVetoed(env.seam, place(toDir))).toBe(true);
		const d = await decide(env.seam, place(dangling));
		expect<unknown>(d.resolution.vetoed).toBe(true);
		expect<unknown>(d.permission).toBe("no");
	});

	test("any kind of entry counts: a FIFO", async () => {
		const env = setup();
		const fifo = `${env.dir}/fifo-ws`;
		fs.mkdirSync(fifo);
		const made = Bun.spawnSync(["mkfifo", `${fifo}/.aimailbox-veto`]);
		if (made.exitCode !== 0) {
			console.log(
				"SKIPPED: the FIFO veto check, because mkfifo is not available",
			);
			return;
		}
		expect<unknown>(await isVetoed(env.seam, place(fifo))).toBe(true);
	});

	test("any kind of entry counts: a directory, and a link to a file", async () => {
		const env = setup();
		fs.mkdirSync(`${env.work}/.aimailbox-veto`);
		expect<unknown>(await isVetoed(env.seam, place(env.work))).toBe(true);
		const other = `${env.dir}/other`;
		fs.mkdirSync(other);
		fs.writeFileSync(`${env.dir}/target`, "");
		fs.symlinkSync(`${env.dir}/target`, `${other}/.aimailbox-veto`);
		expect<unknown>(await isVetoed(env.seam, place(other))).toBe(true);
		const none = `${env.dir}/none`;
		fs.mkdirSync(none);
		expect<unknown>(await isVetoed(env.seam, place(none))).toBe(false);
	});

	test("a veto that cannot be examined stands: a throw from entryExists is a veto", async () => {
		const env = setup();
		writePolicy(env, policyOf([{ directory: env.dir, mode: "allow" }]));
		const scripted: Seam = {
			...env.seam,
			fs: {
				...env.seam.fs,
				async entryExists() {
					throw new Error("permission denied");
				},
			},
		};
		expect<unknown>(await isVetoed(scripted, place(env.work))).toBe(true);
		const d = await decide(scripted, place(env.work));
		expect<unknown>(d.resolution.vetoed).toBe(true);
		expect<unknown>(d.permission).toBe("no");
	});

	test("the veto path is the workspace directory plus .aimailbox-veto, also at the root", async () => {
		const env = setup();
		const asked: string[] = [];
		const scripted: Seam = {
			...env.seam,
			fs: {
				...env.seam.fs,
				async entryExists(p) {
					asked.push(p);
					return false;
				},
			},
		};
		await isVetoed(scripted, place(env.work));
		await isVetoed(scripted, place("/"));
		expect<unknown>(asked).toEqual([
			`${env.work}/.aimailbox-veto`,
			"/.aimailbox-veto",
		]);
	});
});

describe("stricter", () => {
	test("the more restrictive mode wins, with the directory of the decision that supplied it", () => {
		const a = mk("allow", { directory: "/a" });
		const b = mk("confirm-each", { directory: "/b" });
		const s = stricter(a, b);
		expect<unknown>(s.resolution.mode).toBe("confirm-each");
		expect<unknown>(s.permission).toBe("needs-human");
		expect<unknown>(s.directory).toBe("/b");
		const back = stricter(b, a);
		expect<unknown>(back.resolution.mode).toBe("confirm-each");
		expect<unknown>(back.directory).toBe("/b");
		const deny = stricter(
			mk("confirm-each", { directory: "/a" }),
			mk("deny", { directory: "/b" }),
		);
		expect<unknown>(deny.resolution.mode).toBe("deny");
		expect<unknown>(deny.permission).toBe("no");
		expect<unknown>(deny.directory).toBe("/b");
	});

	test("on a tie the directory is a's", () => {
		const s = stricter(
			mk("allow", { directory: "/a" }),
			mk("allow", { directory: "/b" }),
		);
		expect<unknown>(s.directory).toBe("/a");
		const t = stricter(
			mk("deny", { directory: "/a" }),
			mk("deny", { directory: "/b" }),
		);
		expect<unknown>(t.directory).toBe("/a");
	});

	test("vetoed if either is, and then deny and no", () => {
		const veto = mk("allow", { vetoed: true, directory: "/b" });
		const left = stricter(veto, mk("allow", { directory: "/a" }));
		expect<unknown>(left.resolution.vetoed).toBe(true);
		expect<unknown>(left.resolution.mode).toBe("deny");
		expect<unknown>(left.permission).toBe("no");
		const right = stricter(mk("allow", { directory: "/a" }), veto);
		expect<unknown>(right.resolution.vetoed).toBe(true);
		expect<unknown>(right.resolution.mode).toBe("deny");
		expect<unknown>(right.permission).toBe("no");
		expect<unknown>(right.directory).toBe("/b");
		const clean = stricter(mk("allow"), mk("allow"));
		expect<unknown>(clean.resolution.vetoed).toBe(false);
	});

	test("unattendedPostRead only if both allow it, and never when vetoed", () => {
		const yes = (d: Decision) => d.resolution.unattendedPostRead;
		expect<unknown>(
			yes(
				stricter(
					mk("allow", { unattended: true }),
					mk("allow", { unattended: true }),
				),
			),
		).toBe(true);
		expect<unknown>(
			yes(
				stricter(
					mk("allow", { unattended: true }),
					mk("allow", { unattended: false }),
				),
			),
		).toBe(false);
		expect<unknown>(
			yes(
				stricter(
					mk("allow", { unattended: false }),
					mk("allow", { unattended: true }),
				),
			),
		).toBe(false);
		expect<unknown>(
			yes(
				stricter(
					mk("allow", { unattended: false }),
					mk("allow", { unattended: false }),
				),
			),
		).toBe(false);
		expect<unknown>(
			yes(
				stricter(
					mk("allow", { unattended: true, vetoed: true }),
					mk("allow", { unattended: true }),
				),
			),
		).toBe(false);
	});

	test("the permission is recomputed from the merged resolution", () => {
		const a = mk("allow");
		const b = mk("deny");
		// stale permissions on the inputs must not leak into the answer
		const stale: Decision = { ...b, permission: "yes" };
		expect<unknown>(stricter(a, stale).permission).toBe("no");
	});

	test("a problem on either side is kept", () => {
		const s = stricter(mk("deny", { problem: "not-json" }), mk("allow"));
		expect<unknown>(s.problem).toBe("not-json");
		const t = stricter(mk("allow"), mk("deny", { problem: "too-long" }));
		expect<unknown>(t.problem).toBe("too-long");
		expect<unknown>(stricter(mk("allow"), mk("allow")).problem).toBeUndefined();
	});
});

describe("allowDirectory", () => {
	test("not at a terminal: prints the refusal, exits 1 and does not touch the file", async () => {
		const env = setup();
		writePolicy(env, policyOf([]));
		const before = fs.readFileSync(env.file, "utf8");
		env.seam.setInteractive(false);
		const r = await allowDirectory(env.seam, env.work);
		expect<unknown>(r).toEqual({
			text: "policy allow needs a human at an interactive terminal; it was not run.",
			exit: 1,
		});
		expect<unknown>(fs.readFileSync(env.file, "utf8")).toBe(before);
		const none = setup();
		await allowDirectory(none.seam, none.work);
		expect<unknown>(fs.existsSync(none.file)).toBe(false);
		expect<unknown>(fs.existsSync(`${none.dir}/config`)).toBe(false);
	});

	test("a relative directory is bad input: exit 2, nothing written", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		for (const bad of ["work", "./work", "", "~/work"]) {
			const r = await allowDirectory(env.seam, bad);
			expect<unknown>(r).toEqual({
				text: `policy allow needs an absolute directory path without a NUL character; got ${showPath(bad)}`,
				exit: 2,
			});
		}
		expect<unknown>(fs.existsSync(env.file)).toBe(false);
	});

	test("a directory with a NUL is bad input: exit 2", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const r = await allowDirectory(
			env.seam,
			`${env.work}${String.fromCharCode(0)}x`,
		);
		const nul = `${env.work}${String.fromCharCode(0)}x`;
		expect<unknown>(r).toEqual({
			text: `policy allow needs an absolute directory path without a NUL character; got ${showPath(nul)}`,
			exit: 2,
		});
		expect<unknown>(fs.existsSync(env.file)).toBe(false);
	});

	test("with no file: the rule is added and the text is exact", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const r = await allowDirectory(env.seam, env.work);
		expect<unknown>(r).toEqual({
			text: `rule added: ${env.work} allow\neffective mode for ${env.work}: allow`,
			exit: 0,
		});
		expect<unknown>(JSON.parse(fs.readFileSync(env.file, "utf8"))).toEqual({
			formatVersion: 1,
			defaultMode: "deny",
			unattendedPostRead: false,
			rules: [{ directory: env.work, mode: "allow" }],
		});
		const d = await decide(env.seam, place(`${env.work}/sub`));
		expect<unknown>(d.permission).toBe("yes");
	});

	test("the file is written with mode 0600 in a directory of mode 0700", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		await allowDirectory(env.seam, env.work);
		expect<unknown>(fs.statSync(env.file).mode & 0o777).toBe(0o600);
		expect<unknown>(fs.statSync(`${env.dir}/config`).mode & 0o777).toBe(0o700);
		// no temporary file is left behind
		expect<unknown>(fs.readdirSync(`${env.dir}/config`)).toEqual([
			"policy.json",
		]);
	});

	test("the rule directory is resolved: a link is stored as its real directory", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		fs.symlinkSync(env.work, `${env.dir}/link`);
		const r = await allowDirectory(env.seam, `${env.dir}/link/sub`);
		expect<unknown>(r.text).toBe(
			`rule added: ${env.work}/sub allow\neffective mode for ${env.work}/sub: allow`,
		);
		expect<unknown>(
			JSON.parse(fs.readFileSync(env.file, "utf8")).rules,
		).toEqual([{ directory: `${env.work}/sub`, mode: "allow" }]);
	});

	test("a directory that does not exist is normalised, not refused", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const r = await allowDirectory(env.seam, `${env.dir}/a/./b/../c/`);
		expect<unknown>(r.exit).toBe(0);
		expect<unknown>(
			JSON.parse(fs.readFileSync(env.file, "utf8")).rules,
		).toEqual([{ directory: `${env.dir}/a/c`, mode: "allow" }]);
	});

	test("an existing rule for the same directory is replaced, in its place; others are kept in order", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		fs.symlinkSync(env.work, `${env.dir}/link`);
		writePolicy(
			env,
			policyOf([
				{ remote: "github.com/acme/rtk", mode: "deny" },
				{
					directory: `${env.dir}/link`,
					mode: "deny",
					unattendedPostRead: false,
				},
				{ directory: env.dir, mode: "confirm-each" },
				{ directory: env.work, mode: "confirm-each" },
			]),
		);
		const r = await allowDirectory(env.seam, env.work);
		expect<unknown>(
			JSON.parse(fs.readFileSync(env.file, "utf8")).rules,
		).toEqual([
			{ remote: "github.com/acme/rtk", mode: "deny" },
			{ directory: env.work, mode: "allow" },
			{ directory: env.dir, mode: "confirm-each" },
		]);
		// the ancestor confirm-each rule is stricter than the new allow
		expect<unknown>(r.text).toBe(
			`rule added: ${env.work} allow\neffective mode for ${env.work}: confirm-each`,
		);
	});

	test("every field of the validated policy is kept", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		writePolicy(
			env,
			policyOf(
				[
					{
						remote: "github.com/acme/rtk",
						mode: "confirm-each",
						unattendedPostRead: true,
					},
					{ directory: `${env.dir}/other`, mode: "deny" },
				],
				{ defaultMode: "confirm-each", unattendedPostRead: true },
			),
		);
		await allowDirectory(env.seam, env.work);
		expect<unknown>(JSON.parse(fs.readFileSync(env.file, "utf8"))).toEqual({
			formatVersion: 1,
			defaultMode: "confirm-each",
			unattendedPostRead: true,
			rules: [
				{
					remote: "github.com/acme/rtk",
					mode: "confirm-each",
					unattendedPostRead: true,
				},
				{ directory: `${env.dir}/other`, mode: "deny" },
				{ directory: env.work, mode: "allow" },
			],
		});
	});

	test("a stricter ancestor deny rule gives an effective mode of deny", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		writePolicy(env, policyOf([{ directory: env.dir, mode: "deny" }]));
		const r = await allowDirectory(env.seam, `${env.work}/sub`);
		expect<unknown>(r).toEqual({
			text: `rule added: ${env.work}/sub allow\neffective mode for ${env.work}/sub: deny`,
			exit: 0,
		});
	});

	test("the effective mode uses the directory's own remotes: a remote deny rule for its repository gives deny", async () => {
		const env = setup();
		const git: Seam["git"] = async (args) =>
			args[0] === "rev-parse"
				? { ok: true, stdout: `${env.work}\n` }
				: args[0] === "config"
					? {
							ok: true,
							stdout: "remote.origin.url https://example.com/acme/tool.git\n",
						}
					: { ok: false, stdout: "" };
		const seam = testSeam(env.dir, {
			env: { AIMAILBOX_CONFIG_DIR: `${env.dir}/config` },
			interactive: true,
			git,
		});
		writePolicy(
			env,
			policyOf([{ remote: "example.com/acme/tool", mode: "deny" }]),
		);
		const r = await allowDirectory(seam, env.work);
		expect<unknown>(r).toEqual({
			text: `rule added: ${env.work} allow\neffective mode for ${env.work}: deny`,
			exit: 0,
		});
	});

	test("the effective mode under a veto in the directory's working tree is deny", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		const r = await allowDirectory(env.seam, env.work);
		expect<unknown>(r).toEqual({
			text: `rule added: ${env.work} allow\neffective mode for ${env.work}: deny`,
			exit: 0,
		});
	});

	test("when the directory's facts cannot be gathered the line keeps the directory rules' value", async () => {
		const env = setup();
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		let calls = 0;
		const seam: Seam = {
			...env.seam,
			isInteractive: () => true,
			os: {
				...env.seam.os,
				homeDir: () => {
					calls += 1;
					if (calls === 1) throw new Error("no home");
					return `${env.dir}/home`;
				},
			},
		};
		const r = await allowDirectory(seam, env.work);
		expect<unknown>(r).toEqual({
			text: `rule added: ${env.work} allow\neffective mode for ${env.work}: allow`,
			exit: 0,
		});
		expect<unknown>(calls).toBe(2);
	});

	const REFUSED: [string, string, string][] = [
		[
			"an unknown format",
			JSON.stringify({ ...policyOf([]), formatVersion: 2 }),
			"unknown-format",
		],
		[
			"an unknown key",
			JSON.stringify(policyOf([], { extra: SENTINEL })),
			"bad-field",
		],
		[
			"an invalid rule",
			JSON.stringify(policyOf([{ directory: "relative", mode: "allow" }])),
			"bad-field",
		],
		[
			"a rule with an unknown key",
			JSON.stringify(
				policyOf([{ directory: "/x", mode: "allow", note: SENTINEL }]),
			),
			"bad-field",
		],
		["invalid JSON", `{ ${SENTINEL}`, "not-json"],
		["a value that is not an object", "null", "not-an-object"],
		[
			"a file over the limit",
			` ${" ".repeat(LIMITS.policyFileBytes)}`,
			"too-long",
		],
	];

	for (const [name, text, problem] of REFUSED) {
		test(`${name} in the existing file: refused with exit 1, the file is not rewritten`, async () => {
			const env = setup();
			env.seam.setInteractive(true);
			writeFile(env.file, text);
			const r = await allowDirectory(env.seam, env.work);
			expect<unknown>(r.exit).toBe(1);
			expect<unknown>(r.text).toContain(problem);
			expect<unknown>(r.text).not.toContain(SENTINEL);
			expect<unknown>(fs.readFileSync(env.file, "utf8")).toBe(text);
			expect<unknown>(fs.readdirSync(`${env.dir}/config`)).toEqual([
				"policy.json",
			]);
		});
	}

	test("the policy file is a directory: refused with exit 1, never overwritten", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		fs.mkdirSync(env.file, { recursive: true });
		const r = await allowDirectory(env.seam, env.work);
		expect<unknown>(r.exit).toBe(1);
		expect<unknown>(r.text).toContain("not-json");
		expect<unknown>(fs.statSync(env.file).isDirectory()).toBe(true);
	});

	test("an edit that would not validate is not written (the edited policy is validated again)", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		writePolicy(env, policyOf([{ directory: env.dir, mode: "confirm-each" }]));
		const before = fs.readFileSync(env.file, "utf8");
		const scripted: TestSeam = {
			...env.seam,
			fs: {
				...env.seam.fs,
				// a resolution that yields something readPolicy refuses (not absolute)
				async realPath(p) {
					return p === `${env.work}/sub`
						? "not-absolute"
						: env.seam.fs.realPath(p);
				},
			},
		};
		const r = await allowDirectory(scripted, `${env.work}/sub`);
		expect<unknown>(r.exit).toBe(1);
		expect<unknown>(r.text).toContain("bad-field");
		expect<unknown>(fs.readFileSync(env.file, "utf8")).toBe(before);
	});

	test("a throw while resolving the directory is a refusal with exit 1 and nothing is written", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const scripted: TestSeam = {
			...env.seam,
			fs: {
				...env.seam.fs,
				async realPath() {
					throw new Error("permission denied");
				},
			},
		};
		const r = await allowDirectory(scripted, env.work);
		expect<unknown>(r.exit).toBe(1);
		expect<unknown>(fs.existsSync(env.file)).toBe(false);
	});

	test("a failure to write is the client's own: exit 3, the old file stays", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		writePolicy(env, policyOf([]));
		const before = fs.readFileSync(env.file, "utf8");
		const scripted: TestSeam = {
			...env.seam,
			fs: {
				...env.seam.fs,
				async writeTextAtomic() {
					throw new Error("disk full");
				},
			},
		};
		const r = await allowDirectory(scripted, env.work);
		expect<unknown>(r.exit).toBe(3);
		expect<unknown>(fs.readFileSync(env.file, "utf8")).toBe(before);
	});

	test("no home directory and no variable: exit 3 with the stated text", async () => {
		const { dir, work } = setup();
		const seam = testSeam(dir, { env: {}, homeDir: "", interactive: true });
		const r = await allowDirectory(seam, work);
		expect<unknown>(r).toEqual({
			text: "no home directory found; set AIMAILBOX_CONFIG_DIR and AIMAILBOX_DATA_DIR",
			exit: 3,
		});
	});

	test("for / the warning line comes first", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const r = await allowDirectory(env.seam, "/");
		expect<unknown>(r).toEqual({
			text: `${WARNING}\nrule added: / allow\neffective mode for /: allow`,
			exit: 0,
		});
	});

	test("for the home directory the warning line comes first; for another directory there is none", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const home = `${env.dir}/home`;
		const r = await allowDirectory(env.seam, home);
		expect<unknown>(r.text).toBe(
			`${WARNING}\nrule added: ${home} allow\neffective mode for ${home}: allow`,
		);
		const plain = await allowDirectory(env.seam, env.work);
		expect<unknown>(plain.text.startsWith("rule added:")).toBe(true);
		// the home directory counts through a link too
		fs.symlinkSync(home, `${env.dir}/homelink`);
		const viaLink = await allowDirectory(env.seam, `${env.dir}/homelink`);
		expect<unknown>(viaLink.text.startsWith(WARNING)).toBe(true);
	});

	test("every path printed goes through showPath", async () => {
		const env = setup();
		env.seam.setInteractive(true);
		const hostile = `${env.dir}/bad${String.fromCharCode(10)}name`;
		fs.mkdirSync(hostile);
		const r = await allowDirectory(env.seam, hostile);
		const shown = `"${env.dir}/bad${BS}u{a}name"`;
		expect<unknown>(r.text).toBe(
			`rule added: ${shown} allow\neffective mode for ${shown}: allow`,
		);
		expect<unknown>(r.text.includes(`${String.fromCharCode(10)}name`)).toBe(
			false,
		);
	});

	test("a refusal names the policy file through showPath", async () => {
		const dir = fs.mkdtempSync(path.join(root, "t-"));
		const odd = `${dir}/cfg${String.fromCharCode(10)}x`;
		const seam = testSeam(dir, {
			env: { AIMAILBOX_CONFIG_DIR: odd },
			interactive: true,
		});
		writeFile(`${odd}/policy.json`, "nope");
		const r = await allowDirectory(seam, dir);
		expect<unknown>(r.exit).toBe(1);
		expect<unknown>(r.text.includes(`${String.fromCharCode(10)}x`)).toBe(false);
	});
});

describe("showPolicy", () => {
	test("no file: the default, no rules, this directory and the veto", async () => {
		const env = setup();
		const r = await showPolicy(env.seam, place(env.work));
		expect<unknown>(r).toEqual({
			text: [
				`policy file: ${env.file}`,
				"default mode: deny; unattended post-read sends: no",
				"rules:",
				"(no rules)",
				`this directory ${env.work}: deny; veto: no`,
				"",
			].join("\n"),
			exit: 0,
		});
	});

	test("every rule in file order, the decision for this directory and veto yes", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf(
				[
					{ remote: "github.com/acme/rtk", mode: "confirm-each" },
					{ directory: env.dir, mode: "allow" },
					{
						directory: env.work,
						mode: "confirm-each",
						unattendedPostRead: false,
					},
				],
				{ unattendedPostRead: true, defaultMode: "confirm-each" },
			),
		);
		const call = {
			callDir: `${env.work}/sub`,
			workspaceDir: env.work,
			rawRemotes: [],
		};
		const r = await showPolicy(env.seam, call);
		expect<unknown>(r.exit).toBe(0);
		expect<unknown>(r.text).toBe(
			[
				`policy file: ${env.file}`,
				"default mode: confirm-each; unattended post-read sends: yes",
				"rules:",
				"remote github.com/acme/rtk: confirm-each",
				`directory ${env.dir}: allow`,
				`directory ${env.work}: confirm-each`,
				`this directory ${env.work}/sub: confirm-each; veto: no`,
				"",
			].join("\n"),
		);
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		const vetoed = await showPolicy(env.seam, call);
		expect<unknown>(vetoed.text).toContain(
			`this directory ${env.work}/sub: deny; veto: yes`,
		);
	});

	test("the rules are shown as stored, not as resolved", async () => {
		const env = setup();
		fs.symlinkSync(env.work, `${env.dir}/link`);
		writePolicy(
			env,
			policyOf([{ directory: `${env.dir}/link`, mode: "allow" }]),
		);
		const r = await showPolicy(env.seam, place(env.work));
		expect<unknown>(r.text).toContain(`directory ${env.dir}/link: allow`);
		expect<unknown>(r.text).toContain(
			`this directory ${env.work}: allow; veto: no`,
		);
	});

	test("a hostile directory name, in a rule or as the call directory, is shown through showPath", async () => {
		const env = setup();
		const nl = String.fromCharCode(10);
		writePolicy(env, policyOf([{ directory: `/x${nl}y`, mode: "allow" }]));
		const r = await showPolicy(env.seam, place(`/c${nl}qz`));
		expect<unknown>(r.text).toContain(`directory "/x${BS}u{a}y": allow`);
		expect<unknown>(r.text).toContain(
			`this directory "/c${BS}u{a}qz": deny; veto: no`,
		);
		expect<unknown>(r.text).not.toContain(`${nl}y`);
		expect<unknown>(r.text).not.toContain(`${nl}qz`);
	});

	test("a problem is named and the default applies", async () => {
		const env = setup();
		writeFile(env.file, "{");
		const r = await showPolicy(env.seam, place(env.work));
		expect<unknown>(r.text.split("\n")[0]).toBe(
			`policy file: ${env.file} (problem: not-json; the default applies)`,
		);
	});

	test("no home directory and no variable: exit 3 with the stated text", async () => {
		const { dir, work } = setup();
		const seam = testSeam(dir, { env: {}, homeDir: "" });
		const r = await showPolicy(seam, place(work));
		expect<unknown>(r).toEqual({
			text: "no home directory found; set AIMAILBOX_CONFIG_DIR and AIMAILBOX_DATA_DIR",
			exit: 3,
		});
	});
});

describe("wouldAllow", () => {
	test("no policy file: an allow rule for the place allows it", async () => {
		const env = setup();
		expect<unknown>(
			await wouldAllow(env.seam, [place(env.work)], env.work),
		).toBe(true);
	});

	test("a place outside the new rule that the default denies: false", async () => {
		const env = setup();
		expect<unknown>(
			await wouldAllow(
				env.seam,
				[place(`${env.work}/sub`), place(`${env.dir}/home`)],
				env.work,
			),
		).toBe(false);
	});

	test("a remote deny rule on a place's remotes: false", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([{ remote: "github.com/acme/rtk", mode: "deny" }]),
		);
		expect<unknown>(
			await wouldAllow(
				env.seam,
				[place(env.work, ["git@github.com:acme/rtk.git"])],
				env.work,
			),
		).toBe(false);
		expect<unknown>(
			await wouldAllow(env.seam, [place(env.work)], env.work),
		).toBe(true);
	});

	test("a stricter ancestor rule, confirm-each or deny: false", async () => {
		const env = setup();
		for (const mode of ["confirm-each", "deny"]) {
			writePolicy(env, policyOf([{ directory: env.dir, mode }]));
			expect<unknown>(
				await wouldAllow(env.seam, [place(env.work)], env.work),
			).toBe(false);
		}
	});

	test("an existing deny rule for the same place is replaced, as policy allow does: true", async () => {
		const env = setup();
		fs.symlinkSync(env.work, `${env.dir}/link`);
		writePolicy(
			env,
			policyOf([{ directory: `${env.dir}/link`, mode: "deny" }]),
		);
		expect<unknown>(
			await wouldAllow(env.seam, [place(env.work)], env.work),
		).toBe(true);
	});

	test("a vetoed place: false", async () => {
		const env = setup();
		fs.writeFileSync(`${env.work}/.aimailbox-veto`, "");
		expect<unknown>(
			await wouldAllow(env.seam, [place(env.work)], env.work),
		).toBe(false);
	});

	test("a policy file with a problem: false", async () => {
		const env = setup();
		writeFile(env.file, "{ not json");
		expect<unknown>(
			await wouldAllow(env.seam, [place(env.work)], env.work),
		).toBe(false);
	});
});

describe("countPolicyRules", () => {
	const two = [
		{ directory: "/work", mode: "allow" },
		{ remote: "github.com/acme/rtk", mode: "deny" },
	];

	test("no file: undefined", async () => {
		const env = setup();
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(undefined);
	});

	test("a valid policy with no rules: 0", async () => {
		const env = setup();
		writePolicy(env, policyOf([]));
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(0);
	});

	test("a valid policy with three rules: 3", async () => {
		const env = setup();
		writePolicy(
			env,
			policyOf([...two, { directory: "/other", mode: "confirm-each" }]),
		);
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(3);
	});

	test("not JSON: undefined", async () => {
		const env = setup();
		writeFile(env.file, "{ not json");
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(undefined);
	});

	test("JSON that readPolicy refuses: undefined", async () => {
		const env = setup();
		writePolicy(env, policyOf([{ directory: "relative", mode: "allow" }]));
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(undefined);
	});

	test("too long: undefined", async () => {
		const env = setup();
		writeFile(env.file, " ".repeat(LIMITS.policyFileBytes + 1));
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(undefined);
	});

	test("a directory at the path: undefined", async () => {
		const env = setup();
		fs.mkdirSync(env.file, { recursive: true });
		expect<unknown>(await countPolicyRules(env.seam, env.file)).toBe(undefined);
	});
});
