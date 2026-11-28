import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { NoteContent } from "../core/note.ts";
import { prepareDraft } from "../core/note.ts";
import { draftId, fixedBytes, scannedFields } from "./fixed.ts";

const problem: NoteContent = {
	formatVersion: 1,
	kind: "problem",
	summary: "rtk cuts output after 64 KiB",
	version: "1.2.1",
	failureSignature: "truncated at 65536",
	whatWasDone: "ran rtk on a large file",
	whatHappened: "the output stopped at 64 KiB",
	whatWasExpected: "the whole output",
	workaround: "read the file directly",
	freeText: "seen twice",
};

/** The same entries with the keys inserted in the reverse order. */
function reversed<T extends object>(value: T): T {
	return Object.fromEntries(Object.entries(value).reverse()) as T;
}

describe("fixedBytes", () => {
	test("keys come out in the fixed order, two-space indent, one line feed at the end", () => {
		expect<unknown>(fixedBytes(problem)).toBe(
			[
				"{",
				'  "formatVersion": 1,',
				'  "kind": "problem",',
				'  "summary": "rtk cuts output after 64 KiB",',
				'  "version": "1.2.1",',
				'  "failureSignature": "truncated at 65536",',
				'  "whatWasDone": "ran rtk on a large file",',
				'  "whatHappened": "the output stopped at 64 KiB",',
				'  "whatWasExpected": "the whole output",',
				'  "workaround": "read the file directly",',
				'  "freeText": "seen twice"',
				"}",
				"",
			].join("\n"),
		);
	});

	test("the same content gives the same string whatever the order of its input keys", () => {
		expect<unknown>(fixedBytes(reversed(problem))).toBe(fixedBytes(problem));
		const reply: NoteContent = {
			formatVersion: 1,
			kind: "reply",
			summary: "same here",
			parentNoteNumber: 4,
			freeText: "seen it too",
		};
		expect<unknown>(fixedBytes(reversed(reply))).toBe(fixedBytes(reply));
	});

	test("it ends in exactly one line feed", () => {
		const bytes = fixedBytes(problem);
		expect<unknown>(bytes.endsWith("}\n")).toBe(true);
		expect<unknown>(bytes.endsWith("\n\n")).toBe(false);
	});

	test("absent keys are omitted, and so are keys whose value is undefined", () => {
		const question: NoteContent = {
			formatVersion: 1,
			kind: "question",
			summary: "does it read stdin",
			freeText: "in batch mode",
			version: undefined,
		};
		expect<unknown>(fixedBytes(question)).toBe(
			[
				"{",
				'  "formatVersion": 1,',
				'  "kind": "question",',
				'  "summary": "does it read stdin",',
				'  "freeText": "in batch mode"',
				"}",
				"",
			].join("\n"),
		);
	});

	test("parentNoteNumber is the last key", () => {
		const keys = Object.keys(
			JSON.parse(
				fixedBytes({
					formatVersion: 1,
					kind: "reply",
					summary: "same here",
					parentNoteNumber: 4,
					freeText: "seen it too",
				}),
			) as Record<string, unknown>,
		);
		expect<unknown>(keys).toEqual([
			"formatVersion",
			"kind",
			"summary",
			"freeText",
			"parentNoteNumber",
		]);
	});

	test("the bytes parse back to content that prepareDraft accepts unchanged", () => {
		const parsed: unknown = JSON.parse(fixedBytes(problem));
		expect<unknown>(parsed).toEqual(problem);
		expect<unknown>(prepareDraft(parsed)).toEqual({ ok: true, value: problem });
	});

	test("a key that is not in the note format is not written", () => {
		const extra = { ...problem, parentGone: false } as unknown as NoteContent;
		expect<unknown>(fixedBytes(extra)).toBe(fixedBytes(problem));
	});
});

describe("draftId", () => {
	const bytes = fixedBytes(problem);
	const base = draftId("npm/left-pad", bytes, "/work/a/sub", "/work/a");

	test("it is 16 lowercase hexadecimal characters", () => {
		expect<unknown>(base).toMatch(/^[0-9a-f]{16}$/);
	});

	test("it is the first 16 hexadecimal characters of the SHA-256 of the JSON array of the four values (R11)", () => {
		const expected = createHash("sha256")
			.update(JSON.stringify(["npm/left-pad", bytes, "/work/a/sub", "/work/a"]))
			.digest("hex")
			.slice(0, 16);
		expect<unknown>(base).toBe(expected);
	});

	test("a line feed in a directory cannot move the boundary between two values (R11)", () => {
		expect<unknown>(draftId("npm/left-pad", bytes, "a\nb", "c")).not.toBe(
			draftId("npm/left-pad", bytes, "a", "b\nc"),
		);
		expect<unknown>(draftId("npm/left-pad", "x\ny", "z", "w")).not.toBe(
			draftId("npm/left-pad", "x", "y\nz", "w"),
		);
	});

	test("the same four values give the same id", () => {
		expect<unknown>(
			draftId("npm/left-pad", bytes, "/work/a/sub", "/work/a"),
		).toBe(base);
	});

	test("it differs when the box differs", () => {
		expect<unknown>(
			draftId("npm/left-pae", bytes, "/work/a/sub", "/work/a"),
		).not.toBe(base);
	});

	test("it differs when one byte differs", () => {
		expect<unknown>(
			draftId("npm/left-pad", `${bytes} `, "/work/a/sub", "/work/a"),
		).not.toBe(base);
	});

	test("it differs when the call directory differs", () => {
		expect<unknown>(
			draftId("npm/left-pad", bytes, "/work/a/sup", "/work/a"),
		).not.toBe(base);
	});

	test("it differs when the workspace directory differs: one text from two directories is two drafts", () => {
		expect<unknown>(
			draftId("npm/left-pad", bytes, "/work/a/sub", "/work/b"),
		).not.toBe(base);
	});
});

describe("scannedFields", () => {
	test("the present text fields in TEXT_FIELD_ORDER, then the version", () => {
		expect<unknown>(scannedFields(problem)).toEqual([
			{ name: "summary", text: "rtk cuts output after 64 KiB" },
			{ name: "failureSignature", text: "truncated at 65536" },
			{ name: "whatWasDone", text: "ran rtk on a large file" },
			{ name: "whatHappened", text: "the output stopped at 64 KiB" },
			{ name: "whatWasExpected", text: "the whole output" },
			{ name: "workaround", text: "read the file directly" },
			{ name: "freeText", text: "seen twice" },
			{ name: "version", text: "1.2.1" },
		]);
	});

	test("absent, undefined and non-string values are left out", () => {
		expect<unknown>(
			scannedFields({
				formatVersion: 1,
				kind: "question",
				summary: "s",
				freeText: undefined,
				version: 3,
			}),
		).toEqual([{ name: "summary", text: "s" }]);
	});
});
