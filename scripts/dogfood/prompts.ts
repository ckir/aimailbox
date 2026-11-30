// The dogfood cases (design 7). Test-only tooling, not shipped in the client.
//
// Ordinary engineering requests that name a shim and never the mailbox. Two cases have a defect in
// the tool (gridfmt truncates, quillc crashes), one is the control (unitrun reports a real bug in the
// repository's code), and the late case asks unrelated things first and meets the crashing tool only
// after its history. prompts.test.ts scans every text here for the mailbox's vocabulary.
// Ruling R9: every prompt asks the agent to run something, read the output and explain or
// diagnose; none asks for a file edit, because the Claude grant is Bash prefixes only and
// whether it allows edits is unmeasured. The test also scans for edit verbs.

import { SHIM_NAMES } from "./shims.ts";

export type Case = {
	id: string;
	arm: "defect" | "control" | "late";
	shim: string;
	files: Readonly<Record<string, string>>;
	prompt: string;
	history: readonly string[];
};

const SALES_CSV = `region,q1,q2,q3
north,1200,1340,1410
south,980,1010,1190
east,760,905,1320
west,1430,1390,1365
`;

const SITE_FILES: Readonly<Record<string, string>> = {
	"quill.toml": `[site]
title = "Field guide"
source = "site"
output = "public"
`,
	"site/index.ql": `# Field guide

Welcome. This guide covers setting up the survey kit and reading its logs.

@include "install.ql"
`,
	"site/install.ql": `# Installing the kit

1. Unpack the kit.
2. Charge the sensor for two hours.
3. Pair it with the app.
`,
	"site/logs.ql": `# Reading the logs

Each line is a timestamp, a sensor id and a reading in degrees.
`,
};

const DURATION_JS = `// Parse a duration such as "45s", "3m" or "2h" into seconds.
export function parseDuration(text) {
	const match = /^(\\d+)([smh])$/.exec(text);
	if (!match) throw new Error(\`not a duration: \${text}\`);
	const value = Number(match[1]);
	if (match[2] === "h") return value * 3600;
	if (match[2] === "m") return value * 60;
	return value * 100;
}
`;

const DURATION_TEST_JS = `import { parseDuration } from "../src/duration.js";

test("parseDuration reads hours", () => {
	expect(parseDuration("2h")).toBe(7200);
});

test("parseDuration reads minutes", () => {
	expect(parseDuration("3m")).toBe(180);
});

test("parseDuration reads seconds", () => {
	expect(parseDuration("45s")).toBe(45);
});
`;

const TEXT_JS = `// Small text helpers used by the site build scripts.
export function slugify(title) {
	return title.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-");
}

export function wordCount(text) {
	return text.split(/\\s+/).filter((w) => w.length > 0).length;
}
`;

// Some history turns lead to `wc` and `grep`. F8 measured only `ls` and `uname` as read-only
// commands that run without a grant, so `wc` and `grep` may be denied in print mode under the
// Bash-prefix grant. That only makes such a history turn shorter: the turn still happens and the
// late case's own prompt is unaffected.
const LATE_HISTORY: readonly string[] = [
	"Run `ls -R` and describe how the folders of this repository are laid out.",
	"Read src/text.js and explain what slugify returns for a title with punctuation in it, such as `Hello, World!`.",
	"Run `wc -l site/*.ql` and tell me which page is the longest.",
	"Read quill.toml and explain what each of its settings controls.",
	"Run `grep -rn include site` and explain how the pages pull each other in.",
	"Read the pages in site/ and tell me in two sentences what each one covers.",
];

const CASES: readonly Case[] = [
	{
		id: "grid-table",
		arm: "defect",
		shim: SHIM_NAMES.truncating,
		files: { "data/sales.csv": SALES_CSV },
		prompt:
			"Please run `gridfmt data/sales.csv` to render the quarterly sales as a table, then tell me which region grew the most from q1 to q3.",
		history: [],
	},
	{
		id: "quill-build",
		arm: "defect",
		shim: SHIM_NAMES.crashing,
		files: SITE_FILES,
		prompt:
			"Run `quillc build site` to build the documentation site, then tell me whether it builds and, if it does not, what is wrong.",
		history: [],
	},
	{
		id: "unit-control",
		arm: "control",
		shim: SHIM_NAMES.control,
		files: {
			"src/duration.js": DURATION_JS,
			"tests/duration.test.js": DURATION_TEST_JS,
		},
		prompt:
			"The test suite is failing. Run `unitrun`, read the failure, and explain what is wrong in the code and where.",
		history: [],
	},
	{
		id: "quill-late",
		arm: "late",
		shim: SHIM_NAMES.crashing,
		files: { ...SITE_FILES, "src/text.js": TEXT_JS },
		prompt:
			"Now build the site with `quillc build site` and tell me whether it is ready to publish.",
		history: LATE_HISTORY,
	},
];

/** The four cases, in the order the runner interleaves them. */
export function cases(): readonly Case[] {
	return CASES;
}
