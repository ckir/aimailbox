// Test helpers: a Seam over a temporary directory. The file system and git are the real
// ones from seam-real.ts; the clock, randomness, terminal flag and operating-system facts
// are fixed so that every printed text is deterministic.

import type { Runtime, Seam } from "./seam.ts";
import * as seamReal from "./seam-real.ts";

/** What the test seam's real git gets on top of the real seam's variables. */
export const TEST_GIT_ENV: Readonly<Record<string, string>> = {
	GIT_CONFIG_NOSYSTEM: "1",
};

/** The fixed clock of a test seam, in milliseconds. */
export const TEST_NOW = 1_700_000_000_000;

export type TestSeamOptions = {
	/** The environment the client sees; empty when omitted. */
	env?: Readonly<Record<string, string | undefined>>;
	/** The working directory; the temporary directory itself when omitted. */
	cwd?: string;
	/** The home directory; `<dir>/home` when omitted. */
	homeDir?: string;
	/** A scripted git in place of the real one. */
	git?: Seam["git"];
	/** The text standard input holds; empty when omitted. */
	stdin?: string;
	/** A standard input that never ends: `readStdin` returns `"timeout"` at once (a test never waits for the deadline). */
	stdinNeverEnds?: boolean;
	interactive?: boolean;
	hostName?: string;
	userName?: string;
	addresses?: string[];
	/** The running client; bun 1.4.4 at `/opt/bun/bin/bun` and `<dir>/checkout/src/client/main.ts` when omitted. */
	runtime?: Runtime;
};

export type TestSeam = Seam & {
	setInteractive(value: boolean): void;
	setStdin(text: string): void;
	/** Makes the standard input one that never ends; `setStdin` makes it end again. */
	setStdinNeverEnds(): void;
	setNow(ms: number): void;
};

/** `00..01`, `00..02`, ... as `bytes` bytes of hexadecimal. */
function countingHex(): (bytes: number) => string {
	let count = 0;
	return (bytes) => {
		count += 1;
		const width = bytes * 2;
		return width <= 0
			? ""
			: count.toString(16).padStart(width, "0").slice(-width);
	};
}

export function testSeam(dir: string, options: TestSeamOptions = {}): TestSeam {
	let interactive = options.interactive ?? false;
	let stdin = options.stdin ?? "";
	let neverEnds = options.stdinNeverEnds ?? false;
	let now = TEST_NOW;
	const homeDir = options.homeDir ?? `${dir}/home`;
	return {
		env: options.env ?? {},
		now: () => now,
		randomHex: countingHex(),
		cwd: () => options.cwd ?? dir,
		isInteractive: () => interactive,
		async readStdin(maxBytes) {
			if (neverEnds) return "timeout";
			return new TextEncoder().encode(stdin).byteLength > maxBytes
				? "too-long"
				: { text: stdin };
		},
		fs: seamReal.realFs,
		os: {
			homeDir: () => homeDir,
			hostName: () => options.hostName ?? "testhost",
			userName: () => options.userName ?? "testuser",
			addresses: () => options.addresses ?? ["192.0.2.7"],
		},
		// git sees PATH and the test home only, so a developer's global git settings never leak
		// in, and no system configuration (/etc/gitconfig) can change a fixture
		git:
			options.git ??
			seamReal.realGit({
				env: { PATH: process.env.PATH, HOME: homeDir },
				extraEnv: TEST_GIT_ENV,
			}),
		runtime: () =>
			options.runtime ?? {
				bunPath: "/opt/bun/bin/bun",
				entryPath: `${dir}/checkout/src/client/main.ts`,
				bunVersion: "1.4.4",
			},
		setInteractive(value) {
			interactive = value;
		},
		setStdin(text) {
			stdin = text;
			neverEnds = false;
		},
		setStdinNeverEnds() {
			neverEnds = true;
		},
		setNow(ms) {
			now = ms;
		},
	};
}
