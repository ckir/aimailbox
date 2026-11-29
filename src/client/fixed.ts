// The fixed bytes of a note and the id of a draft. The fixed bytes are what `draft` shows
// and `send` stores (8.2: the bytes the human or the policy approves are the bytes kept), so
// the serialisation is one function with one key order: the same content gives the same bytes
// whatever order its keys arrived in.

import type { NoteContent } from "../core/note.ts";
import { TEXT_FIELD_ORDER } from "../core/note.ts";

/** A field both scans read: a text field of `TEXT_FIELD_ORDER`, or the optional `version`. */
export type ScannedField = {
	name: (typeof TEXT_FIELD_ORDER)[number] | "version";
	text: string;
};

/**
 * The fields both scans read (12.1: the optional version is "passed through both scans"): the
 * present text fields in `TEXT_FIELD_ORDER`, then `version` when present. Only string values
 * count; `draft` and `send` both use this one list, so neither scan can miss a field.
 */
export function scannedFields(content: object): ScannedField[] {
	const source = content as Record<string, unknown>;
	const out: ScannedField[] = [];
	for (const name of [...TEXT_FIELD_ORDER, "version"] as const) {
		const value = Object.hasOwn(source, name) ? source[name] : undefined;
		if (typeof value === "string") out.push({ name, text: value });
	}
	return out;
}

/** The key order of the fixed bytes; `parentNoteNumber` comes last. */
const KEY_ORDER = [
	"formatVersion",
	"kind",
	"summary",
	"version",
	"failureSignature",
	"whatWasDone",
	"whatHappened",
	"whatWasExpected",
	"workaround",
	"freeText",
	"parentNoteNumber",
] as const;

/** JSON with a two-space indent, the keys in `KEY_ORDER`, absent keys left out, one line feed at the end. */
export function fixedBytes(content: NoteContent): string {
	const source = content as Record<string, unknown>;
	const ordered: Record<string, unknown> = {};
	for (const key of KEY_ORDER) {
		if (Object.hasOwn(source, key) && source[key] !== undefined) {
			ordered[key] = source[key];
		}
	}
	return `${JSON.stringify(ordered, null, 2)}\n`;
}

/**
 * The first 16 hexadecimal characters of the SHA-256 of the JSON array of the four values
 * (Ruling R11: a join by line feeds let a line feed in a directory move the boundary between
 * two values, so two origins could share one id). The two directories are part of the id, so
 * one text drafted from two directories is two drafts and neither overwrites the other's
 * recorded origin.
 */
export function draftId(
	box: string,
	bytes: string,
	callDir: string,
	workspaceDir: string,
): string {
	const hasher = new Bun.CryptoHasher("sha256");
	hasher.update(JSON.stringify([box, bytes, callDir, workspaceDir]));
	return hasher.digest("hex").slice(0, 16);
}
