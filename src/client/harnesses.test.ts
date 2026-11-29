import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { harnessDir, ruleFile, selectHarnesses } from "./harnesses.ts";
import { agyRuleText, claudeRuleText } from "./rule-files.ts";
import { testSeam } from "./testing.ts";

let root = "";
let counter = 0;
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-harn-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

/** A fresh home directory under the temporary root. */
function freshHome(): string {
	counter += 1;
	const home = path.join(root, `home-${counter}`);
	fs.mkdirSync(home);
	return home;
}

describe("harnessDir", () => {
	test("claude: <home>/.claude without the variable", () => {
		const s = testSeam(root, { env: {}, homeDir: "/h" });
		expect<unknown>(harnessDir(s, "claude")).toBe("/h/.claude");
	});

	test("claude: CLAUDE_CONFIG_DIR when set and absolute, trailing slashes stripped", () => {
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "/c/claude" },
			homeDir: "/h",
		});
		expect<unknown>(harnessDir(s, "claude")).toBe("/c/claude");
		const slashes = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "/c/claude///" },
			homeDir: "/h",
		});
		expect<unknown>(harnessDir(slashes, "claude")).toBe("/c/claude");
	});

	test("claude: an empty CLAUDE_CONFIG_DIR is ignored", () => {
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "" },
			homeDir: "/h",
		});
		expect<unknown>(harnessDir(s, "claude")).toBe("/h/.claude");
	});

	test("claude: a relative CLAUDE_CONFIG_DIR is ignored", () => {
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "rel/claude" },
			homeDir: "/h",
		});
		expect<unknown>(harnessDir(s, "claude")).toBe("/h/.claude");
	});

	test("claude: trailing slashes of the home are stripped", () => {
		const s = testSeam(root, { env: {}, homeDir: "/h//" });
		expect<unknown>(harnessDir(s, "claude")).toBe("/h/.claude");
	});

	test("claude: undefined with no usable variable and an empty or relative home", () => {
		expect<unknown>(
			harnessDir(testSeam(root, { env: {}, homeDir: "" }), "claude"),
		).toBeUndefined();
		expect<unknown>(
			harnessDir(testSeam(root, { env: {}, homeDir: "rel" }), "claude"),
		).toBeUndefined();
	});

	test("claude: the variable still applies when there is no home", () => {
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "/c/claude" },
			homeDir: "",
		});
		expect<unknown>(harnessDir(s, "claude")).toBe("/c/claude");
	});

	test("agy: <home>/.gemini, whatever CLAUDE_CONFIG_DIR says", () => {
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "/c/claude" },
			homeDir: "/h/",
		});
		expect<unknown>(harnessDir(s, "agy")).toBe("/h/.gemini");
	});

	test("agy: undefined when the home is empty or relative", () => {
		expect<unknown>(
			harnessDir(testSeam(root, { env: {}, homeDir: "" }), "agy"),
		).toBeUndefined();
		expect<unknown>(
			harnessDir(testSeam(root, { env: {}, homeDir: "rel" }), "agy"),
		).toBeUndefined();
	});
});

describe("ruleFile", () => {
	test("claude: <dir>/rules/aimailbox.md, below [<dir>/rules], mode 0644, the Claude Code text", () => {
		const s = testSeam(root, { env: {}, homeDir: "/h" });
		const file = ruleFile(s, "claude");
		expect<unknown>(file?.path).toBe("/h/.claude/rules/aimailbox.md");
		expect<unknown>(file?.below).toEqual(["/h/.claude/rules"]);
		expect<unknown>(file?.mode).toBe(0o644);
		expect<unknown>(file?.content).toBe(claudeRuleText());
	});

	test("claude: follows CLAUDE_CONFIG_DIR", () => {
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: "/c/claude/" },
			homeDir: "/h",
		});
		const file = ruleFile(s, "claude");
		expect<unknown>(file?.path).toBe("/c/claude/rules/aimailbox.md");
		expect<unknown>(file?.below).toEqual(["/c/claude/rules"]);
	});

	test("agy: <home>/.gemini/config/rules/aimailbox.md, below [config, config/rules], mode 0644, the Antigravity text", () => {
		const s = testSeam(root, { env: {}, homeDir: "/h" });
		const file = ruleFile(s, "agy");
		expect<unknown>(file?.path).toBe("/h/.gemini/config/rules/aimailbox.md");
		expect<unknown>(file?.below).toEqual([
			"/h/.gemini/config",
			"/h/.gemini/config/rules",
		]);
		expect<unknown>(file?.mode).toBe(0o644);
		expect<unknown>(file?.content).toBe(agyRuleText());
	});

	test("undefined when there is no directory", () => {
		const s = testSeam(root, { env: {}, homeDir: "" });
		expect<unknown>(ruleFile(s, "claude")).toBeUndefined();
		expect<unknown>(ruleFile(s, "agy")).toBeUndefined();
	});

	test("ours: each file recognises its own text and not the other's", () => {
		const s = testSeam(root, { env: {}, homeDir: "/h" });
		const claude = ruleFile(s, "claude");
		const agy = ruleFile(s, "agy");
		expect<unknown>(claude?.ours(claudeRuleText())).toBe(true);
		expect<unknown>(claude?.ours(agyRuleText())).toBe(false);
		expect<unknown>(agy?.ours(agyRuleText())).toBe(true);
		expect<unknown>(agy?.ours(claudeRuleText())).toBe(false);
	});
});

describe("selectHarnesses", () => {
	test("undefined: every harness whose directory exists", async () => {
		const home = freshHome();
		fs.mkdirSync(`${home}/.claude`);
		fs.mkdirSync(`${home}/.gemini`);
		const s = testSeam(root, { env: {}, homeDir: home });
		const both = await selectHarnesses(s, undefined);
		expect<unknown>(both.map((h) => h.name)).toEqual(["claude", "agy"]);
		expect<unknown>(both.map((h) => h.label)).toEqual([
			"rule (claude)",
			"rule (agy)",
		]);
		expect<unknown>(both.map((h) => h.dir)).toEqual([
			`${home}/.claude`,
			`${home}/.gemini`,
		]);
		expect<unknown>(both[0]?.file).toEqual(ruleFile(s, "claude") ?? undefined);
	});

	test("undefined: only the one that exists", async () => {
		const onlyClaude = freshHome();
		fs.mkdirSync(`${onlyClaude}/.claude`);
		expect<unknown>(
			(
				await selectHarnesses(
					testSeam(root, { env: {}, homeDir: onlyClaude }),
					undefined,
				)
			).map((h) => h.name),
		).toEqual(["claude"]);
		const onlyAgy = freshHome();
		fs.mkdirSync(`${onlyAgy}/.gemini`);
		expect<unknown>(
			(
				await selectHarnesses(
					testSeam(root, { env: {}, homeDir: onlyAgy }),
					undefined,
				)
			).map((h) => h.name),
		).toEqual(["agy"]);
	});

	test("undefined: none when neither directory exists", async () => {
		const home = freshHome();
		const s = testSeam(root, { env: {}, homeDir: home });
		expect<unknown>(await selectHarnesses(s, undefined)).toEqual([]);
	});

	test("undefined: the claude directory is the one CLAUDE_CONFIG_DIR names", async () => {
		const home = freshHome();
		const custom = path.join(home, "custom-claude");
		fs.mkdirSync(custom);
		const s = testSeam(root, {
			env: { CLAUDE_CONFIG_DIR: custom },
			homeDir: home,
		});
		const picked = await selectHarnesses(s, undefined);
		expect<unknown>(picked.map((h) => h.dir)).toEqual([custom]);
	});

	test("undefined: nothing when there is no home and no variable", async () => {
		const s = testSeam(root, { env: {}, homeDir: "" });
		expect<unknown>(await selectHarnesses(s, undefined)).toEqual([]);
	});

	test("all: both, whether or not their directories exist", async () => {
		const home = freshHome();
		const s = testSeam(root, { env: {}, homeDir: home });
		expect<unknown>(
			(await selectHarnesses(s, "all")).map((h) => h.name),
		).toEqual(["claude", "agy"]);
	});

	test("claude and agy: that one, whether or not its directory exists", async () => {
		const home = freshHome();
		fs.mkdirSync(`${home}/.gemini`);
		const s = testSeam(root, { env: {}, homeDir: home });
		const claude = await selectHarnesses(s, "claude");
		expect<unknown>(claude.map((h) => h.name)).toEqual(["claude"]);
		expect<unknown>(claude[0]?.dir).toBe(`${home}/.claude`);
		const agy = await selectHarnesses(s, "agy");
		expect<unknown>(agy.map((h) => h.name)).toEqual(["agy"]);
		expect<unknown>(agy[0]?.dir).toBe(`${home}/.gemini`);
		expect<unknown>(agy[0]?.file.path).toBe(
			`${home}/.gemini/config/rules/aimailbox.md`,
		);
	});

	test("none: nothing, even when both directories exist", async () => {
		const home = freshHome();
		fs.mkdirSync(`${home}/.claude`);
		fs.mkdirSync(`${home}/.gemini`);
		const s = testSeam(root, { env: {}, homeDir: home });
		expect<unknown>(await selectHarnesses(s, "none")).toEqual([]);
	});

	test("a named harness with no usable directory is left out", async () => {
		const s = testSeam(root, { env: {}, homeDir: "" });
		expect<unknown>(await selectHarnesses(s, "claude")).toEqual([]);
		expect<unknown>(await selectHarnesses(s, "all")).toEqual([]);
	});
});
