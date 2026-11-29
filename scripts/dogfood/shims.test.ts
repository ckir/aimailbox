import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cases } from "./prompts.ts";
import { SHIM_NAMES, writeShims } from "./shims.ts";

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
