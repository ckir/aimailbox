// The injected-I/O seam. Every client file except seam-real.ts and main.ts reaches the
// environment, the clock, randomness, the file system, the operating system and git only
// through a Seam, so a test can supply all of them.

export type CommandResult = { text: string; exit: 0 | 1 | 2 | 3 };

/**
 * What `fs.remove` throws for a symbolic link, a directory or a FIFO at the path (also one swapped
 * in between a caller's check and the unlink). Only this is a refusal for a caller (capstone OQ1);
 * any other throw (EACCES, EROFS, EBUSY, a missing path) is a failure of the client.
 */
export class NotARegularFile extends Error {
	constructor() {
		super("not a regular file");
		this.name = "NotARegularFile";
	}
}

/** What `fs.kind` reports about an entry, without following a symbolic link. */
export type EntryKind = "missing" | "file" | "directory" | "symlink" | "other";

/** The running client: the bun that runs it, the entry file it was started from, bun's version. */
export type Runtime = {
	bunPath: string;
	entryPath: string;
	bunVersion: string;
};

export type Seam = {
	readonly env: Readonly<Record<string, string | undefined>>;
	/** Milliseconds since the epoch. */
	now(): number;
	/** `bytes` random bytes as lower-case hexadecimal (2 * bytes characters). */
	randomHex(bytes: number): string;
	cwd(): string;
	/** True when standard input and standard output are both terminals. */
	isInteractive(): boolean;
	/**
	 * The text standard input holds once it ends; `"too-long"` over `maxBytes`; `"timeout"` when
	 * it did not end within the read deadline (any partial text is discarded).
	 */
	readStdin(
		maxBytes: number,
	): Promise<{ text: string } | "too-long" | "timeout">;
	fs: {
		/**
		 * The text of a regular file; `undefined` when it is missing, `"too-long"` over the cap.
		 * THROWS `Error("not a regular file")` for a directory, FIFO or device. Every caller
		 * fails closed on the throw.
		 */
		readText(
			path: string,
			maxBytes: number,
		): Promise<string | undefined | "too-long">;
		writeTextAtomic(path: string, text: string, mode: number): Promise<void>;
		/** Creates an empty file with exactly `mode`: true when this call created it, false when it already existed; other errors throw. */
		createExclusive(path: string, mode: number): Promise<boolean>;
		mkdirp(path: string, mode: number): Promise<void>;
		realPath(path: string): Promise<string | undefined>;
		exists(path: string): Promise<boolean>;
		/**
		 * True for any entry at `path` without following a symbolic link: a file, a directory,
		 * a FIFO, a live or a dangling link. False when it is missing (ENOENT, ENOTDIR); any other
		 * error throws.
		 */
		entryExists(path: string): Promise<boolean>;
		/**
		 * What is at `path`, without following a symbolic link (`lstat`): `"missing"` (ENOENT,
		 * ENOTDIR), `"file"`, `"directory"`, `"symlink"` (live or dangling) or `"other"` (a FIFO,
		 * a socket, a device). Any other error throws.
		 */
		kind(path: string): Promise<EntryKind>;
		/**
		 * Removes a regular file and nothing else. THROWS `NotARegularFile` for a symbolic link, a
		 * directory or a FIFO, and then does nothing; any other failure (a missing path, EACCES,
		 * EROFS) throws the underlying error, which callers do not take for a refusal.
		 */
		remove(path: string): Promise<void>;
	};
	os: {
		homeDir(): string;
		hostName(): string;
		userName(): string;
		addresses(): string[];
	};
	/** Runs `git <args>` in `cwd`; a failure or a timeout is `{ ok: false, stdout: "" }`. */
	git(
		args: readonly string[],
		cwd: string,
	): Promise<{ ok: boolean; stdout: string }>;
	/** The bun, the entry file and the bun version of this running client. */
	runtime(): Runtime;
};
