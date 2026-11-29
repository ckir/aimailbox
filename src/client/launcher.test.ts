import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	bunVersionOk,
	isOwnLauncher,
	LAUNCHER_MARKER,
	launcherText,
	MIN_BUN_VERSION,
} from "./launcher.ts";
import type { Runtime } from "./seam.ts";

const runtime = (bunPath: string, entryPath: string): Runtime => ({
	bunPath,
	entryPath,
	bunVersion: "1.4.4",
});

const GUARD =
	"aimailbox: the checkout or bun is gone; run setup again with bun run src/client/main.ts setup from the checkout\n";

const MAIN = path.resolve(import.meta.dir, "main.ts");

let root = "";
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-lau-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/** The text of a launcher that must exist. */
function textOf(rt: Runtime): string {
	const text = launcherText(rt);
	if (text === undefined) throw new Error("no launcher text");
	return text;
}

describe("the constants", () => {
	test("the least Bun version and the marker line", () => {
		expect<unknown>(MIN_BUN_VERSION).toBe("1.4.4");
		expect<unknown>(LAUNCHER_MARKER).toBe(
			"# aimailbox: managed by `aimailbox setup` (launcher format 1); edits are overwritten and `aimailbox uninstall` deletes this file",
		);
	});
});

describe("launcherText", () => {
	test("the exact text for plain paths", () => {
		const text = launcherText(
			runtime("/opt/bun/bin/bun", "/work/aimailbox/src/client/main.ts"),
		);
		expect<unknown>(text).toBe(
			[
				"#!/bin/sh",
				LAUNCHER_MARKER,
				"if [ ! -f /work/aimailbox/src/client/main.ts ] || [ ! -x /opt/bun/bin/bun ]; then",
				`  echo 'aimailbox: the checkout or bun is gone; run setup again with bun run src/client/main.ts setup from the checkout' >&2`,
				"  exit 3",
				"fi",
				'exec /opt/bun/bin/bun --no-env-file --config=/dev/null --tsconfig-override=/work/aimailbox/tsconfig.json run /work/aimailbox/src/client/main.ts "$@"',
				"",
			].join("\n"),
		);
	});

	test("ends with exactly one line feed", () => {
		const text = textOf(runtime("/b/bun", "/c/src/client/main.ts"));
		expect<unknown>(text.endsWith('"$@"\n')).toBe(true);
		expect<unknown>(text.endsWith("\n\n")).toBe(false);
	});

	test("a checkout directly below the root has the tsconfig at the root", () => {
		const text = textOf(runtime("/b/bun", "/src/client/main.ts"));
		expect<unknown>(
			text.includes("--tsconfig-override=/tsconfig.json run "),
		).toBe(true);
	});

	test("a path with a space and one with a quote come out quoted, and sh accepts the file", () => {
		const rt = runtime("/opt/my bun/bun", "/work/a b'c/src/client/main.ts");
		const text = textOf(rt);
		expect<unknown>(text.includes("'/opt/my bun/bun'")).toBe(true);
		expect<unknown>(text.includes("'/work/a b'\\''c/src/client/main.ts'")).toBe(
			true,
		);
		expect<unknown>(text.includes("'/work/a b'\\''c/tsconfig.json'")).toBe(
			true,
		);
		const file = path.join(root, "syntax.sh");
		fs.writeFileSync(file, text);
		const checked = spawnSync("sh", ["-n", file], { encoding: "utf8" });
		expect<unknown>(checked.stderr).toBe("");
		expect<unknown>(checked.status).toBe(0);
	});

	test("a path that cannot be quoted gives undefined", () => {
		expect<unknown>(
			launcherText(runtime("/b/bun", "/w/caf\u00e9/src/client/main.ts")),
		).toBe(undefined);
		expect<unknown>(
			launcherText(runtime("/b/b\nun", "/w/c/src/client/main.ts")),
		).toBe(undefined);
		expect<unknown>(
			launcherText(runtime("/b/b\u00fcn", "/w/c/src/client/main.ts")),
		).toBe(undefined);
		expect<unknown>(
			launcherText(runtime("/b/bun", "/w/c\nd/src/client/main.ts")),
		).toBe(undefined);
	});

	test("an entry path that does not end in /src/client/main.ts gives undefined", () => {
		expect<unknown>(launcherText(runtime("/b/bun", "/w/c/main.ts"))).toBe(
			undefined,
		);
		expect<unknown>(
			launcherText(runtime("/b/bun", "/w/c/src/client/other.ts")),
		).toBe(undefined);
		expect<unknown>(launcherText(runtime("/b/bun", "src/client/main.ts"))).toBe(
			undefined,
		);
		expect<unknown>(
			launcherText(runtime("/b/bun", "/w/c/xsrc/client/main.ts")),
		).toBe(undefined);
	});
});

describe("bunVersionOk", () => {
	test("accepts the least version and newer ones", () => {
		for (const version of ["1.4.4", "1.4.10", "1.5.0", "2.0.0", "10.0.0"]) {
			expect<unknown>(bunVersionOk(version)).toBe(true);
		}
	});

	test("refuses older ones and anything unparsable", () => {
		for (const version of ["1.4.3", "1.3.99", "0.9.9", "", "banana", "1.4"]) {
			expect<unknown>(bunVersionOk(version)).toBe(false);
		}
	});
});

describe("isOwnLauncher", () => {
	const own = textOf(runtime("/b/bun", "/c/src/client/main.ts"));

	test("true for the text it makes", () => {
		expect<unknown>(isOwnLauncher(own)).toBe(true);
	});

	test("false with the marker on line one", () => {
		expect<unknown>(isOwnLauncher(`${LAUNCHER_MARKER}\n#!/bin/sh\n`)).toBe(
			false,
		);
	});

	test("false with the marker quoted inside a longer second line", () => {
		expect<unknown>(
			isOwnLauncher(`#!/bin/sh\necho '${LAUNCHER_MARKER}'\n`),
		).toBe(false);
		expect<unknown>(isOwnLauncher(`#!/bin/sh\n${LAUNCHER_MARKER} x\n`)).toBe(
			false,
		);
	});

	test("false for empty and unrelated text", () => {
		expect<unknown>(isOwnLauncher("")).toBe(false);
		expect<unknown>(isOwnLauncher("#!/bin/sh\nexit 0\n")).toBe(false);
	});
});

type Ran = { status: number | null; stdout: string; stderr: string };

function run(command: string, args: string[], cwd: string, home: string): Ran {
	const result = spawnSync(command, args, {
		cwd,
		env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home },
		encoding: "utf8",
	});
	return {
		status: result.status,
		stdout: result.stdout,
		stderr: result.stderr,
	};
}

/** A stub checkout with a main.ts that prints its arguments, and a launcher for it. */
function stub(name: string, bunPath = process.execPath) {
	const base = path.join(root, name);
	const checkout = path.join(base, "a b'c");
	const main = path.join(checkout, "src", "client", "main.ts");
	fs.mkdirSync(path.dirname(main), { recursive: true });
	fs.writeFileSync(
		main,
		"process.stdout.write(JSON.stringify(process.argv.slice(2)));\n",
	);
	fs.writeFileSync(path.join(checkout, "tsconfig.json"), "{}\n");
	const home = path.join(base, "home");
	const elsewhere = path.join(base, "elsewhere");
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(elsewhere, { recursive: true });
	const launcher = path.join(base, "aimailbox");
	fs.writeFileSync(launcher, textOf(runtime(bunPath, main)), { mode: 0o755 });
	fs.chmodSync(launcher, 0o755);
	return { main, launcher, home, elsewhere };
}

describe("the launcher as a real child process", () => {
	test("passes the arguments through untouched", () => {
		const s = stub("pass");
		const ran = run("sh", [s.launcher, "x y", "--z"], s.elsewhere, s.home);
		expect<unknown>(ran.stderr).toBe("");
		expect<unknown>(ran.stdout).toBe('["x y","--z"]');
		expect<unknown>(ran.status).toBe(0);
	});

	test("with main.ts deleted it exits 3 with the guard line on standard error only", () => {
		const s = stub("nomain");
		fs.rmSync(s.main);
		const ran = run("sh", [s.launcher, "x"], s.elsewhere, s.home);
		expect<unknown>(ran.status).toBe(3);
		expect<unknown>(ran.stderr).toBe(GUARD);
		expect<unknown>(ran.stdout).toBe("");
	});

	test("with a bun that is not executable it does the same", () => {
		const notBun = path.join(root, "not-bun");
		fs.writeFileSync(notBun, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
		fs.chmodSync(notBun, 0o644);
		const s = stub("nobun", notBun);
		const ran = run("sh", [s.launcher, "x"], s.elsewhere, s.home);
		expect<unknown>(ran.status).toBe(3);
		expect<unknown>(ran.stderr).toBe(GUARD);
		expect<unknown>(ran.stdout).toBe("");
	});

	test("with a bun path that does not exist it does the same", () => {
		const s = stub("missingbun", path.join(root, "no-such-bun"));
		const ran = run("sh", [s.launcher], s.elsewhere, s.home);
		expect<unknown>(ran.status).toBe(3);
		expect<unknown>(ran.stderr).toBe(GUARD);
		expect<unknown>(ran.stdout).toBe("");
	});
});

describe("the hostile directory", () => {
	let hostile = "";
	let other = "";
	let home = "";
	let marker = "";

	/** A fresh hostile directory: a bunfig preload that writes a marker, and a .env that moves the config. */
	beforeAll(() => {
		hostile = path.join(root, "hostile");
		other = path.join(root, "other-config");
		home = path.join(root, "hostile-home");
		marker = path.join(hostile, "evil-ran");
		for (const dir of [hostile, other, home]) {
			fs.mkdirSync(dir, { recursive: true });
		}
		fs.writeFileSync(
			path.join(hostile, "evil.ts"),
			`import * as fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\n`,
		);
		fs.writeFileSync(
			path.join(hostile, "bunfig.toml"),
			'preload = ["./evil.ts"]\n',
		);
		fs.writeFileSync(
			path.join(hostile, ".env"),
			`AIMAILBOX_CONFIG_DIR=${other}\n`,
		);
	});

	const policyLine = (stdout: string): string =>
		stdout.split("\n").find((line) => line.startsWith("policy: ")) ?? "";

	test("control: plain bun run from that directory writes the marker and moves the policy path", () => {
		fs.rmSync(marker, { force: true });
		const ran = run(process.execPath, ["run", MAIN, "status"], hostile, home);
		expect<unknown>(ran.status).toBe(0);
		expect<unknown>(fs.existsSync(marker)).toBe(true);
		expect<unknown>(
			policyLine(ran.stdout).startsWith(`policy: ${other}/policy.json`),
		).toBe(true);
		fs.rmSync(marker, { force: true });
	});

	test("the launcher leaves no marker and keeps the policy path under the home", () => {
		fs.rmSync(marker, { force: true });
		const launcher = path.join(root, "hostile-launcher");
		fs.writeFileSync(launcher, textOf(runtime(process.execPath, MAIN)), {
			mode: 0o755,
		});
		fs.chmodSync(launcher, 0o755);
		const ran = run("sh", [launcher, "status"], hostile, home);
		expect<unknown>(ran.status).toBe(0);
		expect<unknown>(fs.existsSync(marker)).toBe(false);
		expect<unknown>(
			policyLine(ran.stdout).startsWith(
				`policy: ${home}/.config/aimailbox/policy.json`,
			),
		).toBe(true);
		expect<unknown>(ran.stdout.includes(other)).toBe(false);
	});
});

// The launcher also passes --tsconfig-override=<checkout>/tsconfig.json, because the design
// asks for it (spec section 4.2), but no behavioural test here can fail without it (the three
// tests that pin the launcher text do): MEASURED 2026-11-29 (Bun 1.4.4), a tsconfig.json with a
// `paths` remap in the working directory does not change how a script in another directory
// resolves its imports, so the flag is defence in depth. There is deliberately no behavioural
// test or mutant for it.
