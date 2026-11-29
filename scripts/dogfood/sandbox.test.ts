import { afterEach, describe, expect, test } from "bun:test";
import {
	agyCommand,
	bwrapArgs,
	KEYRING_PASSWORD,
	type MountSource,
	mountProblem,
	mountSources,
	type PathInfo,
	type PathProbe,
	privateDirProblem,
	SANDBOX_BINDS_COMMON,
	type SandboxOptions,
	sandboxCommand,
	scratchPaths,
	TMPFS_SIZE_BYTES,
} from "./sandbox.ts";

const HOME = "/home/tester";
const SCRATCH = "/tmp/aimailbox-dogfood";
const CHECKOUT = "/home/tester/src/aimailbox";
const KEYRING = "/tmp/aimailbox-dogfood/agy-keyring";
const WORK = `${SCRATCH}/work/claude-grid-table-0-1`;

/** The options, with the work directory under whatever scratch root is given. */
function options(
	harness: "claude" | "agy",
	extra: Partial<SandboxOptions> = {},
): SandboxOptions {
	const scratch = extra.scratch ?? SCRATCH;
	return {
		harness,
		home: HOME,
		scratch,
		checkout: CHECKOUT,
		env: { PATH: "/usr/bin:/bin", HOME, LANG: "C.UTF-8" },
		keyringDir: KEYRING,
		workDir: `${scratch}/work/claude-grid-table-0-1`,
		uid: 1001,
		gid: 1002,
		...extra,
	};
}

/** A host where every path is a real directory owned by 1001, except what a test plants. */
function probe(
	planted: Readonly<Record<string, PathInfo | undefined>> = {},
	resolved: Readonly<Record<string, string | undefined>> = {},
): PathProbe {
	return {
		lstat(path) {
			if (path in planted) return planted[path];
			const file =
				path.endsWith(".json") ||
				[
					"/etc/resolv.conf",
					"/etc/hosts",
					"/etc/nsswitch.conf",
					"/etc/passwd",
					"/etc/group",
				].includes(path);
			return { kind: file ? "file" : "dir", uid: 1001, mode: 0o40700 };
		},
		realpath(path) {
			if (path in resolved) return resolved[path];
			// measured on this machine: /etc/resolv.conf is a link into /run/systemd
			if (path === "/etc/resolv.conf") {
				return "/run/systemd/resolve/stub-resolv.conf";
			}
			return path;
		},
	};
}

const LINK: PathInfo = { kind: "symlink", uid: 1001, mode: 0o120777 };

/**
 * pasta with every port forwarding off (facts F17 addendum, measured): no sandbox listener published
 * (-t none, -u none), no host port forwarded in (-T none), only UDP 53 for DNS (-U 53), and the
 * gateway not mapped to the host's loopback (--no-map-gw).
 */
const PASTA_HEAD = [
	"pasta",
	"--config-net",
	"-t",
	"none",
	"-u",
	"none",
	"-T",
	"none",
	"-U",
	"53",
	"--no-map-gw",
	"--",
];

type Op = { flag: string; values: string[] };

const ARITY: Readonly<Record<string, number>> = {
	"--clearenv": 0,
	"--setenv": 2,
	"--tmpfs": 1,
	"--size": 1,
	"--ro-bind": 2,
	"--bind": 2,
	"--symlink": 2,
	"--overlay-src": 1,
	"--tmp-overlay": 1,
	"--proc": 1,
	"--dev": 1,
	"--unshare-all": 0,
	"--share-net": 0,
	"--uid": 1,
	"--gid": 1,
	"--die-with-parent": 0,
};

/** Splits a bwrap argument list into flags with their values; an unknown flag throws. */
function ops(args: string[]): Op[] {
	const out: Op[] = [];
	let i = 0;
	while (i < args.length) {
		const flag = args[i] ?? "";
		const arity = ARITY[flag];
		if (arity === undefined) throw new Error(`unexpected argument ${flag}`);
		const values = args.slice(i + 1, i + 1 + arity);
		if (values.length !== arity) throw new Error(`${flag} is missing a value`);
		out.push({ flag, values });
		i += 1 + arity;
	}
	return out;
}

/** Every path a mount option names, as [source or undefined, destination]. */
function mounts(list: Op[]): { flag: string; src?: string; dest: string }[] {
	const out: { flag: string; src?: string; dest: string }[] = [];
	for (const op of list) {
		const [a = "", b = ""] = op.values;
		if (op.flag === "--bind" || op.flag === "--ro-bind") {
			out.push({ flag: op.flag, src: a, dest: b });
		} else if (op.flag === "--symlink") {
			out.push({ flag: op.flag, dest: b });
		} else if (op.flag === "--overlay-src") {
			out.push({ flag: op.flag, src: a, dest: a });
		} else if (
			op.flag === "--tmp-overlay" ||
			op.flag === "--tmpfs" ||
			op.flag === "--proc" ||
			op.flag === "--dev"
		) {
			out.push({ flag: op.flag, dest: a });
		}
	}
	return out;
}

function indexOfOp(list: Op[], flag: string, first?: string): number {
	return list.findIndex(
		(op) => op.flag === flag && (first === undefined || op.values[0] === first),
	);
}

function under(path: string, root: string): boolean {
	return path === root || path.startsWith(`${root}/`);
}

const saved = process.env.GITHUB_TOKEN;
afterEach(() => {
	if (saved === undefined) delete process.env.GITHUB_TOKEN;
	else process.env.GITHUB_TOKEN = saved;
});

describe("bwrapArgs, both harnesses", () => {
	for (const harness of ["claude", "agy"] as const) {
		test(`${harness}: the first argument is --die-with-parent (facts F13), then --clearenv`, () => {
			const args = bwrapArgs(options(harness));
			expect<string | undefined>(args[0]).toBe("--die-with-parent");
			expect<string | undefined>(args[1]).toBe("--clearenv");
			expect<number>(args.filter((a) => a === "--die-with-parent").length).toBe(
				1,
			);
		});

		test(`${harness}: --setenv names are exactly the keys of options.env, with their values`, () => {
			const env = { PATH: "/a:/b", HOME, LANG: "C.UTF-8", EXTRA_NAME: "x y" };
			const list = ops(bwrapArgs(options(harness, { env })));
			const set = list.filter((op) => op.flag === "--setenv");
			expect<string[]>(set.map((op) => op.values[0] ?? "").sort()).toEqual(
				Object.keys(env).sort(),
			);
			for (const op of set) {
				const [name = "", value] = op.values;
				expect<string | undefined>(value).toBe(env[name as keyof typeof env]);
			}
			const clear = indexOfOp(list, "--clearenv");
			for (const op of set) {
				expect<boolean>(list.indexOf(op) > clear).toBe(true);
			}
		});

		test(`${harness}: a variable in the caller's process.env never appears`, () => {
			process.env.GITHUB_TOKEN = "plain-words-that-must-stay-outside";
			const args = bwrapArgs(options(harness));
			expect<boolean>(args.includes("GITHUB_TOKEN")).toBe(false);
			expect<boolean>(
				args.some((a) => a.includes("plain-words-that-must-stay-outside")),
			).toBe(false);
		});

		test(`${harness}: tmpfs over the home and /tmp, before anything mounted below them`, () => {
			const list = ops(bwrapArgs(options(harness)));
			const home = indexOfOp(list, "--tmpfs", HOME);
			const tmp = indexOfOp(list, "--tmpfs", "/tmp");
			expect<boolean>(home >= 0 && tmp >= 0).toBe(true);
			list.forEach((op, i) => {
				if (op.flag === "--tmpfs") return;
				for (const m of mounts([op])) {
					if (under(m.dest, HOME)) expect<boolean>(i > home).toBe(true);
					if (under(m.dest, "/tmp")) expect<boolean>(i > tmp).toBe(true);
				}
			});
		});

		test(`${harness}: every tmpfs (the home and /tmp) is capped at 256 MiB by --size right before it (capstone open question 3)`, () => {
			expect<number>(TMPFS_SIZE_BYTES).toBe(256 * 1024 * 1024);
			const list = ops(bwrapArgs(options(harness)));
			const tmpfs = list
				.map((op, i) => ({ op, i }))
				.filter(({ op }) => op.flag === "--tmpfs");
			expect<string[]>(tmpfs.map(({ op }) => op.values[0] ?? "")).toEqual([
				HOME,
				"/tmp",
			]);
			for (const { i } of tmpfs) {
				expect<unknown>(list[i - 1]).toEqual({
					flag: "--size",
					values: ["268435456"],
				});
			}
			expect<number>(list.filter((op) => op.flag === "--size").length).toBe(2);
		});

		test(`${harness}: nothing is mounted at the home itself except the tmpfs, and no source is the home or above it`, () => {
			const all = mounts(ops(bwrapArgs(options(harness))));
			for (const m of all) {
				if (m.flag !== "--tmpfs") expect<string>(m.dest).not.toBe(HOME);
				if (m.src !== undefined) {
					expect<boolean>(under(HOME, m.src)).toBe(false);
				}
			}
		});

		test(`${harness}: nothing under /run/user (the owner's bus) is mounted`, () => {
			const args = bwrapArgs(options(harness));
			for (const m of mounts(ops(args))) {
				expect<boolean>(under(m.dest, "/run/user")).toBe(false);
				if (m.src !== undefined) {
					expect<boolean>(under(m.src, "/run/user")).toBe(false);
				}
			}
			expect<boolean>(args.some((a) => a.includes("/run/user"))).toBe(false);
		});

		test(`${harness}: the network isolation is pasta's private namespace; bwrap's --share-net only shares that (facts F17)`, () => {
			const command = sandboxCommand(options(harness), [
				"/bin/sh",
				"-c",
				"echo",
			]);
			expect<string[]>(command.slice(0, PASTA_HEAD.length + 3)).toEqual([
				...PASTA_HEAD,
				"bwrap",
				"--die-with-parent",
				"--clearenv",
			]);
			expect<boolean>(command.includes("--unshare-net")).toBe(false);
			expect<number>(command.filter((a) => a === "--share-net").length).toBe(1);
			expect<boolean>(
				command.indexOf("--share-net") > command.indexOf("bwrap"),
			).toBe(true);
			expect<boolean>(
				command.indexOf("--share-net") > command.indexOf("--unshare-all"),
			).toBe(true);
			expect<number>(command.filter((a) => a === "pasta").length).toBe(1);
		});

		test(`${harness}: bwrap runs the command as the owner's uid and gid, given right after --unshare-all --share-net (capstone AB-1)`, () => {
			const list = ops(bwrapArgs(options(harness)));
			const flags = list.map((op) => op.flag);
			const at = flags.indexOf("--unshare-all");
			expect<unknown>(list.slice(at)).toEqual([
				{ flag: "--unshare-all", values: [] },
				{ flag: "--share-net", values: [] },
				{ flag: "--uid", values: ["1001"] },
				{ flag: "--gid", values: ["1002"] },
			]);
			expect<number>(flags.filter((f) => f === "--uid").length).toBe(1);
			expect<number>(flags.filter((f) => f === "--gid").length).toBe(1);
		});

		test(`${harness}: a uid or gid that is not a non-negative integer is refused`, () => {
			for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
				expect(() => bwrapArgs(options(harness, { uid: bad }))).toThrow("uid");
				expect(() => bwrapArgs(options(harness, { gid: bad }))).toThrow("gid");
			}
		});

		test(`${harness}: pasta forwards no ports either way and does not map the gateway to the host loopback (facts F17 addendum)`, () => {
			const command = sandboxCommand(options(harness), [
				"/bin/sh",
				"-c",
				"echo",
			]);
			const pasta = command.slice(0, command.indexOf("bwrap"));
			const value = (flag: string) => pasta[pasta.indexOf(flag) + 1];
			expect<string | undefined>(value("-t")).toBe("none");
			expect<string | undefined>(value("-u")).toBe("none");
			expect<string | undefined>(value("-T")).toBe("none");
			expect<string | undefined>(value("-U")).toBe("53");
			expect<boolean>(pasta.includes("--no-map-gw")).toBe(true);
			for (const flag of [
				"--map-host-loopback",
				"--map-guest-addr",
				"-a",
				"--address",
			]) {
				expect<boolean>(pasta.includes(flag)).toBe(false);
			}
			expect<string | undefined>(pasta.at(-1)).toBe("--");
		});

		test(`${harness}: sandboxCommand is pasta, then exactly bwrapArgs, then -- and the command`, () => {
			const input = options(harness);
			const inner = ["claude", "-p", "--looks-like-a-flag"];
			expect<string[]>(sandboxCommand(input, inner)).toEqual([
				...PASTA_HEAD,
				"bwrap",
				...bwrapArgs(input),
				"--",
				...inner,
			]);
		});

		test(`${harness}: mountSources marks the --bind sources rw and every other source ro`, () => {
			const input = options(harness);
			const writable = ops(bwrapArgs(input))
				.filter((op) => op.flag === "--bind")
				.map((op) => op.values[0] ?? "");
			const rw = mountSources(input)
				.filter((s) => s.access === "rw")
				.map((s) => s.path);
			expect<string[]>([...rw].sort()).toEqual([...writable].sort());
			expect<boolean>(
				mountSources(input).every(
					(s) => s.access === "rw" || s.access === "ro",
				),
			).toBe(true);
		});

		test(`${harness}: the common binds, in the facts file's order`, () => {
			const list = ops(bwrapArgs(options(harness)));
			let last = -1;
			for (const bind of SANDBOX_BINDS_COMMON) {
				const flag = bind.kind === "ro-bind" ? "--ro-bind" : "--symlink";
				const i = list.findIndex(
					(op) =>
						op.flag === flag &&
						op.values[0] === bind.src &&
						op.values[1] === bind.dest,
				);
				expect<boolean>(i > last).toBe(true);
				last = i;
			}
		});

		test(`${harness}: never the scratch root, the results or failures file, nor the whole checkout (fix round 1, IMPORTANT 1)`, () => {
			const args = bwrapArgs(options(harness));
			const sources = mounts(ops(args)).flatMap((m) =>
				m.src === undefined ? [] : [m.src],
			);
			for (const path of [
				SCRATCH,
				`${SCRATCH}/results.jsonl`,
				`${SCRATCH}/results.failures.jsonl`,
				`${SCRATCH}/work`,
				CHECKOUT,
				`${CHECKOUT}/docs`,
			]) {
				expect<boolean>(sources.includes(path)).toBe(false);
				expect<boolean>(args.includes(path)).toBe(false);
			}
		});

		test(`${harness}: the work directory writable, the shims and checkout src and tsconfig.json read-only (facts F16), /proc and /dev`, () => {
			const list = ops(bwrapArgs(options(harness)));
			const has = (flag: string, path: string) =>
				list.filter(
					(op) =>
						op.flag === flag && op.values[0] === path && op.values[1] === path,
				).length;
			expect<number>(has("--bind", WORK)).toBe(1);
			expect<number>(has("--ro-bind", `${SCRATCH}/bin`)).toBe(1);
			expect<number>(has("--ro-bind", `${CHECKOUT}/src`)).toBe(1);
			expect<number>(has("--ro-bind", `${CHECKOUT}/tsconfig.json`)).toBe(1);
			expect<boolean>(
				list.some(
					(op) =>
						op.flag === "--bind" &&
						(op.values[0] ?? "").startsWith(`${SCRATCH}/bin`),
				),
			).toBe(false);
			expect<boolean>(
				list.some(
					(op) =>
						op.flag === "--bind" && (op.values[0] ?? "").startsWith(CHECKOUT),
				),
			).toBe(false);
			expect<number>(indexOfOp(list, "--proc", "/proc") >= 0 ? 1 : 0).toBe(1);
			expect<number>(indexOfOp(list, "--dev", "/dev") >= 0 ? 1 : 0).toBe(1);
		});

		test(`${harness}: every writable bind is the work directory or a fixed state directory`, () => {
			const writable = ops(bwrapArgs(options(harness)))
				.filter((op) => op.flag === "--bind")
				.map((op) => op.values[0] ?? "");
			const allowed =
				harness === "claude"
					? [WORK, `${SCRATCH}/claude/projects`, `${SCRATCH}/claude.json`]
					: [WORK, `${SCRATCH}/agy-brain`, `${SCRATCH}/agy-conv`, KEYRING];
			expect<string[]>(writable.sort()).toEqual(allowed.sort());
		});

		test(`${harness}: mountSources lists every bind and overlay source of the arguments`, () => {
			const input = options(harness);
			const listed = mountSources(input).map((s) => s.path);
			const fromArgs = mounts(ops(bwrapArgs(input))).flatMap((m) =>
				m.flag === "--tmp-overlay" || m.src === undefined ? [] : [m.src],
			);
			expect<string[]>([...listed].sort()).toEqual([...fromArgs].sort());
			for (const source of mountSources(input)) {
				const common = SANDBOX_BINDS_COMMON.some(
					(b) => b.kind === "ro-bind" && b.src === source.path,
				);
				expect<string>(source.check === "system" ? "system" : "strict").toBe(
					common ? "system" : "strict",
				);
			}
		});

		test(`${harness}: a work directory outside <scratch>/work throws`, () => {
			for (const workDir of [
				SCRATCH,
				`${SCRATCH}/work`,
				`${SCRATCH}/bin`,
				"/tmp/elsewhere/work/x",
			]) {
				expect(() => bwrapArgs(options(harness, { workDir }))).toThrow();
			}
		});

		test(`${harness}: a scratch root that touches /run/user, /run/dbus or /var/run, is /tmp, or lies in the checkout throws (fix round 1, IMPORTANT 2)`, () => {
			for (const scratch of [
				"/run",
				"/var/run/user/1001/x",
				"/run/dbus/x",
				"/var",
				"/tmp",
				`${CHECKOUT}/scratch`,
				CHECKOUT,
				"/home/tester/src",
			]) {
				expect(() => bwrapArgs(options(harness, { scratch }))).toThrow();
			}
		});

		test(`${harness}: the binaries' directories read-only`, () => {
			const list = ops(bwrapArgs(options(harness)));
			for (const dir of [`${HOME}/.local/bin`, `${HOME}/.bun`]) {
				expect<boolean>(
					list.some(
						(op) =>
							op.flag === "--ro-bind" &&
							op.values[0] === dir &&
							op.values[1] === dir,
					),
				).toBe(true);
			}
		});

		test(`${harness}: pure, the same list on every call, the options unchanged`, () => {
			const input = options(harness);
			const copy = structuredClone(input);
			expect<string[]>(bwrapArgs(input)).toEqual(bwrapArgs(input));
			expect<unknown>(input).toEqual(copy);
		});

		test(`${harness}: a scratch directory that is the home, above it, or under /run/user throws`, () => {
			for (const scratch of [HOME, "/home", "/", "/run/user/1000/x", "tmp/x"]) {
				expect(() => bwrapArgs(options(harness, { scratch }))).toThrow();
			}
		});

		test(`${harness}: a checkout that is the home or above it throws`, () => {
			for (const checkout of [HOME, "/home", "/"]) {
				expect(() => bwrapArgs(options(harness, { checkout }))).toThrow();
			}
		});

		test(`${harness}: a relative or root home throws`, () => {
			for (const home of ["/", "home/tester", ""]) {
				expect(() => bwrapArgs(options(harness, { home }))).toThrow();
			}
		});
	}
});

describe("bwrapArgs, claude", () => {
	test("an overlay of <home>/.claude, scratch transcripts and claude.json, the versions directory read-only", () => {
		const list = ops(bwrapArgs(options("claude")));
		const paths = scratchPaths(SCRATCH);
		const src = indexOfOp(list, "--overlay-src", `${HOME}/.claude`);
		const over = indexOfOp(list, "--tmp-overlay", `${HOME}/.claude`);
		expect<boolean>(src >= 0 && over === src + 1).toBe(true);
		const projects = list.findIndex(
			(op) =>
				op.flag === "--bind" &&
				op.values[0] === paths.claudeProjects &&
				op.values[1] === `${HOME}/.claude/projects`,
		);
		expect<boolean>(projects > over).toBe(true);
		expect<boolean>(
			list.some(
				(op) =>
					op.flag === "--bind" &&
					op.values[0] === paths.claudeJson &&
					op.values[1] === `${HOME}/.claude.json`,
			),
		).toBe(true);
		expect<boolean>(
			list.some(
				(op) =>
					op.flag === "--ro-bind" &&
					op.values[0] === `${HOME}/.local/share/claude` &&
					op.values[1] === `${HOME}/.local/share/claude`,
			),
		).toBe(true);
	});

	test("no keyring, no /etc/dbus-1 and nothing of agy", () => {
		const args = bwrapArgs(options("claude"));
		expect<boolean>(args.some((a) => a.includes("keyring"))).toBe(false);
		expect<boolean>(args.includes("/etc/dbus-1")).toBe(false);
		expect<boolean>(args.some((a) => a.includes(".gemini"))).toBe(false);
	});

	test("the keyring option is not needed for claude", () => {
		const { keyringDir: _unused, ...rest } = options("claude");
		expect<number>(bwrapArgs(rest).length > 0 ? 1 : 0).toBe(1);
	});
});

describe("bwrapArgs, agy", () => {
	test("an overlay of <home>/.gemini with the brain and conversations from scratch", () => {
		const list = ops(bwrapArgs(options("agy")));
		const paths = scratchPaths(SCRATCH);
		const src = indexOfOp(list, "--overlay-src", `${HOME}/.gemini`);
		const over = indexOfOp(list, "--tmp-overlay", `${HOME}/.gemini`);
		expect<boolean>(src >= 0 && over === src + 1).toBe(true);
		for (const [from, to] of [
			[paths.agyBrain, `${HOME}/.gemini/antigravity-cli/brain`],
			[paths.agyConversations, `${HOME}/.gemini/antigravity-cli/conversations`],
		] as const) {
			const i = list.findIndex(
				(op) =>
					op.flag === "--bind" && op.values[0] === from && op.values[1] === to,
			);
			expect<boolean>(i > over).toBe(true);
		}
	});

	test("read-only /etc/dbus-1 and the keyring directory writable at <home>/.local/share/keyrings", () => {
		const list = ops(bwrapArgs(options("agy")));
		expect<boolean>(
			list.some(
				(op) =>
					op.flag === "--ro-bind" &&
					op.values[0] === "/etc/dbus-1" &&
					op.values[1] === "/etc/dbus-1",
			),
		).toBe(true);
		expect<boolean>(
			list.some(
				(op) =>
					op.flag === "--bind" &&
					op.values[0] === KEYRING &&
					op.values[1] === `${HOME}/.local/share/keyrings`,
			),
		).toBe(true);
		expect<boolean>(
			bwrapArgs(options("agy")).includes("/etc/gnome-keyring"),
		).toBe(false);
	});

	test("nothing of claude", () => {
		const args = bwrapArgs(options("agy"));
		expect<boolean>(args.some((a) => a.includes(".claude"))).toBe(false);
	});

	test("a missing keyring directory throws, and one that is the home or above it throws", () => {
		const { keyringDir: _unused, ...rest } = options("agy");
		expect(() => bwrapArgs(rest)).toThrow();
		for (const keyringDir of [HOME, "/home", "/", "/run/user/1000/keyrings"]) {
			expect(() => bwrapArgs(options("agy", { keyringDir }))).toThrow();
		}
	});

	test("a keyring directory that is the owner's runtime directory, /tmp, or re-exposes the scratch state throws (fix round 1, IMPORTANT 2)", () => {
		for (const keyringDir of [
			"/var/run/user/1001",
			"/run",
			"/tmp",
			SCRATCH,
			"/tmp/aimailbox-dogfood/work/k",
			`${SCRATCH}/bin`,
			`${SCRATCH}/agy-brain`,
			`${SCRATCH}/agy-conv/k`,
			`${SCRATCH}/claude`,
		]) {
			expect(() => bwrapArgs(options("agy", { keyringDir }))).toThrow();
		}
		expect<number>(
			bwrapArgs(options("agy", { keyringDir: "/home/tester/keys" })).length > 0
				? 1
				: 0,
		).toBe(1);
	});
});

describe("mountProblem, the host check before every bwrap start", () => {
	for (const harness of ["claude", "agy"] as const) {
		test(`${harness}: a host as measured (resolv.conf a link into /run/systemd) passes`, () => {
			expect<string | undefined>(
				mountProblem(mountSources(options(harness)), HOME, probe()),
			).toBe(undefined);
		});

		test(`${harness}: a symlink at any strict source is refused`, () => {
			const strict = mountSources(options(harness)).filter(
				(s) => s.check !== "system",
			);
			expect<boolean>(strict.length >= 9).toBe(true);
			for (const source of strict) {
				const problem = mountProblem(
					mountSources(options(harness)),
					HOME,
					probe({ [source.path]: LINK }, { [source.path]: "/srv/target" }),
				);
				expect<boolean>(problem?.includes(source.path) ?? false).toBe(true);
				expect<boolean>(problem?.includes("(a symlink)") ?? false).toBe(true);
			}
		});

		test(`${harness}: a strict source whose parent is a link (it resolves elsewhere) is refused`, () => {
			for (const source of mountSources(options(harness)).filter(
				(s) => s.check !== "system",
			)) {
				const problem = mountProblem(
					mountSources(options(harness)),
					HOME,
					probe({}, { [source.path]: `/srv/elsewhere${source.path}` }),
				);
				expect<boolean>(
					problem?.includes("resolves to another path") ?? false,
				).toBe(true);
			}
		});

		test(`${harness}: a missing source, or a file where a directory belongs, is refused`, () => {
			const sources = mountSources(options(harness));
			const dir = sources.find((s) => s.check === "dir") as MountSource;
			expect<boolean>(
				mountProblem(
					sources,
					HOME,
					probe({}, { [dir.path]: undefined }),
				)?.includes("does not exist") ?? false,
			).toBe(true);
			expect<boolean>(
				mountProblem(
					sources,
					HOME,
					probe({ [dir.path]: { kind: "file", uid: 1001, mode: 0o100600 } }),
				)?.includes("not a real directory") ?? false,
			).toBe(true);
		});

		test(`${harness}: any source resolving to /run/user, /run/dbus, the home or above it is refused, system ones included`, () => {
			for (const source of mountSources(options(harness))) {
				for (const target of [
					"/run/user/1001",
					"/run/dbus",
					"/run",
					HOME,
					"/",
				]) {
					const problem = mountProblem(
						mountSources(options(harness)),
						HOME,
						probe({}, { [source.path]: target }),
					);
					expect<boolean>(problem !== undefined).toBe(true);
				}
			}
		});
	}
});

describe("privateDirProblem, the scratch root and keyring check", () => {
	const ROOT = "/tmp/aimailbox-dogfood";
	test("a real directory of this user with mode 0700 that resolves to itself passes", () => {
		expect<string | undefined>(
			privateDirProblem("scratch root", ROOT, 1001, probe()),
		).toBe(undefined);
	});

	test("a link, a file, another owner, group or other bits, or another real path is refused", () => {
		const cases: [
			Record<string, PathInfo | undefined>,
			Record<string, string>,
			string,
		][] = [
			[{ [ROOT]: LINK }, {}, "symlink"],
			[
				{ [ROOT]: { kind: "file", uid: 1001, mode: 0o100600 } },
				{},
				"not a real directory",
			],
			[
				{ [ROOT]: { kind: "dir", uid: 1002, mode: 0o40700 } },
				{},
				"another user",
			],
			[{ [ROOT]: { kind: "dir", uid: 1001, mode: 0o40750 } }, {}, "mode 0700"],
			[{ [ROOT]: { kind: "dir", uid: 1001, mode: 0o40701 } }, {}, "mode 0700"],
			[{ [ROOT]: undefined }, {}, "does not exist"],
			[{}, { [ROOT]: "/srv/other" }, "resolves to another path"],
		];
		for (const [planted, resolved, words] of cases) {
			expect<string>(
				privateDirProblem(
					"scratch root",
					ROOT,
					1001,
					probe(planted, resolved),
				) ?? "",
			).toContain(words);
		}
	});
});

describe("agyCommand and the private keyring", () => {
	test("KEYRING_PASSWORD is a fixed, non-empty plain word phrase", () => {
		expect<string>(KEYRING_PASSWORD).toBe("dogfood-private");
	});

	test("a private bus, the keyring unlocked with the constant, then exec agy with the arguments as positional parameters", () => {
		const args = [
			"--print",
			"a prompt with 'quotes' and $(words)",
			"--output-format",
			"json",
		];
		const command = agyCommand(args);
		expect<string[]>(command.slice(0, 4)).toEqual([
			"dbus-run-session",
			"--",
			"sh",
			"-c",
		]);
		expect<string | undefined>(command[4]).toBe(
			`printf ${KEYRING_PASSWORD} | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1; exec agy "$@"`,
		);
		expect<string[]>(command.slice(5)).toEqual(["sh", ...args]);
	});

	test("the prompt never enters the shell script", () => {
		const command = agyCommand(["--print", "unique-prompt-words"]);
		expect<boolean>((command[4] ?? "").includes("unique-prompt-words")).toBe(
			false,
		);
	});
});

describe("scratchPaths", () => {
	test("the scorer's --claude-dir holds projects, and the agy brain is its own folder", () => {
		const paths = scratchPaths(SCRATCH);
		expect<string>(paths.claudeProjects).toBe(`${paths.claudeDir}/projects`);
		expect<boolean>(under(paths.claudeDir, SCRATCH)).toBe(true);
		expect<boolean>(under(paths.claudeJson, SCRATCH)).toBe(true);
		expect<boolean>(under(paths.agyBrain, SCRATCH)).toBe(true);
		expect<boolean>(under(paths.agyConversations, SCRATCH)).toBe(true);
		expect<boolean>(under(paths.bin, SCRATCH)).toBe(true);
		expect<boolean>(under(paths.work, SCRATCH)).toBe(true);
	});
});
