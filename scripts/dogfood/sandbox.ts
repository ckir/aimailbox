// The dogfood sandbox (design 7; Task 0 facts file F9 and its addendum). Test-only tooling.
//
// `bwrapArgs` is pure: it builds the bubblewrap argument list and never reads the caller's
// environment. The environment inside the sandbox is exactly `options.env`, after `--clearenv`.
// It never mounts the home directory itself (only a tmpfs over it) and never anything under
// /run/user, where the owner's session bus lives: `agy` gets a private bus and keyring instead.

import { isAbsolute, join, normalize } from "node:path";

// SANDBOX_BINDS: measured for Claude Code on 2026-11-29 (facts file F9, the fenced block, copied
// verbatim). The agy additions are the F9 addendum's, in AGY_* below.
export const SANDBOX_BINDS_COMMON = [
	{ kind: "ro-bind", src: "/usr", dest: "/usr" },
	{ kind: "symlink", src: "usr/bin", dest: "/bin" },
	{ kind: "symlink", src: "usr/lib", dest: "/lib" },
	{ kind: "symlink", src: "usr/lib64", dest: "/lib64" },
	{ kind: "symlink", src: "usr/sbin", dest: "/sbin" },
	{ kind: "ro-bind", src: "/etc/resolv.conf", dest: "/etc/resolv.conf" },
	{ kind: "ro-bind", src: "/etc/ssl", dest: "/etc/ssl" },
	{
		kind: "ro-bind",
		src: "/etc/ca-certificates",
		dest: "/etc/ca-certificates",
	},
	{ kind: "ro-bind", src: "/etc/hosts", dest: "/etc/hosts" },
	{ kind: "ro-bind", src: "/etc/nsswitch.conf", dest: "/etc/nsswitch.conf" },
	{ kind: "ro-bind", src: "/etc/passwd", dest: "/etc/passwd" },
	{ kind: "ro-bind", src: "/etc/group", dest: "/etc/group" },
] as const;

/**
 * The unlock password of the PRIVATE keyring inside the sandbox (facts F9 addendum). It must be
 * non-empty: with an empty one gnome-keyring-daemon keeps the collection in memory only and the
 * agy login is lost. It protects nothing but that one credential, and is never printed.
 */
export const KEYRING_PASSWORD = "dogfood-private";

export type SandboxOptions = {
	harness: "claude" | "agy";
	home: string;
	scratch: string;
	checkout: string;
	env: Readonly<Record<string, string>>;
	/** Required for agy: bound read-write at <home>/.local/share/keyrings (facts F9 addendum). */
	keyringDir?: string;
};

/** Where the harnesses' scratch state lives under the scratch root. */
export type ScratchPaths = {
	/** The scorer's --claude-dir: the transcripts are in its `projects` folder. */
	claudeDir: string;
	claudeProjects: string;
	claudeJson: string;
	/** The scorer's --agy-brain. */
	agyBrain: string;
	agyConversations: string;
	bin: string;
	work: string;
};

export function scratchPaths(scratch: string): ScratchPaths {
	const claudeDir = join(scratch, "claude");
	return {
		claudeDir,
		claudeProjects: join(claudeDir, "projects"),
		claudeJson: join(scratch, "claude.json"),
		agyBrain: join(scratch, "agy-brain"),
		agyConversations: join(scratch, "agy-conv"),
		bin: join(scratch, "bin"),
		work: join(scratch, "work"),
	};
}

function within(path: string, root: string): boolean {
	return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

function checkedPath(label: string, path: string): string {
	if (path.length === 0 || !isAbsolute(path)) {
		throw new Error(`${label} must be an absolute path`);
	}
	return normalize(path).replace(/\/+$/, "") || "/";
}

/** A mounted host path may not be the home, an ancestor of it, or under /run/user. */
function checkedMount(label: string, path: string, home: string): string {
	const p = checkedPath(label, path);
	if (within(home, p)) {
		throw new Error(`${label} would expose the whole home directory`);
	}
	if (within(p, "/run/user")) {
		throw new Error(`${label} is under /run/user (the owner's session bus)`);
	}
	return p;
}

/** The bubblewrap arguments for one harness (facts F9 and its addendum). */
export function bwrapArgs(options: SandboxOptions): string[] {
	const home = checkedPath("home", options.home);
	if (home === "/") throw new Error("home must not be /");
	const scratch = checkedMount("scratch", options.scratch, home);
	const checkout = checkedMount("checkout", options.checkout, home);
	const paths = scratchPaths(scratch);

	// Facts F13: without --die-with-parent an inner process survives a kill of the outer bwrap
	// (for agy, an orphan agent with all approvals). It comes first, before every other option.
	const args: string[] = ["--die-with-parent", "--clearenv"];
	for (const [name, value] of Object.entries(options.env)) {
		args.push("--setenv", name, value);
	}
	args.push("--tmpfs", home, "--tmpfs", "/tmp");
	for (const bind of SANDBOX_BINDS_COMMON) {
		args.push(`--${bind.kind}`, bind.src, bind.dest);
	}
	// The binary directories read-only (F9, "Directories the sandbox needs").
	for (const dir of [join(home, ".local", "bin"), join(home, ".bun")]) {
		args.push("--ro-bind", dir, dir);
	}
	if (options.harness === "claude") {
		// F9 fenced block, the claude comment.
		const config = join(home, ".claude");
		const versions = join(home, ".local", "share", "claude");
		args.push(
			"--overlay-src",
			config,
			"--tmp-overlay",
			config,
			"--bind",
			paths.claudeProjects,
			join(config, "projects"),
			"--bind",
			paths.claudeJson,
			join(home, ".claude.json"),
			"--ro-bind",
			versions,
			versions,
		);
	} else {
		if (options.keyringDir === undefined) {
			throw new Error("agy needs a keyring directory");
		}
		const keyring = checkedMount("keyring directory", options.keyringDir, home);
		// F9 fenced block, the agy comment, plus the F9 addendum's private keyring binds.
		const config = join(home, ".gemini");
		const cli = join(config, "antigravity-cli");
		args.push(
			"--overlay-src",
			config,
			"--tmp-overlay",
			config,
			"--bind",
			paths.agyBrain,
			join(cli, "brain"),
			"--bind",
			paths.agyConversations,
			join(cli, "conversations"),
			"--ro-bind",
			"/etc/dbus-1",
			"/etc/dbus-1",
			"--bind",
			keyring,
			join(home, ".local", "share", "keyrings"),
		);
	}
	args.push(
		"--bind",
		scratch,
		scratch,
		"--ro-bind",
		checkout,
		checkout,
		"--proc",
		"/proc",
		"--dev",
		"/dev",
		"--unshare-all",
		"--share-net",
	);
	return args;
}

/**
 * The agy session command inside the sandbox (facts F9 addendum): a private session bus, the
 * private keyring unlocked with the constant, then `exec agy` with `agyArgs` passed as positional
 * parameters, so no prompt text is ever parsed by the shell.
 */
export function agyCommand(agyArgs: readonly string[]): string[] {
	return [
		"dbus-run-session",
		"--",
		"sh",
		"-c",
		`printf ${KEYRING_PASSWORD} | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1; exec agy "$@"`,
		"sh",
		...agyArgs,
	];
}
