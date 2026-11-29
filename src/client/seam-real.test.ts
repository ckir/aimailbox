import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { NotARegularFile } from "./seam.ts";
import { makeReadStdin, realFs, realGit, realSeam } from "./seam-real.ts";

let root = "";
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-real-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe("realFs.writeTextAtomic", () => {
	test("writes the text with the given mode and leaves no temporary file", async () => {
		const dir = path.join(root, "write");
		fs.mkdirSync(dir);
		const file = path.join(dir, "policy.json");
		await realFs.writeTextAtomic(file, "first\n", 0o600);
		await realFs.writeTextAtomic(file, "second\n", 0o600);
		expect<unknown>(fs.readFileSync(file, "utf8")).toBe("second\n");
		expect<unknown>(fs.statSync(file).mode & 0o777).toBe(0o600);
		expect<unknown>(fs.readdirSync(dir)).toEqual(["policy.json"]);
	});

	test("the mode is exact whatever the umask", async () => {
		// a restrictive umask would leave 0o600 without the chmod; a permissive one must not widen
		const before = process.umask(0o077);
		try {
			const file = path.join(root, "mode-644.txt");
			await realFs.writeTextAtomic(file, "x", 0o644);
			expect<unknown>(fs.statSync(file).mode & 0o777).toBe(0o644);
		} finally {
			process.umask(before);
		}
		const permissive = process.umask(0o000);
		try {
			const file = path.join(root, "mode-600.txt");
			await realFs.writeTextAtomic(file, "x", 0o600);
			expect<unknown>(fs.statSync(file).mode & 0o777).toBe(0o600);
		} finally {
			process.umask(permissive);
		}
	});

	test("a failed rename throws and leaves no temporary file", async () => {
		const dir = path.join(root, "write-fail");
		fs.mkdirSync(path.join(dir, "target"), { recursive: true });
		let failed = false;
		try {
			await realFs.writeTextAtomic(path.join(dir, "target"), "x", 0o600);
		} catch {
			failed = true;
		}
		expect<unknown>(failed).toBe(true);
		expect<unknown>(fs.readdirSync(dir)).toEqual(["target"]);
	});
});

describe("realFs.createExclusive", () => {
	test("creates an empty file with exactly the mode, whatever the umask", async () => {
		const before = process.umask(0o077);
		try {
			const file = path.join(root, "exclusive-644");
			expect<unknown>(await realFs.createExclusive(file, 0o644)).toBe(true);
			expect<unknown>(fs.statSync(file).mode & 0o777).toBe(0o644);
			expect<unknown>(fs.readFileSync(file, "utf8")).toBe("");
		} finally {
			process.umask(before);
		}
		const permissive = process.umask(0o000);
		try {
			const file = path.join(root, "exclusive-600");
			expect<unknown>(await realFs.createExclusive(file, 0o600)).toBe(true);
			expect<unknown>(fs.statSync(file).mode & 0o777).toBe(0o600);
		} finally {
			process.umask(permissive);
		}
	});

	test("a second call returns false and leaves the content and the mode unchanged", async () => {
		const file = path.join(root, "exclusive-twice");
		expect<unknown>(await realFs.createExclusive(file, 0o600)).toBe(true);
		fs.writeFileSync(file, "rows");
		expect<unknown>(await realFs.createExclusive(file, 0o644)).toBe(false);
		expect<unknown>(fs.readFileSync(file, "utf8")).toBe("rows");
		expect<unknown>(fs.statSync(file).mode & 0o777).toBe(0o600);
	});

	test("an error other than an existing file throws", async () => {
		let failed = false;
		try {
			await realFs.createExclusive(path.join(root, "no", "such", "dir"), 0o600);
		} catch {
			failed = true;
		}
		expect<unknown>(failed).toBe(true);
	});
});

describe("realFs.mkdirp", () => {
	test("creates every missing directory with the given mode", async () => {
		const dir = path.join(root, "m", "n");
		await realFs.mkdirp(dir, 0o700);
		expect<unknown>(fs.statSync(dir).mode & 0o777).toBe(0o700);
		await realFs.mkdirp(dir, 0o700); // already there: no error
	});
});

describe("realFs.readText", () => {
	test("returns undefined for a missing file", async () => {
		expect<unknown>(
			await realFs.readText(path.join(root, "absent.txt"), 100),
		).toBeUndefined();
	});

	test("returns the text, and too-long only when the file is over maxBytes", async () => {
		const file = path.join(root, "five.txt");
		fs.writeFileSync(file, "12345");
		expect<unknown>(await realFs.readText(file, 5)).toBe("12345");
		expect<unknown>(await realFs.readText(file, 4)).toBe("too-long");
	});

	test("a directory is refused as not a regular file", async () => {
		const dir = path.join(root, "a-directory");
		fs.mkdirSync(dir);
		await expect(realFs.readText(dir, 100)).rejects.toThrow(
			"not a regular file",
		);
	});

	const mkfifo = spawnSync("mkfifo", [
		path.join(os.tmpdir(), `aimb-probe-${process.pid}`),
	]);
	fs.rmSync(path.join(os.tmpdir(), `aimb-probe-${process.pid}`), {
		force: true,
	});
	if (mkfifo.status !== 0)
		console.log("SKIPPED: the FIFO test, because mkfifo is not available");
	(mkfifo.status === 0 ? test : test.skip)(
		"a FIFO is refused as not a regular file and does not block",
		async () => {
			const fifo = path.join(root, "a-fifo");
			expect<unknown>(spawnSync("mkfifo", [fifo]).status).toBe(0);
			let timer: ReturnType<typeof setTimeout> | undefined;
			const outcome = await Promise.race([
				realFs.readText(fifo, 100).then(
					() => "returned",
					(error: unknown) =>
						error instanceof Error ? error.message : "other",
				),
				new Promise<string>((resolve) => {
					timer = setTimeout(() => resolve("blocked"), 3000);
				}),
			]);
			clearTimeout(timer);
			expect<unknown>(outcome).toBe("not a regular file");
		},
	);

	test("an empty file is the empty text", async () => {
		const file = path.join(root, "empty.txt");
		fs.writeFileSync(file, "");
		expect<unknown>(await realFs.readText(file, 0)).toBe("");
	});
});

describe("realFs.realPath and exists", () => {
	test("realPath is undefined for a missing path and the target through a link", async () => {
		const target = path.join(root, "rp-target");
		fs.mkdirSync(target);
		fs.symlinkSync(target, path.join(root, "rp-link"));
		expect<unknown>(await realFs.realPath(path.join(root, "rp-link"))).toBe(
			target,
		);
		expect<unknown>(
			await realFs.realPath(path.join(root, "rp-none")),
		).toBeUndefined();
		expect<unknown>(await realFs.exists(target)).toBe(true);
		expect<unknown>(await realFs.exists(path.join(root, "rp-none"))).toBe(
			false,
		);
	});
});

describe("realFs.entryExists", () => {
	const dir = (): string => {
		const made = fs.mkdtempSync(path.join(root, "entry-"));
		return made;
	};
	const probe = path.join(os.tmpdir(), `aimb-entry-probe-${process.pid}`);
	const hasMkfifo = spawnSync("mkfifo", [probe]).status === 0;
	fs.rmSync(probe, { force: true });
	if (!hasMkfifo)
		console.log(
			"SKIPPED: the FIFO entryExists test, because mkfifo is not available",
		);

	test("true for a file, a directory, a live link to a file and one to a directory", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "file"), "");
		fs.mkdirSync(path.join(base, "sub"));
		fs.symlinkSync(path.join(base, "file"), path.join(base, "link-file"));
		fs.symlinkSync(path.join(base, "sub"), path.join(base, "link-dir"));
		for (const name of ["file", "sub", "link-file", "link-dir"]) {
			expect<unknown>(await realFs.entryExists(path.join(base, name))).toBe(
				true,
			);
		}
	});

	test("true for a dangling link and a link loop, which exists does not see", async () => {
		const base = dir();
		fs.symlinkSync(path.join(base, "nothing"), path.join(base, "dangling"));
		fs.symlinkSync(path.join(base, "loop-b"), path.join(base, "loop-a"));
		fs.symlinkSync(path.join(base, "loop-a"), path.join(base, "loop-b"));
		expect<unknown>(await realFs.entryExists(path.join(base, "dangling"))).toBe(
			true,
		);
		expect<unknown>(await realFs.entryExists(path.join(base, "loop-a"))).toBe(
			true,
		);
		expect<unknown>(await realFs.exists(path.join(base, "dangling"))).toBe(
			false,
		);
	});

	(hasMkfifo ? test : test.skip)("true for a FIFO", async () => {
		const base = dir();
		const fifo = path.join(base, "fifo");
		expect<unknown>(spawnSync("mkfifo", [fifo]).status).toBe(0);
		expect<unknown>(await realFs.entryExists(fifo)).toBe(true);
	});

	test("false for a missing entry and for a path below a file", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "file"), "");
		expect<unknown>(await realFs.entryExists(path.join(base, "none"))).toBe(
			false,
		);
		expect<unknown>(
			await realFs.entryExists(path.join(base, "file", "below")),
		).toBe(false);
	});

	test("an error other than a missing entry throws", async () => {
		await expect(
			realFs.entryExists(`${root}/bad${String.fromCharCode(0)}name`),
		).rejects.toThrow();
	});
});

describe("realFs.kind and realFs.remove", () => {
	const dir = (): string => fs.mkdtempSync(path.join(root, "kind-"));
	const probe = path.join(os.tmpdir(), `aimb-kind-probe-${process.pid}`);
	const hasMkfifo = spawnSync("mkfifo", [probe]).status === 0;
	fs.rmSync(probe, { force: true });
	if (!hasMkfifo)
		console.log(
			"SKIPPED: the FIFO kind and remove tests, because mkfifo is not available",
		);

	test("kind is missing for a missing path and for a path below a regular file", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "file"), "");
		expect<unknown>(await realFs.kind(path.join(base, "none"))).toBe("missing");
		expect<unknown>(await realFs.kind(path.join(base, "file", "below"))).toBe(
			"missing",
		);
	});

	test("kind is file for a regular file and directory for a directory", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "file"), "x");
		fs.mkdirSync(path.join(base, "sub"));
		expect<unknown>(await realFs.kind(path.join(base, "file"))).toBe("file");
		expect<unknown>(await realFs.kind(path.join(base, "sub"))).toBe(
			"directory",
		);
	});

	test("kind is symlink for a live link to a file, a live link to a directory and a dangling link", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "file"), "x");
		fs.mkdirSync(path.join(base, "sub"));
		fs.symlinkSync(path.join(base, "file"), path.join(base, "link-file"));
		fs.symlinkSync(path.join(base, "sub"), path.join(base, "link-dir"));
		fs.symlinkSync(path.join(base, "nothing"), path.join(base, "dangling"));
		for (const name of ["link-file", "link-dir", "dangling"]) {
			expect<unknown>(await realFs.kind(path.join(base, name))).toBe("symlink");
		}
	});

	(hasMkfifo ? test : test.skip)("kind is other for a FIFO", async () => {
		const base = dir();
		const fifo = path.join(base, "fifo");
		expect<unknown>(spawnSync("mkfifo", [fifo]).status).toBe(0);
		expect<unknown>(await realFs.kind(fifo)).toBe("other");
	});

	test("kind throws for an error other than a missing entry", async () => {
		await expect(
			realFs.kind(`${root}/bad${String.fromCharCode(0)}name`),
		).rejects.toThrow();
	});

	test("remove deletes a regular file and leaves its sibling", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "gone"), "x");
		fs.writeFileSync(path.join(base, "kept"), "y");
		await realFs.remove(path.join(base, "gone"));
		expect<unknown>(await realFs.kind(path.join(base, "gone"))).toBe("missing");
		expect<unknown>(await realFs.kind(path.join(base, "kept"))).toBe("file");
	});

	test("remove of a symbolic link throws and leaves the link and its target", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "target"), "x");
		fs.symlinkSync(path.join(base, "target"), path.join(base, "link"));
		await expect(realFs.remove(path.join(base, "link"))).rejects.toThrow(
			"not a regular file",
		);
		expect<unknown>(await realFs.kind(path.join(base, "link"))).toBe("symlink");
		expect<unknown>(await realFs.kind(path.join(base, "target"))).toBe("file");
	});

	test("remove of a directory throws and leaves it", async () => {
		const base = dir();
		fs.mkdirSync(path.join(base, "sub"));
		await expect(realFs.remove(path.join(base, "sub"))).rejects.toThrow(
			"not a regular file",
		);
		expect<unknown>(await realFs.kind(path.join(base, "sub"))).toBe(
			"directory",
		);
	});

	(hasMkfifo ? test : test.skip)(
		"remove of a FIFO throws and leaves it",
		async () => {
			const base = dir();
			const fifo = path.join(base, "fifo");
			expect<unknown>(spawnSync("mkfifo", [fifo]).status).toBe(0);
			await expect(realFs.remove(fifo)).rejects.toThrow("not a regular file");
			expect<unknown>(await realFs.kind(fifo)).toBe("other");
		},
	);

	test("remove of a missing path throws", async () => {
		const base = dir();
		await expect(realFs.remove(path.join(base, "none"))).rejects.toThrow();
	});

	test("remove throws NotARegularFile for a link, a directory and a FIFO, and nothing else (capstone OQ1)", async () => {
		const base = dir();
		fs.writeFileSync(path.join(base, "target"), "x");
		fs.symlinkSync(path.join(base, "target"), path.join(base, "link"));
		fs.mkdirSync(path.join(base, "sub"));
		const names = ["link", "sub"];
		if (hasMkfifo) {
			expect<unknown>(
				spawnSync("mkfifo", [path.join(base, "fifo")]).status,
			).toBe(0);
			names.push("fifo");
		}
		for (const name of names) {
			const thrown = await realFs.remove(path.join(base, name)).catch((e) => e);
			expect<unknown>(thrown instanceof NotARegularFile).toBe(true);
			expect<unknown>(fs.existsSync(path.join(base, name))).toBe(true);
		}
		const missing = await realFs
			.remove(path.join(base, "none"))
			.catch((e) => e);
		expect<unknown>(missing instanceof Error).toBe(true);
		expect<unknown>(missing instanceof NotARegularFile).toBe(false);
	});

	const isRoot = process.getuid?.() === 0;
	if (isRoot) {
		console.log(
			"SKIPPED: the unwritable-directory remove test, because root can write a mode 0500 directory",
		);
	}
	test.skipIf(isRoot)(
		"remove in an unwritable directory (mode 0500) throws an error that is not NotARegularFile, and the file stays",
		async () => {
			const base = dir();
			const locked = path.join(base, "locked");
			fs.mkdirSync(locked);
			fs.writeFileSync(path.join(locked, "file"), "x");
			fs.chmodSync(locked, 0o500);
			try {
				const thrown = await realFs
					.remove(path.join(locked, "file"))
					.catch((e) => e);
				expect<unknown>(thrown instanceof Error).toBe(true);
				expect<unknown>(thrown instanceof NotARegularFile).toBe(false);
				expect<unknown>(fs.existsSync(path.join(locked, "file"))).toBe(true);
			} finally {
				fs.chmodSync(locked, 0o700);
			}
		},
	);
});

describe("realSeam.runtime", () => {
	test("names this process's bun, the client entry point and the bun version", () => {
		expect<unknown>(realSeam().runtime()).toEqual({
			bunPath: process.execPath,
			entryPath: path.join(import.meta.dir, "main.ts"),
			bunVersion: Bun.version,
		});
	});
});

describe("makeReadStdin", () => {
	const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

	/** A stream that yields `chunks` and then never ends; `cancelled()` says whether it was cancelled. */
	function neverEnding(chunks: string[]): {
		stream: () => ReadableStream<Uint8Array>;
		cancelled: () => boolean;
	} {
		let cancelled = false;
		let sent = 0;
		return {
			stream: () =>
				new ReadableStream<Uint8Array>({
					pull(controller) {
						const chunk = chunks[sent];
						if (chunk !== undefined) {
							sent += 1;
							controller.enqueue(bytes(chunk));
							return undefined;
						}
						return new Promise<void>(() => undefined);
					},
					cancel() {
						cancelled = true;
					},
				}),
			cancelled: () => cancelled,
		};
	}

	test("a stream that yields nothing and never ends is a timeout after the deadline, and is cancelled", async () => {
		const source = neverEnding([]);
		const started = performance.now();
		const result = await makeReadStdin(source.stream, 200)(100);
		const waited = performance.now() - started;
		expect<unknown>(result).toBe("timeout");
		expect<unknown>(waited).toBeGreaterThanOrEqual(150);
		expect<unknown>(waited).toBeLessThan(2000);
		expect<unknown>(source.cancelled()).toBe(true);
	}, 5000);

	test("a stream that yields some text and then never ends is a timeout, never the partial text", async () => {
		const source = neverEnding(["partial text"]);
		const result = await makeReadStdin(source.stream, 200)(100);
		expect<unknown>(result).toBe("timeout");
		expect<unknown>(source.cancelled()).toBe(true);
	}, 5000);

	test("a stream that ends before the deadline is its text", async () => {
		const stream = () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes("hello "));
					controller.enqueue(bytes("world"));
					controller.close();
				},
			});
		expect<unknown>(await makeReadStdin(stream, 5000)(100)).toEqual({
			text: "hello world",
		});
	});

	test("an empty stream that ends is the empty text", async () => {
		const stream = () =>
			new ReadableStream<Uint8Array>({
				start(controller) {
					controller.close();
				},
			});
		expect<unknown>(await makeReadStdin(stream, 5000)(100)).toEqual({
			text: "",
		});
	});

	test("a stream over the cap is too-long, not a timeout", async () => {
		const source = neverEnding(["0123456789"]);
		expect<unknown>(await makeReadStdin(source.stream, 5000)(4)).toBe(
			"too-long",
		);
	}, 10000);

	const spawnable = spawnSync(process.execPath, ["--version"]).status === 0;
	if (!spawnable)
		console.log("SKIPPED: the end-to-end read test, no bun to spawn");
	(spawnable ? test : test.skip)(
		"a real standard input held open and never closed: the process prints timeout and exits on its own",
		async () => {
			const script = `
				import { makeReadStdin } from ${JSON.stringify(path.resolve(import.meta.dir, "seam-real.ts"))};
				const result = await makeReadStdin(() => Bun.stdin.stream(), 300)(100);
				console.log(result === "timeout" ? "timeout" : "other");
			`;
			const file = path.join(root, "read-stdin-probe.ts");
			fs.writeFileSync(file, script);
			const child = Bun.spawn([process.execPath, "run", file], {
				stdin: "pipe", // an open pipe the test never closes
				stdout: "pipe",
				stderr: "ignore",
			});
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				const outcome = await Promise.race([
					child.exited.then(() => "exited"),
					new Promise<string>((resolve) => {
						timer = setTimeout(() => resolve("hung"), 8000);
					}),
				]);
				expect<unknown>(outcome).toBe("exited");
				expect<unknown>((await new Response(child.stdout).text()).trim()).toBe(
					"timeout",
				);
			} finally {
				clearTimeout(timer);
				child.kill();
			}
		},
		15000,
	);
});

function fakeGit(name: string, script: string): string {
	const dir = path.join(root, name);
	fs.mkdirSync(dir);
	const file = path.join(dir, "git");
	fs.writeFileSync(file, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
	return dir;
}

describe("realGit", () => {
	test("returns stdout of a successful command", async () => {
		const bin = fakeGit("git-ok", "echo hello");
		const git = realGit({ env: { PATH: bin } });
		expect<unknown>(await git(["status"], root)).toEqual({
			ok: true,
			stdout: "hello\n",
		});
	});

	test("a non-zero exit is { ok: false, stdout: empty }", async () => {
		const bin = fakeGit("git-fail", "echo partial; exit 3");
		const git = realGit({ env: { PATH: bin } });
		expect<unknown>(await git(["status"], root)).toEqual({
			ok: false,
			stdout: "",
		});
	});

	test("a missing git or a missing directory is { ok: false, stdout: empty }", async () => {
		const none = realGit({ env: { PATH: path.join(root, "no-such-bin") } });
		expect<unknown>(await none(["status"], root)).toEqual({
			ok: false,
			stdout: "",
		});
		const bin = fakeGit("git-nodir", "echo hi");
		const git = realGit({ env: { PATH: bin } });
		expect<unknown>(
			await git(["status"], path.join(root, "no-such-dir")),
		).toEqual({
			ok: false,
			stdout: "",
		});
	});

	test("a command over the time limit is { ok: false, stdout: empty } and is stopped", async () => {
		const bin = fakeGit("git-slow", "echo started; exec sleep 5");
		const git = realGit({
			env: { PATH: `${bin}:/usr/bin:/bin` },
			timeoutMs: 200,
		});
		const began = performance.now();
		expect<unknown>(await git(["status"], root)).toEqual({
			ok: false,
			stdout: "",
		});
		expect<unknown>(performance.now() - began < 3000).toBe(true);
	});

	test("output over the stdout cap is { ok: false, stdout: empty }", async () => {
		const bin = fakeGit("git-big", "head -c 9000000 /dev/zero | tr '\\0' a");
		const git = realGit({ env: { PATH: `${bin}:/usr/bin:/bin` } });
		expect<unknown>(await git(["log"], root)).toEqual({
			ok: false,
			stdout: "",
		});
	});

	test("the child's environment holds only PATH, HOME, LC_ALL=C and GIT_OPTIONAL_LOCKS=0", async () => {
		const bin = fakeGit("git-env", "/usr/bin/env");
		const git = realGit({
			env: {
				PATH: bin,
				HOME: "/home/someone",
				LC_ALL: "de_DE.UTF-8",
				GIT_DIR: "/elsewhere",
				GIT_OPTIONAL_LOCKS: "1",
				AWS_SECRET_ACCESS_KEY: "not-for-git",
				EMPTY: undefined,
			},
		});
		const result = await git(["status"], root);
		expect<unknown>(result.ok).toBe(true);
		// the shell that runs the fake git adds a few variables of its own
		const shellOwn = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
		const seen = result.stdout
			.split("\n")
			.filter((line) => line !== "")
			.sort()
			.filter((line) => !shellOwn.has(line.slice(0, line.indexOf("="))));
		expect<unknown>(seen).toEqual([
			"GIT_OPTIONAL_LOCKS=0",
			"HOME=/home/someone",
			"LC_ALL=C",
			`PATH=${bin}`,
		]);
	});

	test("extraEnv adds its variables; without it the environment stays the four above", async () => {
		const bin = fakeGit("git-extra", "/usr/bin/env");
		const git = realGit({
			env: { PATH: bin, HOME: "/home/someone" },
			extraEnv: { GIT_CONFIG_NOSYSTEM: "1" },
		});
		const result = await git(["status"], root);
		const shellOwn = new Set(["PWD", "OLDPWD", "SHLVL", "_"]);
		const seen = result.stdout
			.split("\n")
			.filter((line) => line !== "")
			.sort()
			.filter((line) => !shellOwn.has(line.slice(0, line.indexOf("="))));
		expect<unknown>(seen).toEqual([
			"GIT_CONFIG_NOSYSTEM=1",
			"GIT_OPTIONAL_LOCKS=0",
			"HOME=/home/someone",
			"LC_ALL=C",
			`PATH=${bin}`,
		]);
		const plain = await realGit({ env: { PATH: bin } })(["status"], root);
		expect<unknown>(plain.stdout.includes("GIT_CONFIG_NOSYSTEM")).toBe(false);
	});

	test("a missing HOME is left out, not set empty", async () => {
		const bin = fakeGit("git-nohome", "/usr/bin/env");
		const git = realGit({ env: { PATH: bin } });
		const result = await git(["status"], root);
		expect<unknown>(
			result.stdout.split("\n").some((line) => line.startsWith("HOME=")),
		).toBe(false);
	});
});
