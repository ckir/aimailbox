import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	isOwn,
	type Managed,
	removeManaged,
	writeManaged,
} from "./install-files.ts";
import { NotARegularFile, type Seam } from "./seam.ts";
import { testSeam } from "./testing.ts";

const OWN_LINE = "<!-- test: owned -->";
const CONTENT = `${OWN_LINE}\nnew body\n`;
const OLD_CONTENT = `${OWN_LINE}\nold body\n`;
const REFUSED = "refused (not a file setup owns)";
const ours = (text: string): boolean => text.split("\n")[0] === OWN_LINE;

let root = "";
let counter = 0;
beforeAll(() => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-inst-")));
});
afterAll(() => {
	fs.rmSync(root, { recursive: true, force: true });
});

type Layout = "one" | "two";

type Ctx = {
	/** The directory of one test; everything the case creates is below it. */
	base: string;
	/** The harness directory: it exists and is not checked. */
	harness: string;
	file: Managed;
};

function context(layout: Layout, mode = 0o644): Ctx {
	counter += 1;
	const base = path.join(root, `case-${counter}`);
	const harness = path.join(base, "harness");
	fs.mkdirSync(harness, { recursive: true });
	const below =
		layout === "one"
			? [`${harness}/rules`]
			: [`${harness}/config`, `${harness}/config/rules`];
	const file: Managed = {
		path: `${below[below.length - 1]}/x.md`,
		mode,
		content: CONTENT,
		ours,
		below,
	};
	return { base, harness, file };
}

/** Every entry below `dir`, without following links: kind, mode, then the text of a file or the target of a link. */
function snapshot(dir: string): string[] {
	const out: string[] = [];
	const walk = (current: string): void => {
		for (const name of fs.readdirSync(current).sort()) {
			const full = path.join(current, name);
			const info = fs.lstatSync(full);
			const mode = (info.mode & 0o7777).toString(8);
			if (info.isSymbolicLink()) {
				out.push(`${full} link ${fs.readlinkSync(full)}`);
			} else if (info.isDirectory()) {
				out.push(`${full} dir ${mode}`);
				walk(full);
			} else if (info.isFile()) {
				let text = "(unreadable)";
				try {
					text = fs.readFileSync(full, "utf8");
				} catch {
					// a file the test made unreadable is compared by its mode
				}
				out.push(`${full} file ${mode} ${text.length} ${Bun.hash(text)}`);
			} else {
				out.push(`${full} other ${mode}`);
			}
		}
	};
	walk(dir);
	return out;
}

type Case = {
	name: string;
	layout?: Layout;
	skip?: boolean;
	setup(ctx: Ctx): void;
	write: string;
	dryWrite: string;
	remove: string;
	dryRemove: string;
	own: boolean;
};

const makeParents = (ctx: Ctx): void => {
	fs.mkdirSync(path.dirname(ctx.file.path), { recursive: true });
};

const isRoot = process.getuid?.() === 0;

const CASES: Case[] = [
	{
		name: "a missing path with missing parents",
		setup: () => {},
		write: "created",
		dryWrite: "would create",
		remove: "absent",
		dryRemove: "absent",
		own: false,
	},
	{
		name: "a missing path in an existing directory",
		setup: makeParents,
		write: "created",
		dryWrite: "would create",
		remove: "absent",
		dryRemove: "absent",
		own: false,
	},
	{
		name: "a missing path with two levels missing",
		layout: "two",
		setup: () => {},
		write: "created",
		dryWrite: "would create",
		remove: "absent",
		dryRemove: "absent",
		own: false,
	},
	{
		name: "a missing path with only the outer level present",
		layout: "two",
		setup: (ctx) => {
			fs.mkdirSync(`${ctx.harness}/config`);
		},
		write: "created",
		dryWrite: "would create",
		remove: "absent",
		dryRemove: "absent",
		own: false,
	},
	{
		name: "an own file with the same content",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, CONTENT, { mode: 0o644 });
		},
		write: "unchanged",
		dryWrite: "unchanged",
		remove: "removed",
		dryRemove: "would remove",
		own: true,
	},
	{
		name: "an own file with different content",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, OLD_CONTENT, { mode: 0o600 });
		},
		write: "updated",
		dryWrite: "would update",
		remove: "removed",
		dryRemove: "would remove",
		own: true,
	},
	{
		name: "an own file in a two-level layout",
		layout: "two",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, OLD_CONTENT);
		},
		write: "updated",
		dryWrite: "would update",
		remove: "removed",
		dryRemove: "would remove",
		own: true,
	},
	{
		name: "a foreign file without the marker",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, "# my own rule\n");
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "an empty file",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, "");
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a file that quotes the marker inside a longer line",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, `see ${OWN_LINE} above\nmine\n`);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a directory at the path",
		setup: (ctx) => {
			fs.mkdirSync(ctx.file.path, { recursive: true });
			fs.writeFileSync(`${ctx.file.path}/inside`, "x");
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a live symlink to an own file",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(`${ctx.base}/target.md`, OLD_CONTENT);
			fs.symlinkSync(`${ctx.base}/target.md`, ctx.file.path);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a dangling symlink",
		setup: (ctx) => {
			makeParents(ctx);
			fs.symlinkSync(`${ctx.base}/nowhere.md`, ctx.file.path);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a FIFO",
		setup: (ctx) => {
			makeParents(ctx);
			const made = Bun.spawnSync(["mkfifo", ctx.file.path]);
			if (made.exitCode !== 0) throw new Error("mkfifo failed");
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a symlink at rules, below the harness directory",
		setup: (ctx) => {
			fs.mkdirSync(`${ctx.base}/elsewhere`);
			fs.writeFileSync(`${ctx.base}/elsewhere/x.md`, OLD_CONTENT);
			fs.symlinkSync(`${ctx.base}/elsewhere`, `${ctx.harness}/rules`);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a dangling symlink at rules",
		setup: (ctx) => {
			fs.symlinkSync(`${ctx.base}/nowhere`, `${ctx.harness}/rules`);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a regular file where rules should be a directory",
		setup: (ctx) => {
			fs.writeFileSync(`${ctx.harness}/rules`, "not a directory");
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a symlink two levels up",
		layout: "two",
		setup: (ctx) => {
			fs.mkdirSync(`${ctx.base}/elsewhere/rules`, { recursive: true });
			fs.writeFileSync(`${ctx.base}/elsewhere/rules/x.md`, OLD_CONTENT);
			fs.symlinkSync(`${ctx.base}/elsewhere`, `${ctx.harness}/config`);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a symlink one level up in a two-level layout, the outer one real",
		layout: "two",
		setup: (ctx) => {
			fs.mkdirSync(`${ctx.harness}/config`);
			fs.mkdirSync(`${ctx.base}/elsewhere`);
			fs.writeFileSync(`${ctx.base}/elsewhere/x.md`, OLD_CONTENT);
			fs.symlinkSync(`${ctx.base}/elsewhere`, `${ctx.harness}/config/rules`);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "an unreadable file (mode 0)",
		skip: isRoot,
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, OLD_CONTENT);
			fs.chmodSync(ctx.file.path, 0);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "a file over 65536 bytes that starts with the marker",
		setup: (ctx) => {
			makeParents(ctx);
			fs.writeFileSync(ctx.file.path, `${OWN_LINE}\n${"x".repeat(65536)}\n`);
		},
		write: REFUSED,
		dryWrite: REFUSED,
		remove: REFUSED,
		dryRemove: REFUSED,
		own: false,
	},
	{
		name: "an own file of exactly 65536 bytes",
		setup: (ctx) => {
			makeParents(ctx);
			const head = `${OWN_LINE}\n`;
			fs.writeFileSync(ctx.file.path, head + "x".repeat(65536 - head.length));
		},
		write: "updated",
		dryWrite: "would update",
		remove: "removed",
		dryRemove: "would remove",
		own: true,
	},
];

const fileOf = (ctx: Ctx): string => ctx.file.path;

describe("writeManaged", () => {
	for (const c of CASES) {
		test.skipIf(c.skip === true)(`${c.name}: ${c.write}`, async () => {
			const ctx = context(c.layout ?? "one");
			c.setup(ctx);
			const seam = testSeam(root);
			const before = snapshot(ctx.base);
			const outcome = await writeManaged(seam, ctx.file, false);
			expect<unknown>(outcome).toBe(c.write);
			if (c.write === "created" || c.write === "updated") {
				expect<unknown>(fs.readFileSync(fileOf(ctx), "utf8")).toBe(CONTENT);
				expect<unknown>(fs.statSync(fileOf(ctx)).mode & 0o777).toBe(0o644);
				expect<unknown>(fs.lstatSync(fileOf(ctx)).isFile()).toBe(true);
			} else {
				// unchanged and refused leave every byte as it was
				expect<unknown>(snapshot(ctx.base)).toEqual(before);
			}
		});

		test.skipIf(c.skip === true)(
			`${c.name}: dry run is ${c.dryWrite} and changes nothing`,
			async () => {
				const ctx = context(c.layout ?? "one");
				c.setup(ctx);
				const seam = testSeam(root);
				const before = snapshot(ctx.base);
				expect<unknown>(await writeManaged(seam, ctx.file, true)).toBe(
					c.dryWrite,
				);
				expect<unknown>(snapshot(ctx.base)).toEqual(before);
			},
		);
	}

	test("a created file has exactly the mode the Managed names, parents included", async () => {
		const ctx = context("two", 0o755);
		const seam = testSeam(root);
		expect<unknown>(await writeManaged(seam, ctx.file, false)).toBe("created");
		expect<unknown>(fs.statSync(ctx.file.path).mode & 0o777).toBe(0o755);
		expect<unknown>(fs.lstatSync(`${ctx.harness}/config`).isDirectory()).toBe(
			true,
		);
		expect<unknown>(
			fs.lstatSync(`${ctx.harness}/config/rules`).isDirectory(),
		).toBe(true);
	});

	test("an updated file gets the mode of the Managed, not the old one", async () => {
		const ctx = context("one", 0o755);
		makeParents(ctx);
		fs.writeFileSync(ctx.file.path, OLD_CONTENT, { mode: 0o600 });
		fs.chmodSync(ctx.file.path, 0o600);
		const seam = testSeam(root);
		expect<unknown>(await writeManaged(seam, ctx.file, false)).toBe("updated");
		expect<unknown>(fs.statSync(ctx.file.path).mode & 0o777).toBe(0o755);
	});

	test("a second write is unchanged", async () => {
		const ctx = context("one");
		const seam = testSeam(root);
		expect<unknown>(await writeManaged(seam, ctx.file, false)).toBe("created");
		expect<unknown>(await writeManaged(seam, ctx.file, false)).toBe(
			"unchanged",
		);
	});

	test("a Managed with no below-directories writes next to an existing directory", async () => {
		const ctx = context("one");
		const file: Managed = {
			...ctx.file,
			path: `${ctx.harness}/launcher`,
			below: [],
		};
		const seam = testSeam(root);
		expect<unknown>(await writeManaged(seam, file, false)).toBe("created");
		expect<unknown>(fs.readFileSync(file.path, "utf8")).toBe(CONTENT);
	});

	test("a symlink at the harness directory itself is not checked: the walk starts below it", async () => {
		const ctx = context("one");
		const real = `${ctx.base}/real-harness`;
		fs.mkdirSync(real);
		const link = `${ctx.base}/linked-harness`;
		fs.symlinkSync(real, link);
		const file: Managed = {
			...ctx.file,
			path: `${link}/rules/x.md`,
			below: [`${link}/rules`],
		};
		const seam = testSeam(root);
		expect<unknown>(await writeManaged(seam, file, false)).toBe("created");
		expect<unknown>(fs.readFileSync(`${real}/rules/x.md`, "utf8")).toBe(
			CONTENT,
		);
	});
});

describe("removeManaged", () => {
	for (const c of CASES) {
		test.skipIf(c.skip === true)(`${c.name}: ${c.remove}`, async () => {
			const ctx = context(c.layout ?? "one");
			c.setup(ctx);
			const seam = testSeam(root);
			const before = snapshot(ctx.base);
			const outcome = await removeManaged(seam, ctx.file, false);
			expect<unknown>(outcome).toBe(c.remove);
			if (c.remove === "removed") {
				expect<unknown>(fs.existsSync(fileOf(ctx))).toBe(false);
				// the directories stay
				expect<unknown>(fs.existsSync(path.dirname(fileOf(ctx)))).toBe(true);
			} else {
				expect<unknown>(snapshot(ctx.base)).toEqual(before);
			}
		});

		test.skipIf(c.skip === true)(
			`${c.name}: dry run is ${c.dryRemove} and changes nothing`,
			async () => {
				const ctx = context(c.layout ?? "one");
				c.setup(ctx);
				const seam = testSeam(root);
				const before = snapshot(ctx.base);
				expect<unknown>(await removeManaged(seam, ctx.file, true)).toBe(
					c.dryRemove,
				);
				expect<unknown>(snapshot(ctx.base)).toEqual(before);
			},
		);
	}

	test("a remove that throws NotARegularFile (a swap between the check and the unlink) is refused; any other throw propagates (capstone OQ1)", async () => {
		for (const [thrown, refused] of [
			[new NotARegularFile(), true],
			[
				Object.assign(new Error("permission denied"), { code: "EACCES" }),
				false,
			],
			[new Error("not a regular file"), false],
		] as const) {
			const ctx = context("one");
			const base = testSeam(root);
			await writeManaged(base, ctx.file, false);
			const failing: Seam = {
				...base,
				fs: {
					...base.fs,
					async remove() {
						throw thrown;
					},
				},
			};
			if (refused) {
				expect<unknown>(await removeManaged(failing, ctx.file, false)).toBe(
					REFUSED,
				);
			} else {
				await expect(removeManaged(failing, ctx.file, false)).rejects.toBe(
					thrown,
				);
			}
			expect<unknown>(fs.existsSync(fileOf(ctx))).toBe(true);
		}
	});

	test("a removed file is absent the second time", async () => {
		const ctx = context("one");
		const seam = testSeam(root);
		await writeManaged(seam, ctx.file, false);
		expect<unknown>(await removeManaged(seam, ctx.file, false)).toBe("removed");
		expect<unknown>(await removeManaged(seam, ctx.file, false)).toBe("absent");
	});
});

describe("isOwn", () => {
	for (const c of CASES) {
		test.skipIf(c.skip === true)(`${c.name}: ${c.own}`, async () => {
			const ctx = context(c.layout ?? "one");
			c.setup(ctx);
			const seam = testSeam(root);
			const before = snapshot(ctx.base);
			expect<unknown>(await isOwn(seam, ctx.file)).toBe(c.own);
			expect<unknown>(snapshot(ctx.base)).toEqual(before);
		});
	}
});
