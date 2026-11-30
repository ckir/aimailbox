import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TEST_NOW, testSeam } from "./testing.ts";

describe("testSeam", () => {
	test("now() is the fixed clock and setNow changes it", () => {
		const seam = testSeam("/t");
		expect<unknown>(seam.now()).toBe(TEST_NOW);
		expect<unknown>(seam.now()).toBe(TEST_NOW);
		seam.setNow(TEST_NOW + 5);
		expect<unknown>(seam.now()).toBe(TEST_NOW + 5);
	});

	test("randomHex counts up and pads to the width asked for", () => {
		const seam = testSeam("/t");
		expect<unknown>(seam.randomHex(1)).toBe("01");
		expect<unknown>(seam.randomHex(1)).toBe("02");
		expect<unknown>(seam.randomHex(2)).toBe("0003");
		expect<unknown>(seam.randomHex(8)).toBe("0000000000000004");
		expect<unknown>(testSeam("/t").randomHex(1)).toBe("01"); // each seam counts for itself
	});

	test("isInteractive is false by default and settable", () => {
		const seam = testSeam("/t");
		expect<unknown>(seam.isInteractive()).toBe(false);
		seam.setInteractive(true);
		expect<unknown>(seam.isInteractive()).toBe(true);
		seam.setInteractive(false);
		expect<unknown>(seam.isInteractive()).toBe(false);
		expect<unknown>(testSeam("/t", { interactive: true }).isInteractive()).toBe(
			true,
		);
	});

	test("the real git of a test seam runs with GIT_CONFIG_NOSYSTEM=1", async () => {
		const dir = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), "aimb-testing-")),
		);
		const saved = process.env.PATH;
		try {
			const bin = path.join(dir, "bin");
			fs.mkdirSync(bin);
			fs.writeFileSync(path.join(bin, "git"), "#!/bin/sh\n/usr/bin/env\n", {
				mode: 0o755,
			});
			// the seam takes PATH when it is made: a git that prints its environment
			process.env.PATH = bin;
			const seam = testSeam(dir);
			process.env.PATH = saved;
			const result = await seam.git(["status"], dir);
			expect<unknown>(result.ok).toBe(true);
			expect<unknown>(
				result.stdout.split("\n").includes("GIT_CONFIG_NOSYSTEM=1"),
			).toBe(true);
		} finally {
			process.env.PATH = saved;
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	test("stdinNeverEnds and setStdinNeverEnds make readStdin return timeout at once", async () => {
		const seam = testSeam("/t", { stdinNeverEnds: true });
		expect<unknown>(await seam.readStdin(10)).toBe("timeout");
		const other = testSeam("/t", { stdin: "hello" });
		expect<unknown>(await other.readStdin(10)).toEqual({ text: "hello" });
		other.setStdinNeverEnds();
		expect<unknown>(await other.readStdin(10)).toBe("timeout");
		other.setStdin("again");
		expect<unknown>(await other.readStdin(10)).toEqual({ text: "again" });
	});

	test("setStdin makes readStdin return the text, or too-long over the cap", async () => {
		const seam = testSeam("/t");
		expect<unknown>(await seam.readStdin(10)).toEqual({ text: "" });
		seam.setStdin("hello");
		expect<unknown>(await seam.readStdin(10)).toEqual({ text: "hello" });
		expect<unknown>(await seam.readStdin(4)).toBe("too-long");
	});

	test("runtime() is a fixed bun and checkout unless the options name another", () => {
		expect<unknown>(testSeam("/t").runtime()).toEqual({
			bunPath: "/opt/bun/bin/bun",
			entryPath: "/t/checkout/src/client/main.ts",
			bunVersion: "1.4.4",
		});
		const runtime = {
			bunPath: "/x/bun",
			entryPath: "/y/main.ts",
			bunVersion: "9.9.9",
		};
		expect<unknown>(testSeam("/t", { runtime }).runtime()).toEqual(runtime);
	});
});
