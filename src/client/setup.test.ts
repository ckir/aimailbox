import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DEFAULT_POLICY, readPolicy } from "../core/policy.ts";
import { launcherText } from "./launcher.ts";
import { NO_HOME } from "./paths.ts";
import { agyRuleText, claudeRuleText, RULE_MARKER } from "./rule-files.ts";
import type { Runtime, Seam } from "./seam.ts";
import { NO_TERMINAL_SETUP, runSetup } from "./setup.ts";
import { type TestSeam, testSeam } from "./testing.ts";

let root = "";
let counter = 0;
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-setup-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

type Place = {
	dir: string;
	home: string;
	bin: string;
	launcher: string;
	data: string;
	policy: string;
	claude: string;
	claudeRule: string;
	agy: string;
	agyRule: string;
	runtime: Runtime;
};

/** A fresh temporary base directory and every path setup uses under its home. */
function place(): Place {
	counter += 1;
	const dir = path.join(root, `case-${counter}`);
	const home = `${dir}/home`;
	fs.mkdirSync(`${dir}/checkout/src/client`, { recursive: true });
	fs.writeFileSync(`${dir}/checkout/src/client/main.ts`, "");
	fs.mkdirSync(home, { recursive: true });
	return {
		dir,
		home,
		bin: `${home}/.local/bin`,
		launcher: `${home}/.local/bin/aimailbox`,
		data: `${home}/.local/share/aimailbox`,
		policy: `${home}/.config/aimailbox/policy.json`,
		claude: `${home}/.claude`,
		claudeRule: `${home}/.claude/rules/aimailbox.md`,
		agy: `${home}/.gemini`,
		agyRule: `${home}/.gemini/config/rules/aimailbox.md`,
		runtime: {
			bunPath: "/opt/bun/bin/bun",
			entryPath: `${dir}/checkout/src/client/main.ts`,
			bunVersion: "1.4.4",
		},
	};
}

type Options = {
	interactive?: boolean;
	env?: Record<string, string | undefined>;
	runtime?: Partial<Runtime>;
	homeDir?: string;
};

/** A test seam over the place; the bin directory is on PATH unless `env` says otherwise. */
function seamFor(p: Place, options: Options = {}): TestSeam {
	return testSeam(p.dir, {
		interactive: options.interactive ?? true,
		env: options.env ?? { PATH: `/usr/bin:${p.bin}` },
		homeDir: options.homeDir ?? p.home,
		runtime: { ...p.runtime, ...options.runtime },
	});
}

const lines = (text: string): string[] => text.split("\n");

const mode = (file: string): string =>
	(fs.lstatSync(file).mode & 0o7777).toString(8);

const exists = (file: string): boolean => {
	try {
		fs.lstatSync(file);
		return true;
	} catch {
		return false;
	}
};

/** Every entry below `dir` without following links: kind, mode, mtime and a hash of the text. */
function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current).sort()) {
			const full = path.join(current, name);
			const info = fs.lstatSync(full);
			const head = `${full} ${(info.mode & 0o7777).toString(8)} ${info.mtimeMs}`;
			if (info.isSymbolicLink()) {
				out.push(`${head} link ${fs.readlinkSync(full)}`);
			} else if (info.isDirectory()) {
				out.push(`${head} dir`);
				walk(full);
			} else if (info.isFile()) {
				out.push(`${head} file ${Bun.hash(fs.readFileSync(full, "utf8"))}`);
			} else {
				out.push(`${head} other`);
			}
		}
	};
	walk(dir);
	return out;
}

/** Sets every entry below `dir` to a time in the past, so that any later write shows. */
function age(dir: string): void {
	const past = new Date("2001-02-03T04:05:06Z");
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current)) {
			const full = path.join(current, name);
			if (fs.lstatSync(full).isDirectory()) walk(full);
			fs.lutimesSync(full, past, past);
		}
	};
	walk(dir);
}

const STATUS_NEXT =
	"next: run aimailbox status in a new shell to check the launcher";

function freshLines(p: Place, verb = "created"): string[] {
	return [
		`state directory ${p.data}: ${verb}`,
		`policy ${p.policy}: ${verb}`,
		`launcher ${p.launcher}: ${verb}`,
		`rule (claude) ${p.claudeRule}: ${verb}`,
		`rule (agy) ${p.agyRule}: ${verb}`,
	];
}

function bothHarnesses(p: Place): void {
	fs.mkdirSync(p.claude, { recursive: true });
	fs.mkdirSync(p.agy, { recursive: true });
}

function foreignLauncher(p: Place): string {
	fs.mkdirSync(p.bin, { recursive: true });
	const text = "#!/bin/sh\necho someone else's program\n";
	fs.writeFileSync(p.launcher, text, { mode: 0o755 });
	return text;
}

describe("a fresh home", () => {
	test("both harness directories: every item is created, with its mode", async () => {
		const p = place();
		bothHarnesses(p);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			...freshLines(p),
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(mode(p.claudeRule)).toBe("644");
		expect<unknown>(mode(p.agyRule)).toBe("644");
		expect<unknown>(mode(p.launcher)).toBe("755");
		expect<unknown>(mode(p.policy)).toBe("600");
		expect<unknown>(mode(p.data)).toBe("700");
		expect<unknown>(mode(path.dirname(p.policy))).toBe("700");
		expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(
			claudeRuleText(),
		);
		expect<unknown>(fs.readFileSync(p.agyRule, "utf8")).toBe(agyRuleText());
		expect<unknown>(fs.readFileSync(p.launcher, "utf8")).toBe(
			launcherText(p.runtime),
		);
	});

	test("the written policy is the default policy and readPolicy accepts it", async () => {
		const p = place();
		bothHarnesses(p);
		await runSetup(seamFor(p), { dryRun: false });
		const text = fs.readFileSync(p.policy, "utf8");
		expect<unknown>(text).toBe(`${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`);
		const read = readPolicy(JSON.parse(text));
		expect<unknown>(read.ok).toBe(true);
		if (read.ok) expect<unknown>(read.value).toEqual(DEFAULT_POLICY);
	});

	test("no harness directory: the first line says so, the launcher and the policy are still installed", async () => {
		const p = place();
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`no harness found: neither ${p.claude} nor ${p.agy} exists; the launcher and the policy are still installed. Use --harness to name one.`,
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(exists(p.launcher)).toBe(true);
		expect<unknown>(exists(p.policy)).toBe(true);
		expect<unknown>(exists(p.claude)).toBe(false);
		expect<unknown>(exists(p.agy)).toBe(false);
	});

	test("only one harness directory exists: only that rule, and no first line", async () => {
		const p = place();
		fs.mkdirSync(p.agy, { recursive: true });
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`rule (agy) ${p.agyRule}: created`,
			STATUS_NEXT,
		]);
		expect<unknown>(exists(p.claude)).toBe(false);
	});

	test('harness "agy" creates ~/.gemini and only that rule', async () => {
		const p = place();
		const result = await runSetup(seamFor(p), {
			harness: "agy",
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`rule (agy) ${p.agyRule}: created`,
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(fs.readFileSync(p.agyRule, "utf8")).toBe(agyRuleText());
		expect<unknown>(mode(p.agy)).toBe("755");
		expect<unknown>(exists(p.claude)).toBe(false);
	});

	test('harness "claude" creates ~/.claude and only that rule', async () => {
		const p = place();
		const result = await runSetup(seamFor(p), {
			harness: "claude",
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`rule (claude) ${p.claudeRule}: created`,
			STATUS_NEXT,
		]);
		expect<unknown>(mode(p.claude)).toBe("755");
		expect<unknown>(exists(p.agy)).toBe(false);
	});

	test('harness "all" creates both directories and both rules', async () => {
		const p = place();
		const result = await runSetup(seamFor(p), {
			harness: "all",
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual([
			...freshLines(p),
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(exists(p.claudeRule)).toBe(true);
		expect<unknown>(exists(p.agyRule)).toBe(true);
	});

	test("CLAUDE_CONFIG_DIR names the Claude directory", async () => {
		const p = place();
		const own = `${p.dir}/claude-config`;
		fs.mkdirSync(own);
		const result = await runSetup(
			seamFor(p, {
				env: { PATH: `/usr/bin:${p.bin}`, CLAUDE_CONFIG_DIR: `${own}/` },
			}),
			{ dryRun: false },
		);
		expect<unknown>(lines(result.text)).toContain(
			`rule (claude) ${own}/rules/aimailbox.md: created`,
		);
		expect<unknown>(exists(p.claude)).toBe(false);
	});

	test("an interrupted first run (state directory and policy only) is finished", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(p.data, { recursive: true, mode: 0o700 });
		fs.mkdirSync(path.dirname(p.policy), { recursive: true });
		fs.writeFileSync(p.policy, `${JSON.stringify(DEFAULT_POLICY, null, 2)}\n`, {
			mode: 0o600,
		});
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: unchanged`,
			`policy ${p.policy}: unchanged`,
			`launcher ${p.launcher}: created`,
			`rule (claude) ${p.claudeRule}: created`,
			`rule (agy) ${p.agyRule}: created`,
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
	});
});

describe("a second run", () => {
	test("prints unchanged for every item, exit 0, and changes no mtime", async () => {
		const p = place();
		bothHarnesses(p);
		await runSetup(seamFor(p), { dryRun: false });
		age(p.home);
		const before = snapshot(p.home);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual(freshLines(p, "unchanged"));
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(snapshot(p.home)).toEqual(before);
	});

	test("a changed rule text on disk reaches updated", async () => {
		const p = place();
		bothHarnesses(p);
		await runSetup(seamFor(p), { dryRun: false });
		fs.writeFileSync(p.claudeRule, `${RULE_MARKER}\nan older rule text\n`);
		fs.writeFileSync(
			p.agyRule,
			`---\ntrigger: always_on\n---\n${RULE_MARKER}\nan older rule text\n`,
		);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: unchanged`,
			`policy ${p.policy}: unchanged`,
			`launcher ${p.launcher}: unchanged`,
			`rule (claude) ${p.claudeRule}: updated`,
			`rule (agy) ${p.agyRule}: updated`,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(
			claudeRuleText(),
		);
		expect<unknown>(fs.readFileSync(p.agyRule, "utf8")).toBe(agyRuleText());
	});

	test("a launcher of an older format reaches updated and asks for the status check", async () => {
		const p = place();
		bothHarnesses(p);
		await runSetup(seamFor(p), { dryRun: false });
		const moved = { entryPath: `${p.dir}/other/src/client/main.ts` };
		const result = await runSetup(seamFor(p, { runtime: moved }), {
			dryRun: false,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: unchanged`,
			`policy ${p.policy}: unchanged`,
			`launcher ${p.launcher}: updated`,
			`rule (claude) ${p.claudeRule}: unchanged`,
			`rule (agy) ${p.agyRule}: unchanged`,
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
	});

	test("an existing policy is never written over", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(path.dirname(p.policy), { recursive: true });
		const mine = `${JSON.stringify({ ...DEFAULT_POLICY, defaultMode: "allow" }, null, 2)}\n`;
		fs.writeFileSync(p.policy, mine, { mode: 0o640 });
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toContain(
			`policy ${p.policy}: unchanged`,
		);
		expect<unknown>(fs.readFileSync(p.policy, "utf8")).toBe(mine);
		expect<unknown>(mode(p.policy)).toBe("640");
	});

	test("a policy entry of any kind is unchanged: a symlink and a directory are left alone", async () => {
		const p = place();
		fs.mkdirSync(path.dirname(p.policy), { recursive: true });
		fs.symlinkSync(`${p.dir}/nowhere.json`, p.policy);
		const first = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(first.text)).toContain(
			`policy ${p.policy}: unchanged`,
		);
		expect<unknown>(fs.readlinkSync(p.policy)).toBe(`${p.dir}/nowhere.json`);
		fs.rmSync(p.policy);
		fs.mkdirSync(p.policy);
		const second = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(second.text)).toContain(
			`policy ${p.policy}: unchanged`,
		);
		expect<unknown>(fs.lstatSync(p.policy).isDirectory()).toBe(true);
		expect<unknown>(first.exit).toBe(0);
		expect<unknown>(second.exit).toBe(0);
	});
});

describe("the state directory", () => {
	test("a symlink to an existing directory is unchanged", async () => {
		const p = place();
		fs.mkdirSync(`${p.dir}/elsewhere`);
		fs.mkdirSync(path.dirname(p.data), { recursive: true });
		fs.symlinkSync(`${p.dir}/elsewhere`, p.data);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)[1]).toBe(
			`state directory ${p.data}: unchanged`,
		);
		expect<unknown>(result.exit).toBe(0);
	});

	test("a file, a dangling symlink are refused, with a next line each, and the rest proceeds", async () => {
		const p = place();
		fs.mkdirSync(path.dirname(p.data), { recursive: true });
		fs.writeFileSync(p.data, "not a directory");
		const file = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(file.text)).toEqual([
			"no harness found: neither " +
				`${p.claude} nor ${p.agy} exists; the launcher and the policy are still installed. Use --harness to name one.`,
			`state directory ${p.data}: refused (not a file setup owns)`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`next: move or remove ${p.data}, then run setup again`,
			STATUS_NEXT,
		]);
		expect<unknown>(file.exit).toBe(1);
		expect<unknown>(fs.readFileSync(p.data, "utf8")).toBe("not a directory");
		fs.rmSync(p.data);
		fs.symlinkSync(`${p.dir}/gone`, p.data);
		const dangling = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(dangling.text)[1]).toBe(
			`state directory ${p.data}: refused (not a file setup owns)`,
		);
		expect<unknown>(dangling.exit).toBe(1);
		expect<unknown>(fs.readlinkSync(p.data)).toBe(`${p.dir}/gone`);
	});
});

describe("a foreign launcher", () => {
	test("is refused, both rules are refused with it and absent on disk, exit 1, with the next line", async () => {
		const p = place();
		bothHarnesses(p);
		const text = foreignLauncher(p);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: refused (not a file setup owns)`,
			`rule (claude) ${p.claudeRule}: refused (the launcher was refused)`,
			`rule (agy) ${p.agyRule}: refused (the launcher was refused)`,
			`next: move or remove ${p.launcher}, then run setup again`,
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readFileSync(p.launcher, "utf8")).toBe(text);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		expect<unknown>(exists(path.dirname(p.claudeRule))).toBe(false);
		expect<unknown>(exists(`${p.agy}/config`)).toBe(false);
	});

	test("a named harness with no directory is not even created while the launcher is refused", async () => {
		const p = place();
		foreignLauncher(p);
		const result = await runSetup(seamFor(p), {
			harness: "all",
			dryRun: false,
		});
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(exists(p.claude)).toBe(false);
		expect<unknown>(exists(p.agy)).toBe(false);
	});

	test("in a dry run it is refused too, and nothing is written", async () => {
		const p = place();
		bothHarnesses(p);
		foreignLauncher(p);
		const before = snapshot(p.dir);
		const result = await runSetup(seamFor(p, { interactive: false }), {
			dryRun: true,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: would create`,
			`policy ${p.policy}: would create`,
			`launcher ${p.launcher}: refused (not a file setup owns)`,
			`rule (claude) ${p.claudeRule}: refused (the launcher was refused)`,
			`rule (agy) ${p.agyRule}: refused (the launcher was refused)`,
			`next: move or remove ${p.launcher}, then run setup again`,
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(snapshot(p.dir)).toEqual(before);
	});

	test("a launcher that only quotes the marker on another line is foreign too", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(p.bin, { recursive: true });
		const second = launcherText(p.runtime)?.split("\n")[1] ?? "";
		fs.writeFileSync(p.launcher, `#!/bin/sh\necho hi\n${second}\n`, {
			mode: 0o755,
		});
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)[2]).toBe(
			`launcher ${p.launcher}: refused (not a file setup owns)`,
		);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
	});
});

describe("a launcher setup cannot write", () => {
	test("bun 1.4.3 refuses the launcher and both rules", async () => {
		const p = place();
		bothHarnesses(p);
		const result = await runSetup(
			seamFor(p, { runtime: { bunVersion: "1.4.3" } }),
			{ dryRun: false },
		);
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: refused (bun too old)`,
			`rule (claude) ${p.claudeRule}: refused (the launcher was refused)`,
			`rule (agy) ${p.agyRule}: refused (the launcher was refused)`,
			"next: install Bun 1.4.4 or newer (the version in MIN_BUN_VERSION), then run setup again",
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(exists(p.launcher)).toBe(false);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		expect<unknown>(exists(p.agyRule)).toBe(false);
		expect<unknown>(exists(p.policy)).toBe(true);
	});

	test("an unsafe entry path refuses the launcher and both rules", async () => {
		const p = place();
		bothHarnesses(p);
		const result = await runSetup(
			seamFor(p, {
				runtime: { entryPath: "/srv/check\nout/src/client/main.ts" },
			}),
			{ dryRun: false },
		);
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: refused (unsafe path)`,
			`rule (claude) ${p.claudeRule}: refused (the launcher was refused)`,
			`rule (agy) ${p.agyRule}: refused (the launcher was refused)`,
			"next: move the checkout to a path of printable ASCII characters, then run setup again",
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(exists(p.launcher)).toBe(false);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
	});

	test("an entry that is not a checkout's main.ts is an unsafe path too", async () => {
		const p = place();
		const result = await runSetup(
			seamFor(p, { runtime: { entryPath: `${p.dir}/elsewhere.ts` } }),
			{ dryRun: false },
		);
		expect<unknown>(lines(result.text)).toContain(
			`launcher ${p.launcher}: refused (unsafe path)`,
		);
		expect<unknown>(result.exit).toBe(1);
	});
});

describe("a rule item that is not ours", () => {
	test("a symlink at ~/.claude/rules is refused and its target untouched", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(`${p.dir}/elsewhere`);
		fs.symlinkSync(`${p.dir}/elsewhere`, `${p.claude}/rules`);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`rule (claude) ${p.claudeRule}: refused (not a file setup owns)`,
			`rule (agy) ${p.agyRule}: created`,
			`next: move or remove ${p.claude}/rules, then run setup again`,
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readdirSync(`${p.dir}/elsewhere`)).toEqual([]);
		expect<unknown>(fs.readlinkSync(`${p.claude}/rules`)).toBe(
			`${p.dir}/elsewhere`,
		);
	});

	test("the next line names the first directory below the harness directory that is not a real one", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(`${p.dir}/elsewhere`);
		fs.symlinkSync(`${p.dir}/elsewhere`, `${p.agy}/config`);
		const first = await runSetup(seamFor(p), { dryRun: true });
		expect<unknown>(lines(first.text)).toContain(
			`next: move or remove ${p.agy}/config, then run setup again`,
		);
		fs.unlinkSync(`${p.agy}/config`);
		fs.mkdirSync(`${p.agy}/config`);
		fs.writeFileSync(`${p.agy}/config/rules`, "a file, not a directory\n");
		const second = await runSetup(seamFor(p), { dryRun: true });
		expect<unknown>(lines(second.text)).toContain(
			`next: move or remove ${p.agy}/config/rules, then run setup again`,
		);
		expect<unknown>(second.text.includes(`move or remove ${p.agyRule}`)).toBe(
			false,
		);
	});

	test("a symlink as the rule file is refused and its target untouched", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(`${p.claude}/rules`);
		fs.writeFileSync(`${p.dir}/target.md`, "the target");
		fs.symlinkSync(`${p.dir}/target.md`, p.claudeRule);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toContain(
			`rule (claude) ${p.claudeRule}: refused (not a file setup owns)`,
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readFileSync(`${p.dir}/target.md`, "utf8")).toBe(
			"the target",
		);
		expect<unknown>(fs.readlinkSync(p.claudeRule)).toBe(`${p.dir}/target.md`);
	});

	test("a symlink at ~/.gemini/config is refused and its target untouched", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(`${p.dir}/elsewhere`);
		fs.symlinkSync(`${p.dir}/elsewhere`, `${p.agy}/config`);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toContain(
			`rule (agy) ${p.agyRule}: refused (not a file setup owns)`,
		);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readdirSync(`${p.dir}/elsewhere`)).toEqual([]);
	});

	test("a rule file that quotes the marker is refused and left as it is", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(`${p.claude}/rules`);
		const quoted = `my own rules\n${RULE_MARKER}\n`;
		fs.writeFileSync(p.claudeRule, quoted);
		fs.mkdirSync(`${p.agy}/config/rules`, { recursive: true });
		const quotedAgy = `${RULE_MARKER}\n---\ntrigger: always_on\n---\n`;
		fs.writeFileSync(p.agyRule, quotedAgy);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`rule (claude) ${p.claudeRule}: refused (not a file setup owns)`,
			`rule (agy) ${p.agyRule}: refused (not a file setup owns)`,
			`next: move or remove ${p.claudeRule}, then run setup again`,
			`next: move or remove ${p.agyRule}, then run setup again`,
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(1);
		expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(quoted);
		expect<unknown>(fs.readFileSync(p.agyRule, "utf8")).toBe(quotedAgy);
	});
});

describe("the PATH next line", () => {
	const ADD = (p: Place): string =>
		`next: add ${p.bin} to PATH so agents can run aimailbox`;

	test("appears when the bin directory is not on PATH, before the status line", async () => {
		const p = place();
		bothHarnesses(p);
		const result = await runSetup(seamFor(p, { env: {} }), { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			...freshLines(p),
			ADD(p),
			STATUS_NEXT,
		]);
		expect<unknown>(result.exit).toBe(0);
	});

	test("disappears when PATH holds the bin directory, a trailing slash ignored", async () => {
		const p = place();
		bothHarnesses(p);
		const exact = await runSetup(
			seamFor(p, { env: { PATH: `/usr/bin:${p.bin}:/bin` } }),
			{ dryRun: false },
		);
		expect<unknown>(lines(exact.text)).not.toContain(ADD(p));
		const slashed = await runSetup(
			seamFor(p, { env: { PATH: `${p.bin}//:/usr/bin` } }),
			{ dryRun: false },
		);
		expect<unknown>(lines(slashed.text)).not.toContain(ADD(p));
	});

	test("a prefix, a parent or a subdirectory of the bin directory does not count", async () => {
		const p = place();
		for (const entry of [
			`${p.bin}x`,
			path.dirname(p.bin),
			`${p.bin}/sub`,
			"",
			"relative/bin",
		]) {
			const result = await runSetup(
				seamFor(p, { env: { PATH: `/usr/bin:${entry}` } }),
				{ dryRun: true },
			);
			expect<unknown>(lines(result.text)).toContain(ADD(p));
		}
	});

	test("AIMAILBOX_BIN_DIR moves the launcher and the line names it", async () => {
		const p = place();
		const bin = `${p.dir}/mybin`;
		const result = await runSetup(
			seamFor(p, { env: { AIMAILBOX_BIN_DIR: `${bin}/`, PATH: "/usr/bin" } }),
			{ dryRun: false },
		);
		expect<unknown>(lines(result.text)).toContain(
			`launcher ${bin}/aimailbox: created`,
		);
		expect<unknown>(lines(result.text)).toContain(
			`next: add ${bin} to PATH so agents can run aimailbox`,
		);
		expect<unknown>(mode(`${bin}/aimailbox`)).toBe("755");
	});
});

describe("a dry run", () => {
	test("on a non-interactive seam prints would create lines and changes nothing", async () => {
		const p = place();
		bothHarnesses(p);
		const before = snapshot(p.dir);
		const result = await runSetup(seamFor(p, { interactive: false }), {
			dryRun: true,
		});
		expect<unknown>(lines(result.text)).toEqual(freshLines(p, "would create"));
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(snapshot(p.dir)).toEqual(before);
	});

	test("with a named harness whose directory is missing says would create for the file only", async () => {
		const p = place();
		const before = snapshot(p.dir);
		const result = await runSetup(seamFor(p, { interactive: false }), {
			harness: "agy",
			dryRun: true,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: would create`,
			`policy ${p.policy}: would create`,
			`launcher ${p.launcher}: would create`,
			`rule (agy) ${p.agyRule}: would create`,
		]);
		expect<unknown>(snapshot(p.dir)).toEqual(before);
	});

	test("after a real run says unchanged, and would update for a changed rule", async () => {
		const p = place();
		bothHarnesses(p);
		await runSetup(seamFor(p), { dryRun: false });
		fs.writeFileSync(p.claudeRule, `${RULE_MARKER}\nolder\n`);
		age(p.home);
		const before = snapshot(p.home);
		const result = await runSetup(seamFor(p, { interactive: false }), {
			dryRun: true,
		});
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: unchanged`,
			`policy ${p.policy}: unchanged`,
			`launcher ${p.launcher}: unchanged`,
			`rule (claude) ${p.claudeRule}: would update`,
			`rule (agy) ${p.agyRule}: unchanged`,
		]);
		expect<unknown>(result.exit).toBe(0);
		expect<unknown>(snapshot(p.home)).toEqual(before);
	});
	test("a stale own launcher: the dry run says would update and would create the rules, the real run agrees with it on every line but the verb", async () => {
		const p = place();
		bothHarnesses(p);
		await runSetup(seamFor(p), { dryRun: false });
		// the rule files are gone and the recorded entry path has moved: the own launcher is stale
		fs.rmSync(p.claudeRule);
		fs.rmSync(p.agyRule);
		const moved = { entryPath: `${p.dir}/other/src/client/main.ts` };
		age(p.home);
		const before = snapshot(p.home);
		const dry = await runSetup(
			seamFor(p, { interactive: false, runtime: moved }),
			{
				dryRun: true,
			},
		);
		expect<unknown>(lines(dry.text)).toEqual([
			`state directory ${p.data}: unchanged`,
			`policy ${p.policy}: unchanged`,
			`launcher ${p.launcher}: would update`,
			`rule (claude) ${p.claudeRule}: would create`,
			`rule (agy) ${p.agyRule}: would create`,
		]);
		expect<unknown>(dry.text.includes("refused")).toBe(false);
		expect<unknown>(dry.exit).toBe(0);
		expect<unknown>(snapshot(p.home)).toEqual(before);
		const real = await runSetup(seamFor(p, { runtime: moved }), {
			dryRun: false,
		});
		expect<unknown>(lines(real.text)).toEqual([
			`state directory ${p.data}: unchanged`,
			`policy ${p.policy}: unchanged`,
			`launcher ${p.launcher}: updated`,
			`rule (claude) ${p.claudeRule}: created`,
			`rule (agy) ${p.agyRule}: created`,
			STATUS_NEXT,
		]);
		expect<unknown>(real.exit).toBe(0);
		const plain = lines(real.text)
			.filter((line) => line !== STATUS_NEXT)
			.map((line) =>
				line
					.replace(": created", ": would create")
					.replace(": updated", ": would update"),
			);
		expect<unknown>(plain).toEqual(lines(dry.text));
		expect<unknown>(fs.readFileSync(p.claudeRule, "utf8")).toBe(
			claudeRuleText(),
		);
	});
});

describe("the terminal and the home", () => {
	test("a write run on a non-interactive seam returns NO_TERMINAL_SETUP and creates nothing", async () => {
		const p = place();
		bothHarnesses(p);
		const before = snapshot(p.dir);
		const result = await runSetup(seamFor(p, { interactive: false }), {
			dryRun: false,
		});
		expect<unknown>(result).toEqual({ text: NO_TERMINAL_SETUP, exit: 1 });
		expect<unknown>(NO_TERMINAL_SETUP).toBe(
			"setup needs a human at an interactive terminal; nothing was changed.",
		);
		expect<unknown>(snapshot(p.dir)).toEqual(before);
	});

	test("the terminal check comes before any read, and before the home check", async () => {
		const p = place();
		const touched: string[] = [];
		const base = seamFor(p, { interactive: false, homeDir: "" });
		const watched: Seam = {
			...base,
			fs: new Proxy(base.fs, {
				get(target, name) {
					touched.push(String(name));
					return Reflect.get(target, name);
				},
			}),
		};
		const result = await runSetup(watched, { dryRun: false });
		expect<unknown>(result).toEqual({ text: NO_TERMINAL_SETUP, exit: 1 });
		expect<unknown>(touched).toEqual([]);
	});

	test("an empty home, and a relative home, give NO_HOME with exit 3 and write nothing", async () => {
		for (const homeDir of ["", "relative/home"]) {
			const p = place();
			const before = snapshot(p.dir);
			const result = await runSetup(seamFor(p, { homeDir }), {
				dryRun: false,
			});
			expect<unknown>(result).toEqual({ text: NO_HOME, exit: 3 });
			expect<unknown>(snapshot(p.dir)).toEqual(before);
		}
	});

	test("an empty home is NO_HOME in a dry run too", async () => {
		const p = place();
		const result = await runSetup(seamFor(p, { homeDir: "" }), {
			dryRun: true,
		});
		expect<unknown>(result).toEqual({ text: NO_HOME, exit: 3 });
	});

	test("no home but every directory named by variables works", async () => {
		const p = place();
		const env = {
			PATH: "/usr/bin",
			AIMAILBOX_DATA_DIR: `${p.dir}/d`,
			AIMAILBOX_CONFIG_DIR: `${p.dir}/c`,
			AIMAILBOX_BIN_DIR: `${p.dir}/b`,
			CLAUDE_CONFIG_DIR: `${p.dir}/cl`,
		};
		const result = await runSetup(seamFor(p, { homeDir: "", env }), {
			harness: "claude",
			dryRun: false,
		});
		expect<unknown>(lines(result.text).slice(0, 4)).toEqual([
			`state directory ${p.dir}/d: created`,
			`policy ${p.dir}/c/policy.json: created`,
			`launcher ${p.dir}/b/aimailbox: created`,
			`rule (claude) ${p.dir}/cl/rules/aimailbox.md: created`,
		]);
		expect<unknown>(result.exit).toBe(0);
	});

	test("no home and the agy directory needed gives NO_HOME", async () => {
		const p = place();
		const env = {
			AIMAILBOX_DATA_DIR: `${p.dir}/d`,
			AIMAILBOX_CONFIG_DIR: `${p.dir}/c`,
			AIMAILBOX_BIN_DIR: `${p.dir}/b`,
		};
		const result = await runSetup(seamFor(p, { homeDir: "", env }), {
			harness: "agy",
			dryRun: false,
		});
		expect<unknown>(result).toEqual({ text: NO_HOME, exit: 3 });
		expect<unknown>(exists(`${p.dir}/d`)).toBe(false);
	});
});

const stoppedAt = (label: string): string =>
	`stopped at ${label}: the client failed; the items above were done; run it again after fixing the cause`;

/** Every entry below `dir`, without following links, as sorted relative paths. */
function tree(dir: string): string[] {
	return snapshot(dir).map(
		(entry) => entry.slice(dir.length + 1).split(" ")[0] ?? "",
	);
}

describe("a seam that fails halfway", () => {
	test("a writeTextAtomic that throws stops at the policy, after the state directory, exit 3", async () => {
		const p = place();
		bothHarnesses(p);
		const base = seamFor(p);
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async writeTextAtomic() {
					throw new Error("disk full");
				},
			},
		};
		const result = await runSetup(failing, { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			stoppedAt("policy"),
		]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("disk full")).toBe(false);
		expect<unknown>(exists(p.policy)).toBe(false);
		expect<unknown>(exists(p.launcher)).toBe(false);
	});

	test("a mkdirp that throws for the bin directory stops at the launcher, after the state directory and the policy", async () => {
		const p = place();
		bothHarnesses(p);
		const before = tree(p.home);
		const base = seamFor(p);
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async mkdirp(dir, dirMode) {
					if (dir === p.bin) throw new Error("permission denied");
					return base.fs.mkdirp(dir, dirMode);
				},
			},
		};
		const result = await runSetup(failing, { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			stoppedAt("launcher"),
		]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("permission denied")).toBe(false);
		// nothing besides the two items (and their parent directories) changed
		expect<unknown>(tree(p.home).sort()).toEqual(
			[
				...before,
				".config",
				".config/aimailbox",
				".config/aimailbox/policy.json",
				".local",
				".local/share",
				".local/share/aimailbox",
			].sort(),
		);
	});

	test("a write that throws for the Claude rule stops at the rule, after the launcher was written", async () => {
		const p = place();
		bothHarnesses(p);
		const before = tree(p.home);
		const base = seamFor(p);
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async writeTextAtomic(file, text, fileMode) {
					if (file === p.claudeRule) throw new Error("disk full");
					return base.fs.writeTextAtomic(file, text, fileMode);
				},
			},
		};
		const result = await runSetup(failing, { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			stoppedAt("rule (claude)"),
		]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		expect<unknown>(exists(p.agyRule)).toBe(false);
		expect<unknown>(tree(p.home).sort()).toEqual(
			[
				...before,
				".claude/rules",
				".config",
				".config/aimailbox",
				".config/aimailbox/policy.json",
				".local",
				".local/bin",
				".local/bin/aimailbox",
				".local/share",
				".local/share/aimailbox",
			].sort(),
		);
	});
	test("a mkdirp that throws for the state directory stops at the state directory with no other line, exit 3", async () => {
		const p = place();
		bothHarnesses(p);
		const before = tree(p.home);
		const base = seamFor(p);
		const failing: Seam = {
			...base,
			fs: {
				...base.fs,
				async mkdirp(dir, dirMode) {
					if (dir === p.data) {
						throw Object.assign(new Error("EACCES: permission denied"), {
							code: "EACCES",
						});
					}
					return base.fs.mkdirp(dir, dirMode);
				},
			},
		};
		const result = await runSetup(failing, { dryRun: false });
		expect<unknown>(lines(result.text)).toEqual([stoppedAt("state directory")]);
		expect<unknown>(result.exit).toBe(3);
		expect<unknown>(result.text.includes("EACCES")).toBe(false);
		// no policy, launcher or rule was written or even attempted
		expect<unknown>(exists(p.policy)).toBe(false);
		expect<unknown>(exists(p.launcher)).toBe(false);
		expect<unknown>(exists(p.claudeRule)).toBe(false);
		expect<unknown>(exists(p.agyRule)).toBe(false);
		expect<unknown>(tree(p.home)).toEqual(before);
	});
});

describe("a path that should be a directory but is not one (capstone AB-2, SC-1)", () => {
	/** A dry run, then the real run: the outcome lines with `would ` removed, and both exit codes. */
	async function both(
		p: Place,
		options: { harness?: "claude" | "agy" | "all" } = {},
		seamOptions: Options = {},
	): Promise<{ dry: string[]; real: string[]; exits: number[] }> {
		const dry = await runSetup(seamFor(p, seamOptions), {
			...options,
			dryRun: true,
		});
		const real = await runSetup(seamFor(p, seamOptions), {
			...options,
			dryRun: false,
		});
		const plain = (text: string): string[] =>
			lines(text)
				.filter((line) => !line.startsWith("next: run aimailbox status"))
				.map((line) =>
					line
						.replace(": would create", ": created")
						.replace(": would update", ": updated"),
				);
		return {
			dry: plain(dry.text),
			real: plain(real.text),
			exits: [dry.exit, real.exit],
		};
	}

	for (const [label, make] of [
		[
			"a symlink to a regular file",
			(p: Place) => {
				fs.writeFileSync(`${p.dir}/plain`, "a file");
				fs.symlinkSync(`${p.dir}/plain`, p.data);
			},
		],
		[
			"a symlink to a FIFO",
			(p: Place) => {
				const made = Bun.spawnSync(["mkfifo", `${p.dir}/fifo`]);
				if (made.exitCode !== 0) throw new Error("mkfifo failed");
				fs.symlinkSync(`${p.dir}/fifo`, p.data);
			},
		],
	] as const) {
		test(`the state directory as ${label} is refused, in the dry run and the real run alike`, async () => {
			const p = place();
			bothHarnesses(p);
			fs.mkdirSync(path.dirname(p.data), { recursive: true });
			make(p);
			const r = await both(p);
			expect<unknown>(r.real).toEqual(r.dry);
			expect<unknown>(r.real).toContain(
				`state directory ${p.data}: refused (not a file setup owns)`,
			);
			expect<unknown>(r.real).toContain(
				`next: move or remove ${p.data}, then run setup again`,
			);
			expect<unknown>(r.exits).toEqual([1, 1]);
		});
	}

	test("~/.claude a regular file is not a harness found: no Claude rule line, the dry run and the real run agree, exit 0", async () => {
		const p = place();
		fs.writeFileSync(p.claude, "a file\n");
		fs.mkdirSync(p.agy);
		const r = await both(p);
		expect<unknown>(r.real).toEqual(r.dry);
		expect<unknown>(r.real).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: created`,
			`rule (agy) ${p.agyRule}: created`,
		]);
		expect<unknown>(r.exits).toEqual([0, 0]);
		expect<unknown>(fs.readFileSync(p.claude, "utf8")).toBe("a file\n");
	});

	test("a ~/.claude that is a symlink to a directory is still found", async () => {
		const p = place();
		fs.mkdirSync(`${p.dir}/dotfiles-claude`);
		fs.symlinkSync(`${p.dir}/dotfiles-claude`, p.claude);
		const result = await runSetup(seamFor(p), { dryRun: true });
		expect<unknown>(lines(result.text)).toContain(
			`rule (claude) ${p.claudeRule}: would create`,
		);
	});

	for (const [label, make] of [
		["a regular file", (p: Place) => fs.writeFileSync(p.claude, "a file\n")],
		[
			"a dangling symlink",
			(p: Place) => fs.symlinkSync(`${p.dir}/nowhere`, p.claude),
		],
	] as const) {
		test(`--harness claude with ~/.claude ${label}: the rule is refused, never a throw, and the dry run and the real run agree`, async () => {
			const p = place();
			make(p);
			const r = await both(p, { harness: "claude" });
			expect<unknown>(r.real).toEqual(r.dry);
			expect<unknown>(r.real).toEqual([
				`state directory ${p.data}: created`,
				`policy ${p.policy}: created`,
				`launcher ${p.launcher}: created`,
				`rule (claude) ${p.claudeRule}: refused (not a file setup owns)`,
				`next: move or remove ${p.claude}, then run setup again`,
			]);
			expect<unknown>(r.exits).toEqual([1, 1]);
			expect<unknown>(exists(`${p.dir}/nowhere`)).toBe(false);
		});
	}

	for (const [label, make] of [
		["a regular file", (dir: string) => fs.writeFileSync(dir, "a file\n")],
		[
			"a FIFO",
			(dir: string) => {
				const made = Bun.spawnSync(["mkfifo", dir]);
				if (made.exitCode !== 0) throw new Error("mkfifo failed");
			},
		],
		[
			"a dangling symlink",
			(dir: string) => fs.symlinkSync(`${dir}-nowhere`, dir),
		],
	] as const) {
		test(`the policy directory (AIMAILBOX_CONFIG_DIR) as ${label}: the policy is refused in the dry run and the real run alike, exit 1 (capstone R2-1)`, async () => {
			const p = place();
			bothHarnesses(p);
			const config = `${p.dir}/config`;
			make(config);
			const env = { PATH: p.bin, AIMAILBOX_CONFIG_DIR: config };
			const r = await both(p, {}, { env });
			expect<unknown>(r.real).toEqual(r.dry);
			expect<unknown>(r.real).toEqual([
				`state directory ${p.data}: created`,
				`policy ${config}/policy.json: refused (not a file setup owns)`,
				`launcher ${p.launcher}: created`,
				`rule (claude) ${p.claudeRule}: created`,
				`rule (agy) ${p.agyRule}: created`,
				`next: move or remove ${config}, then run setup again`,
			]);
			expect<unknown>(r.exits).toEqual([1, 1]);
			expect<unknown>(exists(`${config}-nowhere`)).toBe(false);
		});
	}

	test("the policy directory as a symlink loop is refused like the other items, in the dry run and the real run alike (capstone R3-1)", async () => {
		const p = place();
		bothHarnesses(p);
		fs.symlinkSync(`${p.dir}/loop-b`, `${p.dir}/loop-a`);
		fs.symlinkSync(`${p.dir}/loop-a`, `${p.dir}/loop-b`);
		const env = { PATH: p.bin, AIMAILBOX_CONFIG_DIR: `${p.dir}/loop-a` };
		const r = await both(p, {}, { env });
		expect<unknown>(r.real).toEqual(r.dry);
		expect<unknown>(r.real).toContain(
			`policy ${p.dir}/loop-a/policy.json: refused (not a file setup owns)`,
		);
		expect<unknown>(r.real).toContain(
			`next: move or remove ${p.dir}/loop-a, then run setup again`,
		);
		expect<unknown>(r.exits).toEqual([1, 1]);
	});

	test("the policy directory as a symlink to a directory is used: the policy is created there", async () => {
		const p = place();
		fs.mkdirSync(`${p.dir}/real-config`);
		fs.symlinkSync(`${p.dir}/real-config`, `${p.dir}/config`);
		const env = { PATH: p.bin, AIMAILBOX_CONFIG_DIR: `${p.dir}/config` };
		const r = await both(p, {}, { env });
		expect<unknown>(r.dry).toContain(
			`policy ${p.dir}/config/policy.json: created`,
		);
		expect<unknown>(r.real).toContain(
			`policy ${p.dir}/config/policy.json: created`,
		);
		expect<unknown>(r.exits).toEqual([0, 0]);
		expect<unknown>(exists(`${p.dir}/real-config/policy.json`)).toBe(true);
	});

	for (const [name, variable, label] of [
		["the state directory", "AIMAILBOX_DATA_DIR", "state directory"],
		["the policy directory", "AIMAILBOX_CONFIG_DIR", "policy"],
		["the bin directory", "AIMAILBOX_BIN_DIR", "launcher"],
	] as const) {
		test(`${name} below a regular file is refused at that file, in the dry run and the real run alike`, async () => {
			const p = place();
			const file = `${p.dir}/plain`;
			fs.writeFileSync(file, "a file\n");
			const env: Record<string, string> = { PATH: "/usr/bin" };
			env[variable] = `${file}/sub`;
			const r = await both(p, {}, { env });
			expect<unknown>(r.real).toEqual(r.dry);
			expect<unknown>(
				r.real.some(
					(line) =>
						line.startsWith(`${label} ${file}/sub`) &&
						line.endsWith(": refused (not a file setup owns)"),
				),
			).toBe(true);
			expect<unknown>(r.real).toContain(
				`next: move or remove ${file}, then run setup again`,
			);
			expect<unknown>(r.exits).toEqual([1, 1]);
		});
	}

	test("CLAUDE_CONFIG_DIR below a regular file with --harness claude: the rule is refused at that file, never a throw", async () => {
		const p = place();
		const file = `${p.dir}/plain`;
		fs.writeFileSync(file, "a file\n");
		const env = { PATH: p.bin, CLAUDE_CONFIG_DIR: `${file}/claude` };
		const r = await both(p, { harness: "claude" }, { env });
		expect<unknown>(r.real).toEqual(r.dry);
		expect<unknown>(r.real).toContain(
			`rule (claude) ${file}/claude/rules/aimailbox.md: refused (not a file setup owns)`,
		);
		expect<unknown>(r.real).toContain(
			`next: move or remove ${file}, then run setup again`,
		);
		expect<unknown>(r.exits).toEqual([1, 1]);
	});

	test("~/.local/bin a regular file: the launcher is refused, the rules with it, in the dry run and the real run alike, exit 1", async () => {
		const p = place();
		bothHarnesses(p);
		fs.mkdirSync(path.dirname(p.bin), { recursive: true });
		fs.writeFileSync(p.bin, "not a directory\n");
		const r = await both(p);
		expect<unknown>(r.real).toEqual(r.dry);
		expect<unknown>(r.real).toEqual([
			`state directory ${p.data}: created`,
			`policy ${p.policy}: created`,
			`launcher ${p.launcher}: refused (not a file setup owns)`,
			`rule (claude) ${p.claudeRule}: refused (the launcher was refused)`,
			`rule (agy) ${p.agyRule}: refused (the launcher was refused)`,
			`next: move or remove ${p.bin}, then run setup again`,
		]);
		expect<unknown>(r.exits).toEqual([1, 1]);
		expect<unknown>(fs.readFileSync(p.bin, "utf8")).toBe("not a directory\n");
	});

	test("AIMAILBOX_BIN_DIR a regular file: the launcher is refused, in the dry run and the real run alike", async () => {
		const p = place();
		const bin = `${p.dir}/mybin`;
		fs.writeFileSync(bin, "not a directory\n");
		const r = await both(p, {}, { env: { PATH: bin, AIMAILBOX_BIN_DIR: bin } });
		expect<unknown>(r.real).toEqual(r.dry);
		expect<unknown>(r.real).toContain(
			`launcher ${bin}/aimailbox: refused (not a file setup owns)`,
		);
		expect<unknown>(r.real).toContain(
			`next: move or remove ${bin}, then run setup again`,
		);
		expect<unknown>(r.exits).toEqual([1, 1]);
	});
});

describe("the output", () => {
	test("never holds the text of a file", async () => {
		const p = place();
		bothHarnesses(p);
		const result = await runSetup(seamFor(p), { dryRun: false });
		expect<unknown>(result.text.includes(RULE_MARKER)).toBe(false);
		expect<unknown>(result.text.includes("#!/bin/sh")).toBe(false);
		expect<unknown>(result.text.includes("formatVersion")).toBe(false);
	});

	test("a path with a control character is shown through showPath", async () => {
		const p = place();
		const result = await runSetup(
			seamFor(p, {
				env: { AIMAILBOX_DATA_DIR: `${p.dir}/da\nta`, PATH: p.bin },
			}),
			{ dryRun: true },
		);
		expect<unknown>(lines(result.text)).toContain(
			`state directory "${p.dir}/da\\u{a}ta": would create`,
		);
	});
});
