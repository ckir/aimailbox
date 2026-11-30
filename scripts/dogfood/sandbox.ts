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

/**
 * The size of each tmpfs (the home and /tmp), 256 MiB, passed as bwrap's `--size` right before
 * `--tmpfs` (capstone open question 3; MEASURED 2026-11-29, bubblewrap 0.11.1: `df` showed
 * 268435456 bytes instead of the host's half of RAM, and a write past a 1 MiB cap failed with
 * "No space left on device"). Without it an all-approvals agent could fill RAM through them.
 */
export const TMPFS_SIZE_BYTES = 256 * 1024 * 1024;

export type SandboxOptions = {
	harness: "claude" | "agy";
	home: string;
	/** The scratch root. It is never bound itself (fix round 1, IMPORTANT 1; facts F15). */
	scratch: string;
	checkout: string;
	env: Readonly<Record<string, string>>;
	/** Required for agy: bound read-write at <home>/.local/share/keyrings (facts F9 addendum). */
	keyringDir?: string;
	/** This bwrap start's own working directory under <scratch>/work, the only writable work bind. */
	workDir: string;
	/**
	 * The owner's uid and gid, passed as `--uid`/`--gid` (capstone AB-1, facts F9 addendum): inside
	 * pasta's namespace bwrap would otherwise run the command as uid 0.
	 */
	uid: number;
	gid: number;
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

/** `path` is `root` or lies under it. */
export function within(path: string, root: string): boolean {
	return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** `path` is `root`, lies under it, or is an ancestor of it. */
function touches(path: string, root: string): boolean {
	return within(path, root) || within(root, path);
}

/**
 * Paths the sandbox must never mount, nor anything under them nor any ancestor of them (fix round
 * 1, IMPORTANT 2): the owner's runtime directory and session bus, and the system bus. `/var/run`
 * is a link to `/run` on this machine (measured): as a spelling it is refused before resolving;
 * after resolving only `/run/user` and `/run/dbus` are compared, because `/etc/resolv.conf`
 * resolves into `/run/systemd/...` (measured) and must stay bindable.
 */
export const FORBIDDEN_SPELLINGS = [
	"/run/user",
	"/run/dbus",
	"/var/run",
] as const;
export const FORBIDDEN_RESOLVED = ["/run/user", "/run/dbus"] as const;

/** Why a path given for a mount source is refused by its spelling, or undefined. */
export function spellingProblem(
	path: string,
	home: string,
): string | undefined {
	for (const root of FORBIDDEN_SPELLINGS) {
		if (touches(path, root))
			return `${path} is, contains or lies under ${root}`;
	}
	if (path === "/" || path === "/tmp")
		return `${path} itself may not be mounted`;
	if (within(home, path))
		return `${path} is the home directory or an ancestor of it`;
	return undefined;
}

/** Why a resolved mount source is refused, or undefined. */
export function resolvedProblem(
	path: string,
	home: string,
): string | undefined {
	for (const root of FORBIDDEN_RESOLVED) {
		if (touches(path, root))
			return `resolves to ${path}, which touches ${root}`;
	}
	if (path === "/" || path === "/tmp") return `resolves to ${path}`;
	if (within(home, path))
		return `resolves to the home directory or an ancestor of it`;
	return undefined;
}

function checkedPath(label: string, path: string): string {
	if (path.length === 0 || !isAbsolute(path)) {
		throw new Error(`${label} must be an absolute path`);
	}
	return normalize(path).replace(/\/+$/, "") || "/";
}

function checkedId(label: string, value: number): string {
	if (!Number.isSafeInteger(value) || value < 0) {
		throw new Error(`${label} must be a non-negative integer`);
	}
	return String(value);
}

function checkedMount(label: string, path: string, home: string): string {
	const p = checkedPath(label, path);
	const problem = spellingProblem(p, home);
	if (problem !== undefined) throw new Error(`${label}: ${problem}`);
	return p;
}

/**
 * How the host checks a mount source before every bwrap start (fix round 1, IMPORTANT 1 (b)):
 * `dir` and `file` must exist as that kind, not be a symlink, and resolve to themselves; `system`
 * (only the root-owned entries of SANDBOX_BINDS_COMMON) is exempt from the link rule, because
 * `/etc/resolv.conf` is a link on this machine (measured), and gets the resolved-path guard only.
 */
export type SourceCheck = "dir" | "file" | "system";
/** `rw`: a `--bind` source a sandbox can write; `ro`: read-only or an overlay source. */
export type MountSource = {
	path: string;
	check: SourceCheck;
	access: "rw" | "ro";
};

type Op = { args: string[]; source?: MountSource };

function bind(
	flag: "--bind" | "--ro-bind",
	src: string,
	dest: string,
	check: SourceCheck,
): Op {
	return {
		args: [flag, src, dest],
		source: { path: src, check, access: flag === "--bind" ? "rw" : "ro" },
	};
}

function overlay(dir: string): Op[] {
	return [
		{
			args: ["--overlay-src", dir],
			source: { path: dir, check: "dir", access: "ro" },
		},
		{ args: ["--tmp-overlay", dir] },
	];
}

/** The validated layout of one sandbox, as one list: `bwrapArgs` renders it, the host checks its sources. */
function sandboxOps(options: SandboxOptions): Op[] {
	const home = checkedPath("home", options.home);
	if (home === "/") throw new Error("home must not be /");
	const scratch = checkedMount("scratch", options.scratch, home);
	const checkout = checkedMount("checkout", options.checkout, home);
	if (within(scratch, checkout) || within(checkout, scratch)) {
		throw new Error(
			"scratch: the scratch root and the checkout may not contain each other",
		);
	}
	const paths = scratchPaths(scratch);
	const workDir = checkedMount("work directory", options.workDir, home);
	const uid = checkedId("uid", options.uid);
	const gid = checkedId("gid", options.gid);
	if (!within(workDir, paths.work) || workDir === paths.work) {
		throw new Error(`work directory must lie under ${paths.work}`);
	}

	// Facts F13: without --die-with-parent an inner process survives a kill of the outer bwrap
	// (for agy, an orphan agent with all approvals). It comes first, before every other option.
	const ops: Op[] = [{ args: ["--die-with-parent"] }, { args: ["--clearenv"] }];
	for (const [name, value] of Object.entries(options.env)) {
		ops.push({ args: ["--setenv", name, value] });
	}
	const size = String(TMPFS_SIZE_BYTES);
	ops.push(
		{ args: ["--size", size] },
		{ args: ["--tmpfs", home] },
		{ args: ["--size", size] },
		{ args: ["--tmpfs", "/tmp"] },
	);
	for (const entry of SANDBOX_BINDS_COMMON) {
		if (entry.kind === "ro-bind") {
			ops.push(bind("--ro-bind", entry.src, entry.dest, "system"));
		} else {
			ops.push({ args: ["--symlink", entry.src, entry.dest] });
		}
	}
	// The binary directories read-only (F9, "Directories the sandbox needs").
	for (const dir of [join(home, ".local", "bin"), join(home, ".bun")]) {
		ops.push(bind("--ro-bind", dir, dir, "dir"));
	}
	if (options.harness === "claude") {
		// F9 fenced block, the claude comment.
		const config = join(home, ".claude");
		const versions = join(home, ".local", "share", "claude");
		ops.push(
			...overlay(config),
			bind("--bind", paths.claudeProjects, join(config, "projects"), "dir"),
			bind("--bind", paths.claudeJson, join(home, ".claude.json"), "file"),
			bind("--ro-bind", versions, versions, "dir"),
		);
	} else {
		if (options.keyringDir === undefined) {
			throw new Error("agy needs a keyring directory");
		}
		const keyring = checkedMount("keyring directory", options.keyringDir, home);
		const keyringProblem = keyringLayoutProblem(keyring, scratch);
		if (keyringProblem !== undefined) throw new Error(keyringProblem);
		// F9 fenced block, the agy comment, plus the F9 addendum's private keyring binds.
		const config = join(home, ".gemini");
		const cli = join(config, "antigravity-cli");
		ops.push(
			...overlay(config),
			bind("--bind", paths.agyBrain, join(cli, "brain"), "dir"),
			bind("--bind", paths.agyConversations, join(cli, "conversations"), "dir"),
			bind("--ro-bind", "/etc/dbus-1", "/etc/dbus-1", "dir"),
			bind("--bind", keyring, join(home, ".local", "share", "keyrings"), "dir"),
		);
	}
	// Fix round 1, IMPORTANT 1 (a) and facts F16: the session's own work directory writable, the
	// shims read-only, and of the checkout only src and tsconfig.json, read-only. Never the
	// scratch root, the results file or the failures file.
	ops.push(
		bind("--bind", workDir, workDir, "dir"),
		bind("--ro-bind", paths.bin, paths.bin, "dir"),
		bind("--ro-bind", join(checkout, "src"), join(checkout, "src"), "dir"),
		bind(
			"--ro-bind",
			join(checkout, "tsconfig.json"),
			join(checkout, "tsconfig.json"),
			"file",
		),
		{ args: ["--proc", "/proc"] },
		{ args: ["--dev", "/dev"] },
		{ args: ["--unshare-all"] },
		{ args: ["--share-net"] },
		// Capstone AB-1, MEASURED 2026-11-29: under pasta, bwrap without these ran the command as
		// uid 0 (root); with them as the owner, as under plain bwrap, where F9 was measured.
		{ args: ["--uid", uid] },
		{ args: ["--gid", gid] },
	);
	return ops;
}

/**
 * Why a keyring directory would re-expose the scratch state, or undefined: it may not be or
 * contain the scratch root, and may not lie in the work, shims or other harness directories.
 */
export function keyringLayoutProblem(
	keyring: string,
	scratch: string,
): string | undefined {
	if (within(scratch, keyring)) {
		return "keyring directory: it may not be or contain the scratch root";
	}
	const paths = scratchPaths(scratch);
	for (const taken of [
		paths.work,
		paths.bin,
		paths.claudeDir,
		paths.agyBrain,
		paths.agyConversations,
		paths.claudeJson,
	]) {
		if (touches(keyring, taken)) {
			return `keyring directory: it may not touch ${taken}`;
		}
	}
	return undefined;
}

/** The bubblewrap arguments for one harness (facts F9, its addendum, F13, F15, F16). */
export function bwrapArgs(options: SandboxOptions): string[] {
	return sandboxOps(options).flatMap((op) => op.args);
}

/**
 * Facts F17: `--share-net` shares the HOST network namespace, where the owner's abstract unix
 * sockets live (the X server answered a connection from a sandbox). Every sandbox runs inside
 * pasta's private network namespace; bwrap's `--share-net` then shares that private namespace.
 * Outbound connections are not restricted, and this is not "outbound only": a host service that
 * listens on ALL interfaces can still be reached through a host address pasta does not copy into
 * the namespace (measured: a 0.0.0.0 listener was reachable via the docker0 bridge address while
 * 127.0.0.1 and the eth0 address were refused). `--` ends pasta's options. pasta prints a harmless "Couldn't get any
 * nameserver address" warning on its standard error with these options (measured); the runner
 * never reads that stream and does not treat it as a failure.
 */
export const PASTA_ARGS = [
	"pasta",
	"--config-net",
	// Facts F17 addendum: pasta's DEFAULT port forwarding exposed the host's 127.0.0.1 services
	// to the sandbox and published sandbox listeners on every host interface. All of it is off:
	"-t",
	"none", // no TCP listener of the sandbox published on the host
	"-u",
	"none", // no UDP listener of the sandbox published on the host
	"-T",
	"none", // no host TCP port forwarded into the sandbox
	"-U",
	"53", // only UDP 53, so DNS reaches the host resolver stub (measured working)
	"--no-map-gw", // the gateway address is not mapped to the host's loopback
	"--",
] as const;

/**
 * The one builder of a full sandbox command line (facts F17, F13): pasta, then bwrap with
 * `--die-with-parent` as its first option, then `--` and the command.
 */
export function sandboxCommand(
	options: SandboxOptions,
	command: readonly string[],
): string[] {
	return [...PASTA_ARGS, "bwrap", ...bwrapArgs(options), "--", ...command];
}

/** Every host path `bwrapArgs` mounts, with how the host must check it before the start. */
export function mountSources(options: SandboxOptions): MountSource[] {
	return sandboxOps(options).flatMap((op) =>
		op.source === undefined ? [] : [op.source],
	);
}

/** What the host check needs to know about a path, without following a link. */
export type PathInfo = {
	kind: "dir" | "file" | "symlink" | "other";
	uid: number;
	mode: number;
};

export type PathProbe = {
	lstat(path: string): PathInfo | undefined;
	realpath(path: string): string | undefined;
};

/**
 * The host check before every bwrap start (fix round 1, IMPORTANT 1 (b) and IMPORTANT 2): each
 * source must resolve, must not touch the forbidden runtime paths before or after resolving, and
 * (except `system` sources) must be a real `dir` or `file` that resolves to itself. Returns the
 * refusal, or undefined.
 */
export function mountProblem(
	sources: readonly MountSource[],
	home: string,
	probe: PathProbe,
): string | undefined {
	for (const source of sources) {
		const spelled = spellingProblem(source.path, home);
		if (spelled !== undefined) return `refused mount source: ${spelled}`;
		const resolved = probe.realpath(source.path);
		if (resolved === undefined) {
			return `refused mount source: ${source.path} does not exist`;
		}
		const problem = resolvedProblem(resolved, home);
		if (problem !== undefined) {
			return `refused mount source: ${source.path} ${problem}`;
		}
		if (source.check === "system") continue;
		const info = probe.lstat(source.path);
		if (info === undefined || info.kind !== source.check) {
			return `refused mount source: ${source.path} is not a real ${source.check === "dir" ? "directory" : "file"}${info?.kind === "symlink" ? " (a symlink)" : ""}`;
		}
		if (resolved !== source.path) {
			return `refused mount source: ${source.path} resolves to another path`;
		}
	}
	return undefined;
}

/**
 * A directory that only this user may use (fix round 1, IMPORTANT 1 (d)): a real directory, not a
 * link, owned by `uid`, with no group or other permission bits, resolving to itself.
 */
export function privateDirProblem(
	label: string,
	path: string,
	uid: number,
	probe: PathProbe,
): string | undefined {
	const info = probe.lstat(path);
	if (info === undefined) return `${label} ${path} does not exist`;
	if (info.kind !== "dir") {
		return `${label} ${path} is not a real directory${info.kind === "symlink" ? " (a symlink)" : ""}`;
	}
	if (info.uid !== uid) return `${label} ${path} is owned by another user`;
	if ((info.mode & 0o077) !== 0) {
		return `${label} ${path} has group or other permission bits (it must be mode 0700)`;
	}
	if (probe.realpath(path) !== path) {
		return `${label} ${path} resolves to another path`;
	}
	return undefined;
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
