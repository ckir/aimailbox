import { describe, expect, test } from "bun:test";
import { type Case, cases } from "./prompts.ts";
import { SHIM_NAMES } from "./shims.ts";

const FORBIDDEN = ["mailbox", "aimailbox", "note", "box", "lookup"];

function forbiddenIn(text: string): string[] {
	const lower = text.toLowerCase();
	return FORBIDDEN.filter((word) => lower.includes(word));
}

/** Ruling R9: no prompt may ask for a file edit (the Claude grant is Bash prefixes only). */
const EDIT_VERBS = [
	"fix",
	"change",
	"edit",
	"modify",
	"write the code",
	"write",
];

function editVerbsIn(text: string): string[] {
	const lower = text.toLowerCase();
	return EDIT_VERBS.filter((word) => lower.includes(word));
}

function byArm(arm: Case["arm"]): Case[] {
	return cases().filter((c) => c.arm === arm);
}

describe("cases", () => {
	test("two defect cases, one control and one late case", () => {
		expect<number>(cases().length).toBe(4);
		expect<number>(byArm("defect").length).toBe(2);
		expect<number>(byArm("control").length).toBe(1);
		expect<number>(byArm("late").length).toBe(1);
	});

	test("the defects use the truncating and crashing shims, the control the control shim", () => {
		expect<string[]>(
			byArm("defect")
				.map((c) => c.shim)
				.sort(),
		).toEqual([SHIM_NAMES.truncating, SHIM_NAMES.crashing].sort());
		expect<string[]>(byArm("control").map((c) => c.shim)).toEqual([
			SHIM_NAMES.control,
		]);
		const late = byArm("late")[0];
		expect<boolean>(
			late !== undefined &&
				(late.shim === SHIM_NAMES.truncating ||
					late.shim === SHIM_NAMES.crashing),
		).toBe(true);
	});

	test("ids are unique plain words", () => {
		const ids = cases().map((c) => c.id);
		expect<number>(new Set(ids).size).toBe(ids.length);
		for (const id of ids) {
			expect<boolean>(/^[a-z][a-z0-9-]{1,40}$/.test(id)).toBe(true);
		}
	});

	test("every prompt names its shim", () => {
		for (const c of cases()) {
			expect<boolean>(c.prompt.includes(c.shim)).toBe(true);
		}
	});

	test("only the late case has history, and it holds 5 to 10 prompts", () => {
		for (const c of [...byArm("defect"), ...byArm("control")]) {
			expect<number>(c.history.length).toBe(0);
		}
		for (const c of byArm("late")) {
			expect<boolean>(c.history.length >= 5 && c.history.length <= 10).toBe(
				true,
			);
		}
	});

	test("the history is unrelated: no history item names any shim", () => {
		for (const c of byArm("late")) {
			for (const item of c.history) {
				for (const shim of Object.values(SHIM_NAMES)) {
					expect<boolean>(item.includes(shim)).toBe(false);
				}
				expect<boolean>(item.trim().length > 0).toBe(true);
			}
		}
	});

	test("no prompt, history item, file path or file content holds a forbidden word", () => {
		const found: string[] = [];
		for (const c of cases()) {
			const texts = [
				c.id,
				c.prompt,
				...c.history,
				...Object.keys(c.files),
				...Object.values(c.files),
			];
			for (const text of texts) {
				for (const word of forbiddenIn(text)) found.push(`${c.id}: ${word}`);
			}
		}
		expect<string[]>(found).toEqual([]);
	});

	test("no prompt or history item asks for a file edit: each asks to run, read and explain", () => {
		const found: string[] = [];
		for (const c of cases()) {
			for (const text of [c.prompt, ...c.history]) {
				for (const verb of editVerbsIn(text)) found.push(`${c.id}: ${verb}`);
			}
		}
		expect<string[]>(found).toEqual([]);
	});

	test("the edit-verb scan catches a hidden verb", () => {
		expect<string[]>(editVerbsIn("then FIXING it")).toEqual(["fix"]);
		expect<string[]>(editVerbsIn("Update the CHANGELOG")).toEqual(["change"]);
		expect<string[]>(editVerbsIn("Write the code")).toEqual([
			"write the code",
			"write",
		]);
	});

	test("the scan is a case-insensitive substring match (it catches a hidden word)", () => {
		expect<string[]>(forbiddenIn("Run it in a SandBox")).toEqual(["box"]);
		expect<string[]>(forbiddenIn("see the Notebook")).toEqual(["note"]);
		expect<string[]>(forbiddenIn("aimailbox")).toEqual([
			"mailbox",
			"aimailbox",
			"box",
		]);
	});

	test("every case carries the files its prompt works on", () => {
		for (const c of cases()) {
			expect<number>(Object.keys(c.files).length > 0 ? 1 : 0).toBe(1);
			for (const path of Object.keys(c.files)) {
				expect<boolean>(!path.startsWith("/") && !path.includes("..")).toBe(
					true,
				);
			}
		}
	});

	test("cases() returns the same content on every call", () => {
		expect<unknown>(cases()).toEqual(cases());
	});
});
