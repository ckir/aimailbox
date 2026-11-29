import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	binDir,
	configDir,
	dataDir,
	policyPath,
	resolvePath,
	shellQuote,
	showPath,
	storePath,
} from "./paths.ts";
import { testSeam } from "./testing.ts";

const BS = String.fromCharCode(92); // a backslash, so no escape sequence is written in this file
const esc = (hex: string): string => `${BS}u{${hex}}`;

let root = "";
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-paths-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

describe("configDir and dataDir", () => {
	test("configDir: AIMAILBOX_CONFIG_DIR, then XDG_CONFIG_HOME, then <home>/.config", () => {
		const all = testSeam(root, {
			env: { AIMAILBOX_CONFIG_DIR: "/c/own", XDG_CONFIG_HOME: "/c/xdg" },
			homeDir: "/h",
		});
		expect<unknown>(configDir(all)).toBe("/c/own");
		const xdg = testSeam(root, {
			env: { XDG_CONFIG_HOME: "/c/xdg" },
			homeDir: "/h",
		});
		expect<unknown>(configDir(xdg)).toBe("/c/xdg/aimailbox");
		const home = testSeam(root, { env: {}, homeDir: "/h" });
		expect<unknown>(configDir(home)).toBe("/h/.config/aimailbox");
	});

	test("dataDir: AIMAILBOX_DATA_DIR, then XDG_DATA_HOME, then <home>/.local/share", () => {
		const all = testSeam(root, {
			env: { AIMAILBOX_DATA_DIR: "/d/own", XDG_DATA_HOME: "/d/xdg" },
			homeDir: "/h",
		});
		expect<unknown>(dataDir(all)).toBe("/d/own");
		const xdg = testSeam(root, {
			env: { XDG_DATA_HOME: "/d/xdg" },
			homeDir: "/h",
		});
		expect<unknown>(dataDir(xdg)).toBe("/d/xdg/aimailbox");
		const home = testSeam(root, { env: {}, homeDir: "/h" });
		expect<unknown>(dataDir(home)).toBe("/h/.local/share/aimailbox");
	});

	test("an empty or relative value is ignored and the next rule applies", () => {
		const s = testSeam(root, {
			env: {
				AIMAILBOX_CONFIG_DIR: "rel/dir",
				XDG_CONFIG_HOME: "",
				AIMAILBOX_DATA_DIR: "",
				XDG_DATA_HOME: "also/relative",
			},
			homeDir: "/h",
		});
		expect<unknown>(configDir(s)).toBe("/h/.config/aimailbox");
		expect<unknown>(dataDir(s)).toBe("/h/.local/share/aimailbox");
		const mixed = testSeam(root, {
			env: { AIMAILBOX_CONFIG_DIR: "./x", XDG_CONFIG_HOME: "/c/xdg" },
			homeDir: "/h",
		});
		expect<unknown>(configDir(mixed)).toBe("/c/xdg/aimailbox");
	});

	test("an undefined variable is absent", () => {
		const s = testSeam(root, {
			env: { AIMAILBOX_CONFIG_DIR: undefined },
			homeDir: "/h",
		});
		expect<unknown>(configDir(s)).toBe("/h/.config/aimailbox");
	});

	test("no variable and an empty or relative home gives undefined", () => {
		expect<unknown>(
			configDir(testSeam(root, { env: {}, homeDir: "" })),
		).toBeUndefined();
		expect<unknown>(
			dataDir(testSeam(root, { env: {}, homeDir: "" })),
		).toBeUndefined();
		expect<unknown>(
			configDir(testSeam(root, { env: {}, homeDir: "rel/home" })),
		).toBeUndefined();
		expect<unknown>(
			dataDir(testSeam(root, { env: {}, homeDir: "rel/home" })),
		).toBeUndefined();
	});

	test("a variable still works when there is no home directory", () => {
		const s = testSeam(root, {
			env: { AIMAILBOX_CONFIG_DIR: "/c/own", AIMAILBOX_DATA_DIR: "/d/own" },
			homeDir: "",
		});
		expect<unknown>(configDir(s)).toBe("/c/own");
		expect<unknown>(dataDir(s)).toBe("/d/own");
	});
});

describe("policyPath and storePath", () => {
	test("policy.json in the config directory, store.db in the data directory", () => {
		const s = testSeam(root, { env: {}, homeDir: "/h" });
		expect<unknown>(policyPath(s)).toBe("/h/.config/aimailbox/policy.json");
		expect<unknown>(storePath(s)).toBe("/h/.local/share/aimailbox/store.db");
	});

	test("both are undefined when their directory is", () => {
		const s = testSeam(root, { env: {}, homeDir: "" });
		expect<unknown>(policyPath(s)).toBeUndefined();
		expect<unknown>(storePath(s)).toBeUndefined();
	});
});

describe("binDir", () => {
	test("AIMAILBOX_BIN_DIR when set, then <home>/.local/bin", () => {
		const own = testSeam(root, {
			env: { AIMAILBOX_BIN_DIR: "/b/own" },
			homeDir: "/h",
		});
		expect<unknown>(binDir(own)).toBe("/b/own");
		const home = testSeam(root, { env: {}, homeDir: "/h" });
		expect<unknown>(binDir(home)).toBe("/h/.local/bin");
	});

	test("an empty or relative AIMAILBOX_BIN_DIR is ignored", () => {
		const empty = testSeam(root, {
			env: { AIMAILBOX_BIN_DIR: "" },
			homeDir: "/h",
		});
		expect<unknown>(binDir(empty)).toBe("/h/.local/bin");
		const relative = testSeam(root, {
			env: { AIMAILBOX_BIN_DIR: "rel/bin" },
			homeDir: "/h",
		});
		expect<unknown>(binDir(relative)).toBe("/h/.local/bin");
	});

	test("trailing slashes are stripped from the variable and from the home", () => {
		const own = testSeam(root, {
			env: { AIMAILBOX_BIN_DIR: "/b/own///" },
			homeDir: "/h",
		});
		expect<unknown>(binDir(own)).toBe("/b/own");
		const home = testSeam(root, { env: {}, homeDir: "/h//" });
		expect<unknown>(binDir(home)).toBe("/h/.local/bin");
	});

	test("undefined with no variable and an empty or relative home", () => {
		expect<unknown>(
			binDir(testSeam(root, { env: {}, homeDir: "" })),
		).toBeUndefined();
		expect<unknown>(
			binDir(testSeam(root, { env: {}, homeDir: "rel" })),
		).toBeUndefined();
	});

	test("the variable still applies with no home", () => {
		const s = testSeam(root, {
			env: { AIMAILBOX_BIN_DIR: "/b/own" },
			homeDir: "",
		});
		expect<unknown>(binDir(s)).toBe("/b/own");
	});
});

describe("resolvePath", () => {
	test("a missing path is normalised: absolute, no dot or dot-dot, no trailing slash", async () => {
		const s = testSeam(root, { cwd: "/work/dir" });
		expect<unknown>(await resolvePath(s, "/nope/a/./b/../c/")).toBe(
			"/nope/a/c",
		);
		expect<unknown>(await resolvePath(s, "/nope//a")).toBe("/nope/a");
		expect<unknown>(await resolvePath(s, "/nope/../../..")).toBe("/");
		expect<unknown>(await resolvePath(s, "/")).toBe("/");
	});

	test("a relative path is made absolute against the working directory", async () => {
		const s = testSeam(root, { cwd: "/nope/work" });
		expect<unknown>(await resolvePath(s, "sub/../x")).toBe("/nope/work/x");
		expect<unknown>(await resolvePath(s, ".")).toBe("/nope/work");
		expect<unknown>(await resolvePath(s, "../y")).toBe("/nope/y");
	});

	test("an existing path gives its real path", async () => {
		const dir = path.join(root, "real-dir");
		fs.mkdirSync(path.join(dir, "inner"), { recursive: true });
		const s = testSeam(root);
		expect<unknown>(await resolvePath(s, `${dir}/inner/../inner/`)).toBe(
			path.join(dir, "inner"),
		);
	});

	test("two paths that are one directory through a symbolic link resolve to the same string", async () => {
		const target = path.join(root, "link-target");
		const link = path.join(root, "link-name");
		fs.mkdirSync(target);
		fs.symlinkSync(target, link);
		const s = testSeam(root);
		const viaTarget = await resolvePath(s, target);
		const viaLink = await resolvePath(s, link);
		expect<unknown>(viaLink).toBe(viaTarget);
		expect<unknown>(viaLink).toBe(target);
		// a relative path through the link, from a working directory inside it
		const inside = testSeam(root, { cwd: link });
		expect<unknown>(await resolvePath(inside, ".")).toBe(target);
	});

	test("a dot-dot after a symbolic link is followed on the real path, not removed lexically", async () => {
		const real = path.join(root, "dd-real");
		fs.mkdirSync(path.join(real, "sub"), { recursive: true });
		fs.symlinkSync(path.join(real, "sub"), path.join(root, "dd-link"));
		const s = testSeam(root);
		expect<unknown>(await resolvePath(s, `${root}/dd-link/..`)).toBe(real);
		expect<unknown>(await resolvePath(s, `${root}/dd-link/../sub`)).toBe(
			path.join(real, "sub"),
		);
		const relative = testSeam(root, { cwd: root });
		expect<unknown>(await resolvePath(relative, "dd-link/..")).toBe(real);
	});

	const caseInsensitive = ((): boolean => {
		const probe = fs.mkdtempSync(path.join(root || os.tmpdir(), "aimb-case-"));
		try {
			return fs.existsSync(
				path.join(path.dirname(probe), path.basename(probe).toUpperCase()),
			);
		} finally {
			fs.rmSync(probe, { recursive: true, force: true });
		}
	})();
	if (!caseInsensitive) {
		console.log(
			"SKIPPED: the stored-case test, because the temporary directory is case-sensitive",
		);
	}
	(caseInsensitive ? test : test.skip)(
		"on a case-insensitive file system the stored case wins",
		async () => {
			const dir = path.join(root, "MixedCase");
			fs.mkdirSync(dir);
			const s = testSeam(root);
			expect<unknown>(await resolvePath(s, path.join(root, "MIXEDCASE"))).toBe(
				dir,
			);
		},
	);
});

describe("showPath", () => {
	test("leaves a printable ASCII path unchanged", () => {
		expect<unknown>(showPath("/home/u/proj")).toBe("/home/u/proj");
		expect<unknown>(showPath("/tmp/a b")).toBe("/tmp/a b");
	});

	test("turns a hostile path into one line of printable ASCII with escapes", () => {
		const hostile = `/tmp/a\nb\x1b[0m${String.fromCodePoint(0x202e)}${String.fromCodePoint(0xe9)}z`;
		const shown = showPath(hostile);
		expect<unknown>(shown).toBe(
			`"/tmp/a${esc("a")}b${esc("1b")}[0m${esc("202e")}${esc("e9")}z"`,
		);
		expect<unknown>(/^[\x20-\x7e]*$/.test(shown)).toBe(true);
	});

	test("escapes a code point above the basic plane as one escape", () => {
		expect<unknown>(showPath(`/t/${String.fromCodePoint(0x1f600)}`)).toBe(
			`"/t/${esc("1f600")}"`,
		);
	});

	test("in the quoted form a backslash and a double quote are escaped too", () => {
		const text = `${BS}u{a}`; // the characters backslash, u, brace, a, brace
		const shown = showPath(`/t/${String.fromCodePoint(0xe9)}${BS}"${text}`);
		expect<unknown>(shown).toBe(
			`"/t/${esc("e9")}${esc("5c")}${esc("22")}${esc("5c")}u{a}"`,
		);
	});

	test("an all-printable path with a backslash or a quote stays unquoted and unchanged", () => {
		expect<unknown>(showPath(`/t/a${BS}b"c`)).toBe(`/t/a${BS}b"c`);
	});

	test("escapes DEL and the NUL character", () => {
		expect<unknown>(showPath("/t/\x7f")).toBe(`"/t/${esc("7f")}"`);
		expect<unknown>(showPath("/t/\x00")).toBe(`"/t/${esc("0")}"`);
	});
});

async function shellReadsBack(quoted: string): Promise<string> {
	const proc = Bun.spawn(["sh", "-c", `printf %s ${quoted}`], {
		stdout: "pipe",
		stderr: "pipe",
	});
	const out = await new Response(proc.stdout).text();
	await proc.exited;
	return out;
}

describe("shellQuote", () => {
	test("leaves a plain path unquoted", () => {
		expect<unknown>(shellQuote("/home/u/proj")).toBe("/home/u/proj");
		expect<unknown>(shellQuote("/a/b-c_d.e@f:g+h~i")).toBe(
			"/a/b-c_d.e@f:g+h~i",
		);
	});

	test("single-quotes a path with a space, a quote or shell syntax", () => {
		expect<unknown>(shellQuote("/tmp/a b")).toBe("'/tmp/a b'");
		expect<unknown>(shellQuote("/tmp/it's")).toBe(`'/tmp/it'${BS}''s'`);
		expect<unknown>(shellQuote("/tmp/a;rm -rf x")).toBe("'/tmp/a;rm -rf x'");
	});

	test("quotes a leading tilde and a leading dash, and an empty path", () => {
		expect<unknown>(shellQuote("~/x")).toBe("'~/x'");
		expect<unknown>(shellQuote("-rf")).toBe("'-rf'");
		expect<unknown>(shellQuote("")).toBe("''");
	});

	test("returns undefined for a control character or any code point outside printable ASCII", () => {
		expect<unknown>(shellQuote("/tmp/a\nb")).toBeUndefined();
		expect<unknown>(shellQuote("/tmp/a\x1bb")).toBeUndefined();
		expect<unknown>(shellQuote("/tmp/a\tb")).toBeUndefined();
		expect<unknown>(shellQuote("/tmp/a\x7fb")).toBeUndefined();
		expect<unknown>(
			shellQuote(`/tmp/${String.fromCodePoint(0xe9)}`),
		).toBeUndefined();
		expect<unknown>(
			shellQuote(`/tmp/${String.fromCodePoint(0x202e)}`),
		).toBeUndefined();
	});

	test("a POSIX shell reads every quoted form back as exactly the original", async () => {
		const originals = [
			"/home/u/proj",
			"/tmp/a b",
			"/tmp/it's",
			"/tmp/a;rm -rf x",
			"~/x",
			"-rf",
			"/tmp/$(id)",
			"/tmp/`id`",
			`/tmp/a"b`,
			`/tmp/a${BS}b`,
			"/tmp/*",
			"/tmp/a&b|c>d",
			"''",
			"",
		];
		for (const original of originals) {
			const quoted = shellQuote(original);
			expect<unknown>(typeof quoted).toBe("string");
			expect<unknown>(await shellReadsBack(quoted as string)).toBe(original);
		}
	});
});
