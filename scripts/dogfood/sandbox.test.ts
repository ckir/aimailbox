import { afterEach, describe, expect, test } from "bun:test";
import {
	agyCommand,
	bwrapArgs,
	KEYRING_PASSWORD,
	SANDBOX_BINDS_COMMON,
	type SandboxOptions,
	scratchPaths,
} from "./sandbox.ts";

const HOME = "/home/tester";
const SCRATCH = "/tmp/aimailbox-dogfood";
const CHECKOUT = "/home/tester/src/aimailbox";
const KEYRING = "/tmp/aimailbox-dogfood/agy-keyring";

function options(
	harness: "claude" | "agy",
	extra: Partial<SandboxOptions> = {},
): SandboxOptions {
	return {
		harness,
		home: HOME,
		scratch: SCRATCH,
		checkout: CHECKOUT,
		env: { PATH: "/usr/bin:/bin", HOME, LANG: "C.UTF-8" },
		keyringDir: KEYRING,
		...extra,
	};
}

type Op = { flag: string; values: string[] };

const ARITY: Readonly<Record<string, number>> = {
	"--clearenv": 0,
	"--setenv": 2,
	"--tmpfs": 1,
	"--ro-bind": 2,
	"--bind": 2,
	"--symlink": 2,
	"--overlay-src": 1,
	"--tmp-overlay": 1,
	"--proc": 1,
	"--dev": 1,
	"--unshare-all": 0,
	"--share-net": 0,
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

		test(`${harness}: the network is shared, everything else unshared`, () => {
			const args = bwrapArgs(options(harness));
			expect<boolean>(args.includes("--unshare-net")).toBe(false);
			expect<boolean>(args.includes("--unshare-all")).toBe(true);
			expect<boolean>(args.includes("--share-net")).toBe(true);
			expect<boolean>(
				args.indexOf("--share-net") > args.indexOf("--unshare-all"),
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

		test(`${harness}: the scratch directory writable, the checkout read-only, /proc and /dev`, () => {
			const list = ops(bwrapArgs(options(harness)));
			expect<number>(
				list.filter(
					(op) =>
						op.flag === "--bind" &&
						op.values[0] === SCRATCH &&
						op.values[1] === SCRATCH,
				).length,
			).toBe(1);
			expect<number>(
				list.filter(
					(op) =>
						op.flag === "--ro-bind" &&
						op.values[0] === CHECKOUT &&
						op.values[1] === CHECKOUT,
				).length,
			).toBe(1);
			expect<boolean>(
				list.some((op) => op.flag === "--bind" && op.values[0] === CHECKOUT),
			).toBe(false);
			expect<number>(indexOfOp(list, "--proc", "/proc") >= 0 ? 1 : 0).toBe(1);
			expect<number>(indexOfOp(list, "--dev", "/dev") >= 0 ? 1 : 0).toBe(1);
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
