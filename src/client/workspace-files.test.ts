import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import type { Seam } from "./seam.ts";
import { testSeam } from "./testing.ts";
import { readWorkspaceFiles } from "./workspace-files.ts";

let root = "";
beforeAll(() => {
	root = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), "aimb-wsfiles-")),
	);
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

let counter = 0;
/** A fresh working directory under the temporary root. */
function freshWork(): string {
	counter += 1;
	const dir = path.join(root, `w${counter}`);
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

const wsOf = (workspaceDir: string) => ({ workspaceDir });

describe("readWorkspaceFiles", () => {
	test("reads the three files from the workspace directory, in a fixed order", async () => {
		const work = freshWork();
		fs.writeFileSync(path.join(work, "go.mod"), "module example.com/m\n");
		fs.writeFileSync(path.join(work, "Cargo.lock"), "# cargo\n");
		fs.writeFileSync(path.join(work, "package-lock.json"), "{}");
		const seam = testSeam(root, { cwd: path.join(root, "elsewhere") });
		const files = await readWorkspaceFiles(seam, wsOf(work));
		expect<unknown>(files).toEqual([
			{ name: "package-lock.json", text: "{}" },
			{ name: "Cargo.lock", text: "# cargo\n" },
			{ name: "go.mod", text: "module example.com/m\n" },
		]);
	});

	test("a missing file is left out and nothing else is", async () => {
		const work = freshWork();
		fs.writeFileSync(path.join(work, "Cargo.lock"), "x");
		const files = await readWorkspaceFiles(testSeam(root), wsOf(work));
		expect<unknown>(files).toEqual([{ name: "Cargo.lock", text: "x" }]);
	});

	test("no file at all gives an empty list", async () => {
		const files = await readWorkspaceFiles(testSeam(root), wsOf(freshWork()));
		expect<unknown>(files).toEqual([]);
	});

	test("a file over LIMITS.lockFileBytes is left out", async () => {
		const work = freshWork();
		fs.writeFileSync(
			path.join(work, "package-lock.json"),
			"a".repeat(LIMITS.lockFileBytes + 1),
		);
		fs.writeFileSync(path.join(work, "go.mod"), "module m\n");
		const files = await readWorkspaceFiles(testSeam(root), wsOf(work));
		expect<unknown>(files).toEqual([{ name: "go.mod", text: "module m\n" }]);
	});

	test("a file of exactly LIMITS.lockFileBytes is kept", async () => {
		const work = freshWork();
		const text = "b".repeat(LIMITS.lockFileBytes);
		fs.writeFileSync(path.join(work, "Cargo.lock"), text);
		const files = await readWorkspaceFiles(testSeam(root), wsOf(work));
		expect(files.length).toBe(1);
		expect(files[0]?.text.length).toBe(LIMITS.lockFileBytes);
	});

	test("a lock file that is a directory is left out and nothing escapes", async () => {
		const work = freshWork();
		fs.mkdirSync(path.join(work, "Cargo.lock"));
		fs.writeFileSync(path.join(work, "go.mod"), "module m\n");
		const files = await readWorkspaceFiles(testSeam(root), wsOf(work));
		expect<unknown>(files).toEqual([{ name: "go.mod", text: "module m\n" }]);
	});

	test("a read that throws leaves that file out", async () => {
		const seam = testSeam(root);
		const throwing: Seam = {
			...seam,
			fs: {
				...seam.fs,
				readText: async (file, max) => {
					if (file.endsWith("/Cargo.lock")) throw new Error("boom /secret");
					return seam.fs.readText(file, max);
				},
			},
		};
		const work = freshWork();
		fs.writeFileSync(path.join(work, "go.mod"), "module m\n");
		fs.writeFileSync(path.join(work, "Cargo.lock"), "x");
		const files = await readWorkspaceFiles(throwing, wsOf(work));
		expect<unknown>(files).toEqual([{ name: "go.mod", text: "module m\n" }]);
	});

	test("each read names the workspace directory and the lock file cap", async () => {
		const seam = testSeam(root);
		const calls: [string, number][] = [];
		const recording: Seam = {
			...seam,
			fs: {
				...seam.fs,
				readText: async (file, max) => {
					calls.push([file, max]);
					return undefined;
				},
			},
		};
		await readWorkspaceFiles(recording, wsOf("/ws/dir"));
		expect<unknown>(calls).toEqual([
			["/ws/dir/package-lock.json", LIMITS.lockFileBytes],
			["/ws/dir/Cargo.lock", LIMITS.lockFileBytes],
			["/ws/dir/go.mod", LIMITS.lockFileBytes],
		]);
	});

	test("the root directory does not make a double slash", async () => {
		const seam = testSeam(root);
		const names: string[] = [];
		const recording: Seam = {
			...seam,
			fs: {
				...seam.fs,
				readText: async (file) => {
					names.push(file);
					return undefined;
				},
			},
		};
		await readWorkspaceFiles(recording, wsOf("/"));
		expect<unknown>(names).toEqual([
			"/package-lock.json",
			"/Cargo.lock",
			"/go.mod",
		]);
	});
});
