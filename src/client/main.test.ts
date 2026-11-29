import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NO_TERMINAL_SETUP } from "./setup.ts";

// `main.ts` and `realSeam` are the only code no other test runs: they are exempt from the discipline
// scan. These tests run the real entry point as a child process over a temporary home directory
// (test audit 2026-11-28, MG-2 and PP-1).

const MAIN = path.join(import.meta.dir, "main.ts");

let root = "";
let home = "";
let work = "";
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-main-")));
	home = path.join(root, "home");
	work = path.join(root, "work");
	fs.mkdirSync(home);
	fs.mkdirSync(work);
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

// Bun keeps its transpiler cache under HOME: with it off, a home directory the client leaves
// alone stays empty, and a test can say so
const NO_BUN_CACHE = { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" };

function run(
	args: string[],
	env: Record<string, string> = {},
): { status: number | null; stdout: string; stderr: string } {
	const done = spawnSync(process.execPath, ["run", MAIN, ...args], {
		cwd: work,
		// nothing of this machine's environment: the seam must read the one given here
		env: { PATH: process.env.PATH ?? "", HOME: home, ...env },
		input: "",
		encoding: "utf8",
		timeout: 20000,
	});
	return { status: done.status, stdout: done.stdout, stderr: done.stderr };
}

describe("the process entry over the real seam", () => {
	test("status: exit 0, the text on standard output only, built from this process's home, environment and working directory", () => {
		const done = run(["status"]);
		expect<unknown>(done.status).toBe(0);
		expect<unknown>(done.stderr).toBe("");
		const lines = done.stdout.split("\n");
		expect<unknown>(lines[0]).toBe(
			"aimailbox status (local only; not connected)",
		);
		expect<unknown>(lines).toContain(
			`store: ${path.join(home, ".local", "share", "aimailbox", "store.db")} (format 1)`,
		);
		expect<unknown>(lines).toContain(
			`this directory: ${work}; workspace: ${work}`,
		);
		expect<unknown>(done.stdout.endsWith("\n")).toBe(true);
	});

	test("the environment given to the process is the one the client reads (XDG_CONFIG_HOME moves the policy file)", () => {
		const config = path.join(root, "xdg-config");
		const done = run(["status"], { XDG_CONFIG_HOME: config });
		expect<unknown>(done.status).toBe(0);
		expect<unknown>(done.stdout.split("\n")).toContain(
			`policy: ${path.join(config, "aimailbox", "policy.json")} (default deny)`,
		);
	});

	test("bad arguments: exit 2, the usage text on standard output, nothing on standard error", () => {
		const done = run(["banana"]);
		expect<unknown>(done.status).toBe(2);
		expect<unknown>(done.stdout.startsWith("usage: aimailbox")).toBe(true);
		expect<unknown>(done.stderr).toBe("");
	});

	test("the client's own failure: exit 3, the one fixed line on standard error, nothing on standard output", () => {
		const blocker = path.join(root, "blocker");
		fs.writeFileSync(blocker, "not a directory");
		const done = run(["lookup", "npm/express"], {
			XDG_DATA_HOME: path.join(blocker, "sub"),
		});
		expect<unknown>(done.status).toBe(3);
		expect<unknown>(done.stdout).toBe("");
		expect<unknown>(done.stderr.startsWith("the store ")).toBe(true);
		expect<unknown>(done.stderr.endsWith("; nothing was changed.\n")).toBe(
			true,
		);
	});
	test("setup --dry-run: exit 0, the would-create lines for the state directory, the policy and the launcher, and the home directory is still empty", () => {
		const fresh = fs.mkdtempSync(path.join(root, "dry-"));
		const done = run(["setup", "--dry-run"], { HOME: fresh, ...NO_BUN_CACHE });
		expect<unknown>(done.status).toBe(0);
		expect<unknown>(done.stderr).toBe("");
		const lines = done.stdout.split("\n");
		expect<unknown>(lines).toContain(
			`state directory ${path.join(fresh, ".local", "share", "aimailbox")}: would create`,
		);
		expect<unknown>(lines).toContain(
			`policy ${path.join(fresh, ".config", "aimailbox", "policy.json")}: would create`,
		);
		expect<unknown>(lines).toContain(
			`launcher ${path.join(fresh, ".local", "bin", "aimailbox")}: would create`,
		);
		expect<unknown>(fs.readdirSync(fresh)).toEqual([]);
	});

	test("setup without --dry-run: no terminal, exit 1, the refusal on standard output, nothing is created", () => {
		const fresh = fs.mkdtempSync(path.join(root, "bare-"));
		const done = run(["setup"], { HOME: fresh, ...NO_BUN_CACHE });
		expect<unknown>(done.status).toBe(1);
		expect<unknown>(done.stdout).toBe(`${NO_TERMINAL_SETUP}\n`);
		expect<unknown>(done.stderr).toBe("");
		expect<unknown>(fs.readdirSync(fresh)).toEqual([]);
	});

	test("uninstall --harness none alone: exit 2 and the usage text, nothing is created", () => {
		const fresh = fs.mkdtempSync(path.join(root, "usage-"));
		const done = run(["uninstall", "--harness", "none"], {
			HOME: fresh,
			...NO_BUN_CACHE,
		});
		expect<unknown>(done.status).toBe(2);
		expect<unknown>(done.stdout.startsWith("usage: aimailbox")).toBe(true);
		expect<unknown>(
			done.stdout.includes(
				"  aimailbox uninstall [--harness claude|agy|all|none] [--policy] [--store] [--dry-run]",
			),
		).toBe(true);
		expect<unknown>(done.stderr).toBe("");
		expect<unknown>(fs.readdirSync(fresh)).toEqual([]);
	});
});
