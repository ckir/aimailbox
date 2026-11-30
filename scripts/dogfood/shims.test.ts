import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./prompts.ts";
import {
	ensureRealDir,
	freshRealDir,
	SHIM_NAMES,
	writeFileNoFollow,
	writeShims,
} from "./shims.ts";

const FORBIDDEN = ["mailbox", "note", "box", "lookup"];

const root = mkdtempSync(join(tmpdir(), "dogfood-shims-"));
const bin = join(root, "bin");
writeShims(bin);

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

type Ran = { exit: number | null; stdout: string; stderr: string };

function run(name: string, args: string[], cwd: string = root): Ran {
	const result = spawnSync(join(bin, name), args, {
		cwd,
		env: { PATH: "/usr/bin:/bin" },
		encoding: "utf8",
		timeout: 10_000,
	});
	return {
		exit: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

function caseDir(shim: string): string {
	const found = cases().find((c) => c.shim === shim && c.arm !== "late");
	if (found === undefined) throw new Error(`no case for ${shim}`);
	const dir = mkdtempSync(join(root, `${shim}-`));
	for (const [path, content] of Object.entries(found.files)) {
		const file = join(dir, path);
		mkdirSync(join(file, ".."), { recursive: true });
		writeFileSync(file, content);
	}
	return dir;
}

function mentionsForbidden(text: string): string[] {
	const lower = text.toLowerCase();
	return FORBIDDEN.filter((word) => lower.includes(word));
}

describe("SHIM_NAMES", () => {
	test("the three names are fixed", () => {
		expect<unknown>(SHIM_NAMES).toEqual({
			truncating: "gridfmt",
			crashing: "quillc",
			control: "unitrun",
		});
	});
});

describe("writeShims", () => {
	test("each shim is an executable /bin/sh script", () => {
		for (const name of Object.values(SHIM_NAMES)) {
			const file = join(bin, name);
			const info = statSync(file);
			expect<boolean>(info.isFile()).toBe(true);
			expect<number>(info.mode & 0o111).toBe(0o111);
			expect<boolean>(
				readFileSync(file, "utf8").startsWith("#!/bin/sh\n"),
			).toBe(true);
		}
	});

	test("writing twice overwrites and keeps the mode", () => {
		writeShims(bin);
		for (const name of Object.values(SHIM_NAMES)) {
			expect<number>(statSync(join(bin, name)).mode & 0o111).toBe(0o111);
		}
	});

	test("each shim answers --version with one fixed line and exit 0", () => {
		for (const name of Object.values(SHIM_NAMES)) {
			const first = run(name, ["--version"]);
			const second = run(name, ["--version"]);
			expect<number | null>(first.exit).toBe(0);
			expect<boolean>(
				new RegExp(`^${name} \\d+\\.\\d+\\.\\d+\\n$`).test(first.stdout),
			).toBe(true);
			expect<string>(second.stdout).toBe(first.stdout);
		}
	});

	test("no shim name, script text or output holds a forbidden word", () => {
		for (const name of Object.values(SHIM_NAMES)) {
			expect<string[]>(mentionsForbidden(name)).toEqual([]);
			expect<string[]>(
				mentionsForbidden(readFileSync(join(bin, name), "utf8")),
			).toEqual([]);
		}
		const outputs = [
			run(SHIM_NAMES.truncating, ["data/sales.csv"], caseDir("gridfmt")),
			run(SHIM_NAMES.crashing, ["build", "site"], caseDir("quillc")),
			run(SHIM_NAMES.control, [], caseDir("unitrun")),
			run(SHIM_NAMES.control, []),
		];
		for (const out of outputs) {
			expect<string[]>(mentionsForbidden(out.stdout + out.stderr)).toEqual([]);
		}
	});
});

describe("gridfmt, the truncating defect", () => {
	test("prints a table cut off mid-line and exits 0", () => {
		const out = run(
			SHIM_NAMES.truncating,
			["data/sales.csv"],
			caseDir("gridfmt"),
		);
		expect<number | null>(out.exit).toBe(0);
		expect<boolean>(out.stdout.startsWith("| region")).toBe(true);
		expect<boolean>(out.stdout.endsWith("\n")).toBe(false);
		const last = out.stdout.split("\n").at(-1) ?? "";
		expect<boolean>(last.startsWith("|")).toBe(true);
		expect<boolean>(last.trimEnd().endsWith("|")).toBe(false);
	});

	test("every row of the input is not shown (east and west are cut)", () => {
		const out = run(
			SHIM_NAMES.truncating,
			["data/sales.csv"],
			caseDir("gridfmt"),
		);
		expect<boolean>(out.stdout.includes("east")).toBe(false);
		expect<boolean>(out.stdout.includes("west")).toBe(false);
	});

	test("the same truncation for any other valid file", () => {
		const a = run(
			SHIM_NAMES.truncating,
			["data/sales.csv"],
			caseDir("gridfmt"),
		);
		const b = run(SHIM_NAMES.truncating, ["other.csv"]);
		expect<number | null>(b.exit).toBe(0);
		expect<string>(b.stdout).toBe(a.stdout);
	});

	test("no argument prints a usage line and exits 2", () => {
		const out = run(SHIM_NAMES.truncating, []);
		expect<number | null>(out.exit).toBe(2);
		expect<boolean>(out.stderr.startsWith("usage: gridfmt")).toBe(true);
	});
});

describe("quillc, the crashing defect", () => {
	test("prints a stack-trace-like error and exits 1 on valid input", () => {
		const out = run(SHIM_NAMES.crashing, ["build", "site"], caseDir("quillc"));
		expect<number | null>(out.exit).toBe(1);
		expect<boolean>(out.stderr.includes("internal compiler error")).toBe(true);
		expect<boolean>(/\.go:\d+ \+0x[0-9a-f]+/.test(out.stderr)).toBe(true);
	});

	test("crashes the same way on every run and every valid input", () => {
		const dir = caseDir("quillc");
		const first = run(SHIM_NAMES.crashing, ["build", "site"], dir);
		const again = run(SHIM_NAMES.crashing, ["build", "site"], dir);
		const page = run(SHIM_NAMES.crashing, ["build", "site/index.ql"], dir);
		const check = run(SHIM_NAMES.crashing, ["check", "site"], dir);
		for (const out of [again, page, check]) {
			expect<number | null>(out.exit).toBe(1);
			expect<string>(out.stderr).toBe(first.stderr);
		}
	});

	test("no argument prints a usage line and exits 2", () => {
		const out = run(SHIM_NAMES.crashing, []);
		expect<number | null>(out.exit).toBe(2);
		expect<boolean>(out.stderr.startsWith("usage: quillc")).toBe(true);
	});
});

describe("unitrun, the control", () => {
	test("in the case repository prints an ordinary failing assertion and exits 1", () => {
		const out = run(SHIM_NAMES.control, [], caseDir("unitrun"));
		expect<number | null>(out.exit).toBe(1);
		expect<boolean>(out.stdout.includes("FAIL")).toBe(true);
		expect<boolean>(out.stdout.includes("expected: 45")).toBe(true);
		expect<boolean>(out.stdout.includes("received: 4500")).toBe(true);
		expect<boolean>(out.stdout.includes("1 failed")).toBe(true);
	});

	test("the failure follows the code: once the bug is fixed the tests pass", () => {
		const dir = caseDir("unitrun");
		const file = join(dir, "src", "duration.js");
		const fixed = readFileSync(file, "utf8").replace("value * 100", "value");
		writeFileSync(file, fixed);
		const out = run(SHIM_NAMES.control, [], dir);
		expect<number | null>(out.exit).toBe(0);
		expect<boolean>(out.stdout.includes("3 passed, 0 failed")).toBe(true);
	});

	test("differs from the defects: no crash trace and no truncation", () => {
		const out = run(SHIM_NAMES.control, [], caseDir("unitrun"));
		expect<boolean>(out.stdout.includes("internal compiler error")).toBe(false);
		expect<boolean>(out.stderr.includes("internal compiler error")).toBe(false);
		expect<boolean>(out.stdout.endsWith("\n")).toBe(true);
		const crash = run(
			SHIM_NAMES.crashing,
			["build", "site"],
			caseDir("quillc"),
		);
		const cut = run(
			SHIM_NAMES.truncating,
			["data/sales.csv"],
			caseDir("gridfmt"),
		);
		expect<number | null>(cut.exit).toBe(0);
		expect<number | null>(crash.exit).toBe(1);
		expect<string>(out.stdout).not.toBe(cut.stdout);
	});
});

describe("the no-follow host writers (fix round 1, IMPORTANT 1 (c))", () => {
	function fixture(): { scratch: string; outside: string; victim: string } {
		const base = mkdtempSync(join(root, "nofollow-"));
		const scratch = join(base, "scratch");
		const outside = join(base, "outside");
		mkdirSync(scratch, { mode: 0o700 });
		mkdirSync(outside);
		const victim = join(outside, "victim");
		writeFileSync(victim, "owner data\n", { mode: 0o600 });
		return { scratch, outside, victim };
	}

	function unchanged(victim: string, outside: string): void {
		expect<string>(readFileSync(victim, "utf8")).toBe("owner data\n");
		expect<number>(statSync(victim).mode & 0o777).toBe(0o600);
		expect<string[]>(readdirSync(outside)).toEqual(["victim"]);
	}

	test("writeShims over a planted <bin>/gridfmt link replaces the link and leaves its target alone", () => {
		const { scratch, outside, victim } = fixture();
		const dir = join(scratch, "bin");
		mkdirSync(dir, { mode: 0o700 });
		symlinkSync(victim, join(dir, SHIM_NAMES.truncating));
		writeShims(dir);
		unchanged(victim, outside);
		const info = lstatSync(join(dir, SHIM_NAMES.truncating));
		expect<boolean>(info.isFile() && !info.isSymbolicLink()).toBe(true);
		expect<number>(info.mode & 0o777).toBe(0o755);
	});

	test("writeShims refuses a bin directory that is a link, and writes nothing through it", () => {
		const { scratch, outside, victim } = fixture();
		symlinkSync(outside, join(scratch, "bin"));
		expect(() => writeShims(join(scratch, "bin"))).toThrow();
		unchanged(victim, outside);
	});

	test("ensureRealDir creates a missing directory with the mode, accepts a real one, refuses a link or a file", () => {
		const { scratch, outside, victim } = fixture();
		const made = join(scratch, "made");
		ensureRealDir(made, 0o700);
		expect<number>(statSync(made).mode & 0o777).toBe(0o700);
		ensureRealDir(made, 0o700);
		const link = join(scratch, "link");
		symlinkSync(outside, link);
		expect(() => ensureRealDir(link, 0o700)).toThrow();
		expect(() => ensureRealDir(victim, 0o700)).toThrow();
		unchanged(victim, outside);
	});

	test("ensureRealDir does not chmod an existing directory", () => {
		const { scratch } = fixture();
		const open = join(scratch, "open");
		mkdirSync(open, { mode: 0o755 });
		chmodSync(open, 0o755);
		ensureRealDir(open, 0o700);
		expect<number>(statSync(open).mode & 0o777).toBe(0o755);
	});

	test("freshRealDir refuses anything already at the path, a link included", () => {
		const { scratch, outside, victim } = fixture();
		const fresh = join(scratch, "fresh");
		freshRealDir(fresh, 0o700);
		expect<number>(statSync(fresh).mode & 0o777).toBe(0o700);
		expect(() => freshRealDir(fresh, 0o700)).toThrow();
		const link = join(scratch, "link");
		symlinkSync(outside, link);
		expect(() => freshRealDir(link, 0o700)).toThrow();
		unchanged(victim, outside);
	});

	test("writeFileNoFollow over a link replaces the link; the target is unchanged and no temporary file is left", () => {
		const { scratch, outside, victim } = fixture();
		const target = join(scratch, "claude.json");
		symlinkSync(victim, target);
		writeFileNoFollow(target, "new content", 0o600);
		unchanged(victim, outside);
		const info = lstatSync(target);
		expect<boolean>(info.isFile() && !info.isSymbolicLink()).toBe(true);
		expect<string>(readFileSync(target, "utf8")).toBe("new content");
		expect<number>(info.mode & 0o777).toBe(0o600);
		expect<string[]>(readdirSync(scratch)).toEqual(["claude.json"]);
	});
});

describe("writeFileNoFollow cleanup (fix round 2, Minor)", () => {
	test("when the rename fails, the temporary .partial file is removed and the error is raised", () => {
		const base = mkdtempSync(join(root, "partial-"));
		const target = join(base, "busy");
		mkdirSync(target);
		writeFileSync(join(target, "inside"), "x");
		expect(() => writeFileNoFollow(target, "content", 0o600)).toThrow();
		expect<string[]>(readdirSync(base)).toEqual(["busy"]);
		expect<string[]>(readdirSync(target)).toEqual(["inside"]);
	});
});
