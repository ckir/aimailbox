// The real Seam: the only file besides main.ts that touches the world (the environment,
// the clock, random bytes, the file system, the operating system, child processes).

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import { type EntryKind, NotARegularFile, type Seam } from "./seam.ts";

const fsp = fs.promises;

const errorCode = (error: unknown): string | undefined =>
	typeof error === "object" && error !== null && "code" in error
		? String(error.code)
		: undefined;

/** The error codes that mean "there is no such file or directory here". */
const isMissing = (error: unknown): boolean => {
	const code = errorCode(error);
	return code === "ENOENT" || code === "ENOTDIR";
};

/** Reads a byte stream; `"too-long"` (and the rest of the stream dropped) once it passes `cap`. */
async function readCapped(
	stream: ReadableStream<Uint8Array>,
	cap: number,
): Promise<Uint8Array | "too-long"> {
	const reader = defaultReader(stream);
	try {
		return await readCappedFrom(reader, cap);
	} finally {
		reader.releaseLock();
	}
}

/** The reader `ReadableStream.getReader()` returns. */
type ByteReader = ReturnType<typeof defaultReader>;

const defaultReader = (stream: ReadableStream<Uint8Array>) =>
	stream.getReader();

/** The read loop of `readCapped`, on a reader the caller owns (and may cancel to end a pending read). */
async function readCappedFrom(
	reader: ByteReader,
	cap: number,
): Promise<Uint8Array | "too-long"> {
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > cap) {
			await reader.cancel().catch(() => undefined);
			return "too-long";
		}
		chunks.push(value);
	}
	const out = new Uint8Array(total);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

const decode = (bytes: Uint8Array): string =>
	new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);

/**
 * `Seam["readStdin"]` over `stream()`: the whole read has `deadlineMs` in total, counted from
 * the start (not idle time). When the deadline passes first the reader is cancelled, so no
 * stream is left pending and the process can exit, and the result is `"timeout"`: whatever
 * was read so far is discarded.
 */
export function makeReadStdin(
	stream: () => ReadableStream<Uint8Array>,
	deadlineMs: number,
): Seam["readStdin"] {
	return async (maxBytes) => {
		const reader = defaultReader(stream());
		let timer: ReturnType<typeof setTimeout> | undefined;
		const deadline = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), deadlineMs);
		});
		const work = readCappedFrom(reader, maxBytes);
		try {
			const bytes = await Promise.race([work, deadline]);
			if (bytes === "timeout") {
				// the cancel ends the pending read, so `work` settles
				await reader.cancel().catch(() => undefined);
				await work.catch(() => undefined);
				return "timeout";
			}
			return bytes === "too-long" ? "too-long" : { text: decode(bytes) };
		} finally {
			clearTimeout(timer);
			try {
				reader.releaseLock();
			} catch {
				// a read that is still pending keeps the lock; the stream is cancelled anyway
			}
		}
	};
}

export const realFs: Seam["fs"] = {
	async readText(file, maxBytes) {
		let handle: fs.promises.FileHandle;
		try {
			// O_NONBLOCK: opening a FIFO must not wait for a writer; it is refused below
			handle = await fsp.open(
				file,
				fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
			);
		} catch (error) {
			if (isMissing(error)) return undefined;
			throw error;
		}
		try {
			const info = await handle.stat();
			if (!info.isFile()) throw new Error("not a regular file");
			if (info.size > maxBytes) return "too-long";
			const buffer = Buffer.alloc(Math.min(info.size, maxBytes) + 1);
			const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
			if (bytesRead > maxBytes) return "too-long";
			return decode(buffer.subarray(0, bytesRead));
		} finally {
			await handle.close();
		}
	},

	async writeTextAtomic(file, text, mode) {
		const temporary = path.join(
			path.dirname(file),
			`.${path.basename(file)}.${randomBytes(6).toString("hex")}.tmp`,
		);
		try {
			const handle = await fsp.open(temporary, "wx", mode);
			try {
				await handle.writeFile(text, "utf8");
				await handle.chmod(mode); // the umask must not change the mode that was asked for
				await handle.sync();
			} finally {
				await handle.close();
			}
			await fsp.rename(temporary, file);
		} catch (error) {
			await fsp.rm(temporary, { force: true }).catch(() => undefined);
			throw error;
		}
	},

	async createExclusive(file, mode) {
		let handle: fs.promises.FileHandle;
		try {
			// "wx": O_CREAT | O_EXCL, so a file another process created first is never touched
			handle = await fsp.open(file, "wx", mode);
		} catch (error) {
			if (errorCode(error) === "EEXIST") return false;
			throw error;
		}
		try {
			await handle.chmod(mode); // the umask must not change the mode that was asked for
		} finally {
			await handle.close();
		}
		return true;
	},

	async mkdirp(directory, mode) {
		await fsp.mkdir(directory, { recursive: true, mode });
	},

	async realPath(file) {
		try {
			return fs.realpathSync.native(file);
		} catch (error) {
			if (isMissing(error) || errorCode(error) === "ELOOP") return undefined;
			throw error;
		}
	},

	async entryExists(file) {
		try {
			await fsp.lstat(file);
			return true;
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	},

	async kind(file): Promise<EntryKind> {
		let info: fs.Stats;
		try {
			info = await fsp.lstat(file);
		} catch (error) {
			if (isMissing(error)) return "missing";
			throw error;
		}
		if (info.isFile()) return "file";
		if (info.isDirectory()) return "directory";
		if (info.isSymbolicLink()) return "symlink";
		return "other";
	},

	async remove(file) {
		// lstat, so a link is seen as a link; a missing path throws from here
		const info = await fsp.lstat(file);
		if (!info.isFile()) throw new NotARegularFile();
		await fsp.unlink(file);
	},

	async exists(file) {
		try {
			await fsp.stat(file);
			return true;
		} catch (error) {
			if (isMissing(error)) return false;
			throw error;
		}
	},
};

export type RealGitOptions = {
	/** Where PATH and HOME come from; the process environment when omitted. */
	env?: Readonly<Record<string, string | undefined>>;
	timeoutMs?: number;
	/** Variables added for a test seam only (testing.ts); the real seam passes none. */
	extraEnv?: Readonly<Record<string, string>>;
};

/** `git` as a child process: four-variable environment, a time limit, a cap on stdout. */
export function realGit(options: RealGitOptions = {}): Seam["git"] {
	const source = options.env ?? process.env;
	const timeoutMs = options.timeoutMs ?? LIMITS.gitCommandMs;
	const childEnv: Record<string, string> = {
		LC_ALL: "C",
		GIT_OPTIONAL_LOCKS: "0",
	};
	if (source.PATH !== undefined) childEnv.PATH = source.PATH;
	if (source.HOME !== undefined) childEnv.HOME = source.HOME;
	for (const [name, value] of Object.entries(options.extraEnv ?? {})) {
		childEnv[name] = value;
	}
	const failed = { ok: false, stdout: "" };

	return async (args, cwd) => {
		let child: Bun.Subprocess<"ignore", "pipe", "ignore">;
		try {
			child = Bun.spawn(["git", ...args], {
				cwd,
				env: childEnv,
				stdin: "ignore",
				stdout: "pipe",
				stderr: "ignore",
			});
		} catch {
			return failed; // git is not installed, or the directory is gone
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<"timeout">((resolve) => {
			timer = setTimeout(() => resolve("timeout"), timeoutMs);
		});
		const work = (async () => {
			const out = await readCapped(child.stdout, LIMITS.lockFileBytes);
			if (out === "too-long") {
				child.kill("SIGKILL");
				return failed;
			}
			const code = await child.exited;
			return code === 0 ? { ok: true, stdout: decode(out) } : failed;
		})();
		try {
			const result = await Promise.race([work, timeout]);
			if (result === "timeout") {
				child.kill("SIGKILL");
				work.catch(() => undefined);
				return failed;
			}
			return result;
		} catch {
			child.kill("SIGKILL");
			return failed;
		} finally {
			clearTimeout(timer);
		}
	};
}

/** The Seam over this process. */
export function realSeam(): Seam {
	return {
		env: process.env,
		now: () => Date.now(),
		randomHex: (bytes) => randomBytes(bytes).toString("hex"),
		cwd: () => process.cwd(),
		isInteractive: () =>
			Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY),
		readStdin: makeReadStdin(() => Bun.stdin.stream(), LIMITS.stdinReadMs),
		fs: realFs,
		os: {
			homeDir: () => os.homedir(),
			hostName: () => os.hostname(),
			userName: () => {
				try {
					return os.userInfo().username;
				} catch {
					return process.env.USER ?? "";
				}
			},
			addresses: () =>
				Object.values(os.networkInterfaces()).flatMap((list) =>
					(list ?? []).map((entry) => entry.address),
				),
		},
		git: realGit(),
		runtime: () => ({
			bunPath: process.execPath,
			entryPath: path.join(import.meta.dir, "main.ts"),
			bunVersion: Bun.version,
		}),
	};
}
