import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import { canonicalRemote } from "../core/policy.ts";
import {
	policyCall,
	scanContext,
	UNPARSABLE_REMOTE,
	type Workspace,
	workspaceFacts,
} from "./context.ts";
import { isVetoed } from "./policy-file.ts";
import type { Seam } from "./seam.ts";
import { testSeam } from "./testing.ts";

type Recorded = { args: readonly string[]; cwd: string };

const ARGS = {
	topLevel: ["rev-parse", "--show-toplevel"],
	remotes: ["config", "--get-regexp", "^remote\\..*\\.url$"],
	branches: ["for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads"],
	originHead: ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
	current: ["branch", "--show-current"],
} as const;

let root = "";
let counter = 0;
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-ctx-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

function freshDir(name: string): string {
	counter += 1;
	const dir = path.join(root, `${name}-${counter}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

/** A git that answers by the first argument; a command with no answer fails. */
function scriptedGit(answers: Record<string, string | undefined>): {
	git: Seam["git"];
	calls: Recorded[];
} {
	const calls: Recorded[] = [];
	const git: Seam["git"] = async (args, cwd) => {
		calls.push({ args, cwd });
		const text = answers[args[0] ?? ""];
		return text === undefined
			? { ok: false, stdout: "" }
			: { ok: true, stdout: text };
	};
	return { git, calls };
}

const failingGit: Seam["git"] = async () => ({ ok: false, stdout: "" });

async function run(
	seam: Seam,
	cwd: string,
	...args: string[]
): Promise<string> {
	const result = await seam.git(args, cwd);
	expect<unknown>(result.ok).toBe(true);
	return result.stdout;
}

/** A real repository with one empty commit (unless `commit` is false). */
async function makeRepo(
	name: string,
	options: { branch?: string; commit?: boolean } = {},
): Promise<{ dir: string; seam: ReturnType<typeof testSeam> }> {
	const dir = freshDir(name);
	const seam = testSeam(root, { cwd: dir });
	await run(seam, dir, "init", "-q", "-b", options.branch ?? "main");
	if (options.commit !== false) {
		await run(
			seam,
			dir,
			"-c",
			"user.name=tester",
			"-c",
			"user.email=tester@example.invalid",
			"commit",
			"-q",
			"--allow-empty",
			"--no-gpg-sign",
			"-m",
			"first",
		);
	}
	return { dir, seam };
}

function workspace(overrides: Partial<Workspace> = {}): Workspace {
	return {
		callDir: "/work/app",
		workspaceDir: "/work/app",
		givenCallDir: "/work/app",
		givenWorkspaceDir: "/work/app",
		homeDir: "/home/u",
		remotes: [],
		rawRemotes: [],
		refusedRemotes: 0,
		branches: [],
		privatePackages: [],
		...overrides,
	};
}

describe("workspaceFacts: the working tree", () => {
	test("in a repository: workspaceDir is the top level, callDir the subdirectory called from", async () => {
		const { dir } = await makeRepo("tree");
		const sub = path.join(dir, "sub", "deep");
		fs.mkdirSync(sub, { recursive: true });
		const seam = testSeam(root, { cwd: sub });
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.workspaceDir).toBe(dir);
		expect<unknown>(ws.callDir).toBe(sub);
		expect<unknown>(ws.givenWorkspaceDir).toBe(dir);
		expect<unknown>(ws.givenCallDir).toBe(sub);
	});

	test("a call directory reached through a symbolic link: given and resolved differ", async () => {
		const { dir } = await makeRepo("linked");
		const sub = path.join(dir, "sub");
		fs.mkdirSync(sub);
		const link = path.join(freshDir("links"), "to-sub");
		fs.symlinkSync(sub, link);
		const ws = await workspaceFacts(testSeam(root, { cwd: link }));
		expect<unknown>(ws.givenCallDir).toBe(link);
		expect<unknown>(ws.callDir).toBe(sub);
		expect<unknown>(ws.workspaceDir).toBe(dir);
	});

	test("the top level that git prints is resolved: a top level reached through a symbolic link", async () => {
		const real = freshDir("real-top");
		const link = path.join(freshDir("links"), "top");
		fs.symlinkSync(real, link);
		const { git } = scriptedGit({ "rev-parse": `${link}\n` });
		const ws = await workspaceFacts(testSeam(root, { cwd: real, git }));
		expect<unknown>(ws.givenWorkspaceDir).toBe(link);
		expect<unknown>(ws.workspaceDir).toBe(real);
	});

	test("only the trailing line feed of the top level is trimmed", async () => {
		const dir = freshDir("space");
		const printed = `${dir}/gone dir `;
		const { git } = scriptedGit({ "rev-parse": `${printed}\n` });
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.givenWorkspaceDir).toBe(printed);
	});

	test("a directory that is not a repository: the workspace is the call directory, nothing else, no exception", async () => {
		const dir = freshDir("plain");
		const ws = await workspaceFacts(testSeam(root, { cwd: dir }));
		expect<unknown>(ws.workspaceDir).toBe(dir);
		expect<unknown>(ws.callDir).toBe(dir);
		expect<unknown>(ws.givenWorkspaceDir).toBe(dir);
		expect<unknown>(ws.givenCallDir).toBe(dir);
		expect<unknown>(ws.remotes).toEqual([]);
		expect<unknown>(ws.rawRemotes).toEqual([]);
		expect<unknown>(ws.refusedRemotes).toBe(0);
		expect<unknown>(ws.branches).toEqual([]);
	});

	test("git that fails: the workspace is the call directory, no remotes, no branches", async () => {
		const dir = freshDir("failing");
		const ws = await workspaceFacts(
			testSeam(root, { cwd: dir, git: failingGit }),
		);
		expect<unknown>(ws.workspaceDir).toBe(dir);
		expect<unknown>(ws.givenWorkspaceDir).toBe(dir);
		expect<unknown>(ws.remotes).toEqual([]);
		expect<unknown>(ws.branches).toEqual([]);
		expect<unknown>(ws.privatePackages).toEqual([]);
	});

	test("git that throws: no exception, the same answer as a failing git", async () => {
		const dir = freshDir("throwing");
		const git: Seam["git"] = async () => {
			throw new Error("boom");
		};
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.workspaceDir).toBe(dir);
		expect<unknown>(ws.remotes).toEqual([]);
	});

	test("git that throws after the top level succeeded: no exception, the facts degrade", async () => {
		const dir = freshDir("throw-later");
		const git: Seam["git"] = async (args) => {
			if (args[0] === "rev-parse") return { ok: true, stdout: `${dir}\n` };
			if (args[0] === "for-each-ref") return { ok: true, stdout: "feature\n" };
			throw new Error("boom");
		};
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.workspaceDir).toBe(dir);
		expect<unknown>(ws.remotes).toEqual([]);
		expect<unknown>(ws.rawRemotes).toEqual([]);
		// the command that answered still counts
		expect<unknown>(ws.branches).toEqual(["feature"]);
	});

	test("a failed top-level command is the only git command that runs", async () => {
		const dir = freshDir("one-call");
		const { git, calls } = scriptedGit({
			config: "remote.origin.url git@github.com:me/repo.git\n",
			"for-each-ref": "feature\n",
			branch: "feature\n",
		});
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(calls).toEqual([{ args: ARGS.topLevel, cwd: dir }]);
		expect<unknown>(ws.remotes).toEqual([]);
		expect<unknown>(ws.branches).toEqual([]);
	});

	test("the five git commands, each with the call directory; the top level first, the other four together", async () => {
		const dir = freshDir("five");
		const calls: Recorded[] = [];
		let started = 0;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const git: Seam["git"] = async (args, cwd) => {
			calls.push({ args, cwd });
			if (args[0] === "rev-parse") return { ok: true, stdout: `${dir}\n` };
			started += 1;
			// resolves only when all four have started: a sequential caller never gets here
			if (started === 4) release();
			await gate;
			return { ok: true, stdout: "" };
		};
		await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(calls[0]).toEqual({ args: ARGS.topLevel, cwd: dir });
		expect<unknown>(calls.length).toBe(5);
		expect<unknown>(calls.slice(1).map((call) => call.args)).toEqual([
			ARGS.remotes,
			ARGS.branches,
			ARGS.originHead,
			ARGS.current,
		]);
		expect<unknown>(calls.slice(1).every((call) => call.cwd === dir)).toBe(
			true,
		);
	});
});

describe("workspaceFacts: git failing, the working tree is found by its .git entry", () => {
	function nested(): { top: string; sub: string } {
		const top = freshDir("walk");
		const sub = path.join(top, "sub", "deep");
		fs.mkdirSync(sub, { recursive: true });
		return { top, sub };
	}

	test("a .git directory in an ancestor makes that ancestor the workspace", async () => {
		const { top, sub } = nested();
		fs.mkdirSync(path.join(top, ".git"));
		const ws = await workspaceFacts(
			testSeam(root, { cwd: sub, git: failingGit }),
		);
		expect<unknown>(ws.workspaceDir).toBe(top);
		expect<unknown>(ws.givenWorkspaceDir).toBe(top);
		expect<unknown>(ws.callDir).toBe(sub);
		expect<unknown>(ws.givenCallDir).toBe(sub);
		// without git there are no remotes and no branches
		expect<unknown>(ws.remotes).toEqual([]);
		expect<unknown>(ws.rawRemotes).toEqual([]);
		expect<unknown>(ws.branches).toEqual([]);
	});

	test("a .git file (a worktree) counts too", async () => {
		const { top, sub } = nested();
		fs.writeFileSync(
			path.join(top, ".git"),
			"gitdir: /elsewhere/.git/worktrees/x\n",
		);
		const ws = await workspaceFacts(
			testSeam(root, { cwd: sub, git: failingGit }),
		);
		expect<unknown>(ws.workspaceDir).toBe(top);
	});

	test("the nearest ancestor wins", async () => {
		const { top, sub } = nested();
		fs.mkdirSync(path.join(top, ".git"));
		fs.mkdirSync(path.join(top, "sub", ".git"));
		const ws = await workspaceFacts(
			testSeam(root, { cwd: sub, git: failingGit }),
		);
		expect<unknown>(ws.workspaceDir).toBe(path.join(top, "sub"));
	});

	test("the call directory itself holding .git is the workspace", async () => {
		const { sub } = nested();
		fs.mkdirSync(path.join(sub, ".git"));
		const ws = await workspaceFacts(
			testSeam(root, { cwd: sub, git: failingGit }),
		);
		expect<unknown>(ws.workspaceDir).toBe(sub);
	});

	test("no .git anywhere keeps the call directory", async () => {
		const { sub } = nested();
		const ws = await workspaceFacts(
			testSeam(root, { cwd: sub, git: failingGit }),
		);
		expect<unknown>(ws.workspaceDir).toBe(sub);
		expect<unknown>(ws.givenWorkspaceDir).toBe(sub);
	});

	test("an ancestor reached through a symbolic link is resolved; the given form is the path as built", async () => {
		const { top, sub } = nested();
		fs.mkdirSync(path.join(top, ".git"));
		const link = path.join(freshDir("walk-links"), "top");
		fs.symlinkSync(top, link);
		const linkedSub = path.join(link, "sub", "deep");
		// the call directory is resolved first, so the walk runs over the real path
		const ws = await workspaceFacts(
			testSeam(root, { cwd: linkedSub, git: failingGit }),
		);
		expect<unknown>(ws.callDir).toBe(sub);
		expect<unknown>(ws.workspaceDir).toBe(top);
		expect<unknown>(ws.givenWorkspaceDir).toBe(top);
	});

	test("a probe that throws does not crash and does not match", async () => {
		const { top, sub } = nested();
		fs.mkdirSync(path.join(top, ".git"));
		fs.mkdirSync(path.join(sub, ".git"));
		const inner = testSeam(root, { cwd: sub, git: failingGit });
		const probed: string[] = [];
		const seam: Seam = {
			...inner,
			fs: {
				...inner.fs,
				async exists(file) {
					probed.push(file);
					if (file === path.join(sub, ".git")) throw new Error("EACCES");
					return inner.fs.exists(file);
				},
			},
		};
		const ws = await workspaceFacts(seam);
		expect<unknown>(probed.includes(path.join(sub, ".git"))).toBe(true);
		expect<unknown>(ws.workspaceDir).toBe(top);

		const throwing: Seam = {
			...inner,
			fs: {
				...inner.fs,
				async exists() {
					throw new Error("EIO");
				},
			},
		};
		const none = await workspaceFacts(throwing);
		expect<unknown>(none.workspaceDir).toBe(sub);
	});

	test("isVetoed sees a veto at the top of the working tree from a subdirectory", async () => {
		const { top, sub } = nested();
		fs.mkdirSync(path.join(top, ".git"));
		fs.writeFileSync(path.join(top, ".aimailbox-veto"), "");
		const seam = testSeam(root, { cwd: sub, git: failingGit });
		expect<unknown>(await isVetoed(seam, await workspaceFacts(seam))).toBe(
			true,
		);
	});
});

describe("workspaceFacts: remotes", () => {
	test("two spellings of one remote give one canonical entry; the raw remotes are as git printed them", async () => {
		const { dir, seam } = await makeRepo("remotes");
		await run(
			seam,
			dir,
			"remote",
			"add",
			"origin",
			"git@github.com:me/repo.git",
		);
		await run(
			seam,
			dir,
			"remote",
			"add",
			"mirror",
			"https://GitHub.com/me/repo",
		);
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.remotes).toEqual(["github.com/me/repo"]);
		expect<unknown>(ws.rawRemotes).toEqual([
			"git@github.com:me/repo.git",
			"https://GitHub.com/me/repo",
		]);
		expect<unknown>(ws.refusedRemotes).toBe(0);
	});

	test("a second remote of another host gives two entries", async () => {
		const { dir, seam } = await makeRepo("two-hosts");
		await run(
			seam,
			dir,
			"remote",
			"add",
			"origin",
			"git@github.com:me/repo.git",
		);
		await run(
			seam,
			dir,
			"remote",
			"add",
			"lab",
			"https://gitlab.com/team/repo.git",
		);
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.remotes).toEqual([
			"github.com/me/repo",
			"gitlab.com/team/repo",
		]);
	});

	test("an unparsable remote is dropped and counted", async () => {
		const { dir, seam } = await makeRepo("refused");
		await run(
			seam,
			dir,
			"remote",
			"add",
			"origin",
			"git@github.com:me/repo.git",
		);
		await run(seam, dir, "config", "remote.odd.url", "::");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.remotes).toEqual(["github.com/me/repo"]);
		expect<unknown>(ws.refusedRemotes).toBe(1);
		expect<unknown>(ws.rawRemotes).toEqual([
			"git@github.com:me/repo.git",
			"::",
		]);
	});

	test("a repository with no remote has none", async () => {
		const { seam } = await makeRepo("no-remote");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.remotes).toEqual([]);
		expect<unknown>(ws.rawRemotes).toEqual([]);
		expect<unknown>(ws.refusedRemotes).toBe(0);
	});

	test("a remote name with a space keeps its url, as git printed it", async () => {
		const dir = freshDir("space-remote");
		const { git } = scriptedGit({
			"rev-parse": `${dir}\n`,
			config: "remote.a b.url git@github.com:me/repo.git\n",
		});
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.rawRemotes).toEqual(["git@github.com:me/repo.git"]);
		expect<unknown>(ws.remotes).toEqual(["github.com/me/repo"]);
	});

	test("a real repository with a remote name that has a space", async () => {
		const { dir, seam } = await makeRepo("space-real");
		await run(
			seam,
			dir,
			"config",
			"remote.a b.url",
			"git@github.com:me/repo.git",
		);
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.rawRemotes).toEqual(["git@github.com:me/repo.git"]);
		expect<unknown>(ws.remotes).toEqual(["github.com/me/repo"]);
	});

	test("a url with spaces keeps them: only the first space after the key splits", async () => {
		const dir = freshDir("space-url");
		const { git } = scriptedGit({
			"rev-parse": `${dir}\n`,
			config: "remote.x.url /path with space/repo\n",
		});
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.rawRemotes).toEqual(["/path with space/repo"]);
		expect<unknown>(ws.refusedRemotes).toBe(1);
	});

	test("a printed line that is not a remote url, or has no value, is ignored", async () => {
		const dir = freshDir("odd-lines");
		const { git } = scriptedGit({
			"rev-parse": `${dir}\n`,
			config: [
				"remote.origin.url git@github.com:me/repo.git",
				"remote.empty.url",
				"core.editor vim",
				"",
			].join("\n"),
		});
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.rawRemotes).toEqual(["git@github.com:me/repo.git"]);
		expect<unknown>(ws.remotes).toEqual(["github.com/me/repo"]);
	});
});

describe("workspaceFacts: branches", () => {
	test("every local branch except main, master and the branch origin/HEAD points at", async () => {
		const { dir, seam } = await makeRepo("branches");
		for (const name of ["master", "develop", "feature/a", "release"]) {
			await run(seam, dir, "branch", name);
		}
		await run(seam, dir, "update-ref", "refs/remotes/origin/develop", "HEAD");
		await run(
			seam,
			dir,
			"symbolic-ref",
			"refs/remotes/origin/HEAD",
			"refs/remotes/origin/develop",
		);
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["feature/a", "release"]);
	});

	test("origin/HEAD pointing at a branch with a slash strips only the remote prefix", async () => {
		const { dir, seam } = await makeRepo("slash-default");
		await run(seam, dir, "branch", "trunk/main");
		await run(seam, dir, "branch", "other");
		await run(
			seam,
			dir,
			"update-ref",
			"refs/remotes/origin/trunk/main",
			"HEAD",
		);
		await run(
			seam,
			dir,
			"symbolic-ref",
			"refs/remotes/origin/HEAD",
			"refs/remotes/origin/trunk/main",
		);
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["other"]);
	});

	test("a tag with the name of a branch does not hide the branch", async () => {
		const { dir, seam } = await makeRepo("tag-branch");
		await run(seam, dir, "branch", "v1");
		await run(seam, dir, "tag", "v1");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["v1"]);
	});

	test("a tag named main does not make the main branch look private", async () => {
		const { dir, seam } = await makeRepo("tag-main");
		await run(seam, dir, "branch", "other");
		await run(seam, dir, "tag", "main");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["other"]);
	});

	test("a tag named like origin/develop does not hide the default branch: remotes/origin/ is stripped too", async () => {
		const { dir, seam } = await makeRepo("tag-origin");
		await run(seam, dir, "branch", "develop");
		await run(seam, dir, "branch", "other");
		await run(seam, dir, "update-ref", "refs/remotes/origin/develop", "HEAD");
		await run(
			seam,
			dir,
			"symbolic-ref",
			"refs/remotes/origin/HEAD",
			"refs/remotes/origin/develop",
		);
		await run(seam, dir, "tag", "origin/develop");
		// real git prints the ambiguous short name with its prefix
		expect<unknown>((await seam.git(ARGS.originHead, dir)).stdout.trim()).toBe(
			"remotes/origin/develop",
		);
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["other"]);
	});

	test("without origin/HEAD every branch except main and master is listed", async () => {
		const { dir, seam } = await makeRepo("no-origin-head");
		await run(seam, dir, "branch", "develop");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["develop"]);
	});

	test("the current branch counts when it is not a default one", async () => {
		const { dir, seam } = await makeRepo("current");
		await run(seam, dir, "checkout", "-q", "-b", "wip/secret-project");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["wip/secret-project"]);
	});

	test("the current branch is left out when it is main", async () => {
		const { seam } = await makeRepo("current-main");
		expect<unknown>((await workspaceFacts(seam)).branches).toEqual([]);
	});

	test("a current branch with no commit yet is still listed", async () => {
		const { seam } = await makeRepo("unborn", {
			branch: "topic-x",
			commit: false,
		});
		expect<unknown>((await workspaceFacts(seam)).branches).toEqual(["topic-x"]);
	});

	test("a detached head gives no current branch and no exception", async () => {
		const { dir, seam } = await makeRepo("detached");
		await run(seam, dir, "branch", "feature");
		await run(seam, dir, "checkout", "-q", "--detach");
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.branches).toEqual(["feature"]);
	});

	test("a scripted current branch that is a default one, or blank, adds nothing", async () => {
		const dir = freshDir("script-current");
		const make = (current: string) =>
			scriptedGit({
				"rev-parse": `${dir}\n`,
				"for-each-ref": "main\nfeature\n",
				"symbolic-ref": "origin/main\n",
				branch: current,
			}).git;
		for (const current of ["main\n", "\n", ""]) {
			const ws = await workspaceFacts(
				testSeam(root, { cwd: dir, git: make(current) }),
			);
			expect<unknown>(ws.branches).toEqual(["feature"]);
		}
	});
});

describe("workspaceFacts: the home directory", () => {
	test("homeDir is the resolved home directory", async () => {
		const realHome = freshDir("real-home");
		const link = path.join(freshDir("links"), "home");
		fs.symlinkSync(realHome, link);
		const ws = await workspaceFacts(
			testSeam(root, { cwd: freshDir("c"), homeDir: link, git: failingGit }),
		);
		expect<unknown>(ws.homeDir).toBe(realHome);
	});

	test("an empty home directory stays empty, it is not turned into the working directory", async () => {
		const ws = await workspaceFacts(
			testSeam(root, { cwd: freshDir("c"), homeDir: "", git: failingGit }),
		);
		expect<unknown>(ws.homeDir).toBe("");
		expect<unknown>(
			scanContext(testSeam(root, { homeDir: "" }), ws).homeDirs,
		).toEqual([]);
	});

	test("a real path that cannot be read falls back to the given path, with no exception", async () => {
		const dir = freshDir("unreadable");
		const base = testSeam(root, { cwd: dir, git: failingGit });
		const seam: Seam = {
			...base,
			fs: {
				...base.fs,
				realPath: async () => {
					throw new Error("EACCES");
				},
			},
		};
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.callDir).toBe(dir);
		expect<unknown>(ws.homeDir).toBe(base.os.homeDir());
	});
});

describe("workspaceFacts: private package names", () => {
	async function factsWith(
		files: Record<string, string | Buffer>,
		options: { subdir?: boolean } = {},
	): Promise<Workspace> {
		const dir = freshDir("pkg");
		for (const [name, body] of Object.entries(files)) {
			fs.writeFileSync(path.join(dir, name), body);
		}
		const cwd = options.subdir === true ? path.join(dir, "sub") : dir;
		if (options.subdir === true) fs.mkdirSync(cwd);
		const { git } = scriptedGit({ "rev-parse": `${dir}\n` });
		return workspaceFacts(testSeam(root, { cwd, git }));
	}

	test("package.json with private true gives its name", async () => {
		const ws = await factsWith({
			"package.json": JSON.stringify({ name: "acme-internal", private: true }),
		});
		expect<unknown>(ws.privatePackages).toEqual(["acme-internal"]);
	});

	test("package.json that is not private, or private as a string, or has no name, gives none", async () => {
		for (const body of [
			{ name: "pub", private: false },
			{ name: "pub" },
			{ name: "pub", private: "true" },
			{ private: true },
			{ name: 7, private: true },
			{ name: "", private: true },
		]) {
			const ws = await factsWith({ "package.json": JSON.stringify(body) });
			expect<unknown>(ws.privatePackages).toEqual([]);
		}
	});

	test("package.json that is not JSON, or not an object, gives none and no exception", async () => {
		for (const body of ["{ not json", "[1,2]", "null", '"text"', ""]) {
			const ws = await factsWith({ "package.json": body });
			expect<unknown>(ws.privatePackages).toEqual([]);
		}
	});

	test("package.json that is a directory gives none and no exception", async () => {
		const dir = freshDir("pkg-dir");
		fs.mkdirSync(path.join(dir, "package.json"));
		fs.mkdirSync(path.join(dir, "Cargo.toml"));
		const { git } = scriptedGit({ "rev-parse": `${dir}\n` });
		const ws = await workspaceFacts(testSeam(root, { cwd: dir, git }));
		expect<unknown>(ws.privatePackages).toEqual([]);
	});

	test("an over-long package.json gives none, even though its content would qualify", async () => {
		const head = Buffer.from('{"name":"big-private","private":true}');
		const padded = Buffer.concat([
			head,
			Buffer.alloc(LIMITS.lockFileBytes + 1 - head.length, 0x20),
		]);
		const ws = await factsWith({ "package.json": padded });
		expect<unknown>(ws.privatePackages).toEqual([]);
	});

	test("both files are read through readText with the lock-file cap", async () => {
		const dir = freshDir("pkg-spy");
		const base = testSeam(root, { cwd: dir, git: failingGit });
		const reads: { path: string; max: number }[] = [];
		const seam: Seam = {
			...base,
			fs: {
				...base.fs,
				readText: async (file, max) => {
					reads.push({ path: file, max });
					return undefined;
				},
			},
		};
		await workspaceFacts(seam);
		expect<unknown>(reads).toEqual([
			{ path: `${dir}/package.json`, max: LIMITS.lockFileBytes },
			{ path: `${dir}/Cargo.toml`, max: LIMITS.lockFileBytes },
		]);
	});

	test("a read that throws gives none for that file and the other file still counts", async () => {
		const dir = freshDir("pkg-throw");
		fs.writeFileSync(
			path.join(dir, "Cargo.toml"),
			'[package]\nname = "crate-x"\npublish = false\n',
		);
		const base = testSeam(root, { cwd: dir, git: failingGit });
		const seam: Seam = {
			...base,
			fs: {
				...base.fs,
				readText: async (file, max) => {
					if (file.endsWith("package.json"))
						throw new Error("not a regular file");
					return base.fs.readText(file, max);
				},
			},
		};
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.privatePackages).toEqual(["crate-x"]);
	});

	test("Cargo.toml with publish = false gives the [package] name", async () => {
		const ws = await factsWith({
			"Cargo.toml":
				'[package]\nname = "crate-x"\nversion = "0.1.0"\npublish = false\n\n[dependencies]\nserde = "1"\n',
		});
		expect<unknown>(ws.privatePackages).toEqual(["crate-x"]);
	});

	test("Cargo.toml tolerates spacing, comments, single quotes, CRLF and a header comment", async () => {
		const ws = await factsWith({
			"Cargo.toml":
				"[package] # the crate\r\n  name='crate-y'  # my name\r\n  publish   =   false # private\r\n",
		});
		expect<unknown>(ws.privatePackages).toEqual(["crate-y"]);
	});

	test("Cargo.toml with publish = true, a registry list or no publish key gives none", async () => {
		for (const publish of [
			"publish = true\n",
			'publish = ["internal"]\n',
			"",
		]) {
			const ws = await factsWith({
				"Cargo.toml": `[package]\nname = "crate-z"\n${publish}`,
			});
			expect<unknown>(ws.privatePackages).toEqual([]);
		}
	});

	test("Cargo.toml: name and publish must both sit inside the [package] table", async () => {
		const outside = await factsWith({
			"Cargo.toml":
				'[package]\nname = "crate-w"\n\n[workspace.metadata]\npublish = false\n',
		});
		expect<unknown>(outside.privatePackages).toEqual([]);
		const wrongName = await factsWith({
			"Cargo.toml":
				'[package]\npublish = false\n\n[dependencies.thing]\nname = "other"\n',
		});
		expect<unknown>(wrongName.privatePackages).toEqual([]);
		const noTable = await factsWith({
			"Cargo.toml": 'name = "crate-v"\npublish = false\n',
		});
		expect<unknown>(noTable.privatePackages).toEqual([]);
	});

	test("Cargo.toml: an array-of-tables header ends the [package] table", async () => {
		const ws = await factsWith({
			"Cargo.toml": '[package]\nname = "crate-u"\n\n[[bin]]\npublish = false\n',
		});
		expect<unknown>(ws.privatePackages).toEqual([]);
	});

	test("Cargo.toml: a name after publish inside the table counts", async () => {
		const ws = await factsWith({
			"Cargo.toml": '[package]\npublish = false\nname = "late-name"\n',
		});
		expect<unknown>(ws.privatePackages).toEqual(["late-name"]);
	});

	test("both files give both names once each", async () => {
		const ws = await factsWith({
			"package.json": JSON.stringify({ name: "same", private: true }),
			"Cargo.toml": '[package]\nname = "same"\npublish = false\n',
		});
		expect<unknown>(ws.privatePackages).toEqual(["same"]);
		const two = await factsWith({
			"package.json": JSON.stringify({ name: "js-side", private: true }),
			"Cargo.toml": '[package]\nname = "rs-side"\npublish = false\n',
		});
		expect<unknown>(two.privatePackages).toEqual(["js-side", "rs-side"]);
	});

	test("files are read from the workspace directory only, not the call directory", async () => {
		const dir = freshDir("pkg-root");
		fs.mkdirSync(path.join(dir, "sub"));
		fs.writeFileSync(
			path.join(dir, "sub", "package.json"),
			JSON.stringify({ name: "in-sub", private: true }),
		);
		const { git } = scriptedGit({ "rev-parse": `${dir}\n` });
		const ws = await workspaceFacts(
			testSeam(root, { cwd: path.join(dir, "sub"), git }),
		);
		expect<unknown>(ws.workspaceDir).toBe(dir);
		expect<unknown>(ws.privatePackages).toEqual([]);
		fs.writeFileSync(
			path.join(dir, "package.json"),
			JSON.stringify({ name: "in-root", private: true }),
		);
		const again = await workspaceFacts(
			testSeam(root, { cwd: path.join(dir, "sub"), git }),
		);
		expect<unknown>(again.privatePackages).toEqual(["in-root"]);
	});
});

describe("scanContext", () => {
	test("homeDirs: the home directory as given and as resolved, once when they are equal", () => {
		const seam = testSeam(root, { homeDir: "/home/link" });
		expect<unknown>(
			scanContext(seam, workspace({ homeDir: "/data/home/real" })).homeDirs,
		).toEqual(["/home/link", "/data/home/real"]);
		expect<unknown>(
			scanContext(seam, workspace({ homeDir: "/home/link" })).homeDirs,
		).toEqual(["/home/link"]);
	});

	test("homeDirs end to end: a symbolic-linked home gives both forms", async () => {
		const realHome = freshDir("e2e-home");
		const link = path.join(freshDir("links"), "home");
		fs.symlinkSync(realHome, link);
		const seam = testSeam(root, {
			cwd: freshDir("c"),
			homeDir: link,
			git: failingGit,
		});
		const ctx = scanContext(seam, await workspaceFacts(seam));
		expect<unknown>(ctx.homeDirs).toEqual([link, realHome]);
	});

	test("workDirs: the given and resolved call and workspace directories, each once", () => {
		const seam = testSeam(root);
		const ctx = scanContext(
			seam,
			workspace({
				givenCallDir: "/link/app/sub",
				callDir: "/real/app/sub",
				givenWorkspaceDir: "/link/app",
				workspaceDir: "/real/app",
			}),
		);
		expect<unknown>(ctx.workDirs).toEqual([
			"/link/app/sub",
			"/real/app/sub",
			"/link/app",
			"/real/app",
		]);
		const same = scanContext(seam, workspace());
		expect<unknown>(same.workDirs).toEqual(["/work/app"]);
	});

	test("workDirs end to end: symbolic links give both forms of both directories", async () => {
		const { dir } = await makeRepo("e2e-work");
		const sub = path.join(dir, "sub");
		fs.mkdirSync(sub);
		const link = path.join(freshDir("links"), "to-sub");
		fs.symlinkSync(sub, link);
		const seam = testSeam(root, { cwd: link });
		const ctx = scanContext(seam, await workspaceFacts(seam));
		expect<unknown>(ctx.workDirs).toEqual([link, sub, dir]);
	});

	test("workDirs never holds /: a call from / gives an empty list", async () => {
		const seam = testSeam(root, { cwd: "/", git: failingGit });
		const ws = await workspaceFacts(seam);
		expect<unknown>(ws.callDir).toBe("/");
		expect<unknown>(scanContext(seam, ws).workDirs).toEqual([]);
		const rooted = scanContext(
			testSeam(root),
			workspace({
				givenCallDir: "/",
				callDir: "/",
				givenWorkspaceDir: "/",
				workspaceDir: "/",
			}),
		);
		expect<unknown>(rooted.workDirs).toEqual([]);
	});

	test("workDirs: a call from / keeps a workspace that is not /", () => {
		const ctx = scanContext(
			testSeam(root),
			workspace({
				givenCallDir: "/",
				callDir: "/",
				givenWorkspaceDir: "/w",
				workspaceDir: "/w",
			}),
		);
		expect<unknown>(ctx.workDirs).toEqual(["/w"]);
	});

	test("userNames: the operating-system user, USER and LOGNAME when set, once each", () => {
		const both = testSeam(root, {
			userName: "osuser",
			env: { USER: "envuser", LOGNAME: "loguser" },
		});
		expect<unknown>(scanContext(both, workspace()).userNames).toEqual([
			"osuser",
			"envuser",
			"loguser",
		]);
		const same = testSeam(root, {
			userName: "same",
			env: { USER: "same", LOGNAME: "same" },
		});
		expect<unknown>(scanContext(same, workspace()).userNames).toEqual(["same"]);
		const unset = testSeam(root, {
			userName: "osuser",
			env: { USER: undefined, LOGNAME: "" },
		});
		expect<unknown>(scanContext(unset, workspace()).userNames).toEqual([
			"osuser",
		]);
	});

	test("hostNames: the host name and every local address", () => {
		const seam = testSeam(root, {
			hostName: "box7",
			addresses: ["192.0.2.7", "fe80::1"],
		});
		expect<unknown>(scanContext(seam, workspace()).hostNames).toEqual([
			"box7",
			"192.0.2.7",
			"fe80::1",
		]);
	});

	test("privateRemotes, nonDefaultBranches and privatePackageNames come from the workspace", () => {
		const ctx = scanContext(
			testSeam(root),
			workspace({
				remotes: ["github.com/me/repo", "gitlab.com/a/b"],
				branches: ["feature/a"],
				privatePackages: ["acme-internal"],
			}),
		);
		expect<unknown>(ctx.privateRemotes).toEqual([
			"github.com/me/repo",
			"gitlab.com/a/b",
		]);
		expect<unknown>(ctx.nonDefaultBranches).toEqual(["feature/a"]);
		expect<unknown>(ctx.privatePackageNames).toEqual(["acme-internal"]);
	});

	test("env: every pair with a defined value", () => {
		const seam = testSeam(root, {
			env: { A: "1", B: undefined, C: "", D: "x y" },
		});
		expect<unknown>(scanContext(seam, workspace()).env).toEqual([
			{ name: "A", value: "1" },
			{ name: "C", value: "" },
			{ name: "D", value: "x y" },
		]);
	});
});

describe("policyCall", () => {
	test("the directory is the resolved call directory, the remotes are the raw ones, the veto is passed through", () => {
		const ws = workspace({
			callDir: "/real/app/sub",
			givenCallDir: "/link/sub",
			workspaceDir: "/real/app",
			remotes: ["github.com/me/repo"],
			rawRemotes: ["git@github.com:me/repo.git"],
		});
		expect<unknown>(policyCall(ws, false)).toEqual({
			directory: "/real/app/sub",
			remotes: ["git@github.com:me/repo.git"],
			vetoed: false,
		});
		expect<unknown>(policyCall(ws, true).vetoed).toBe(true);
	});
});

describe("UNPARSABLE_REMOTE", () => {
	test("is a value canonicalRemote refuses, so it never matches a remote rule", () => {
		expect<unknown>(canonicalRemote(UNPARSABLE_REMOTE)).toBeUndefined();
	});
});
