// `lookup` and `read`: this machine's own notes, nothing from a mailbox (this client has no
// connection). The order is the point (9.6 rule 4, Review Focus 5): a note is shown only when
// its row passes validation AND the visibility rule says it belongs here, and what is printed
// is built from the validated bytes (the kind, the version, the re-serialised note), never from
// a column of the row, with the summary cleaned at the point of printing.

import { canonicalise, ecosystemOf, isCanonical } from "../core/address.ts";
import { detectInstalled } from "../core/detect.ts";
import { foldText } from "../core/fold.ts";
import { LIMITS } from "../core/limits.ts";
import type { NoteContent } from "../core/note.ts";
import { cleanText, prepareDraft } from "../core/note.ts";
import { type Workspace, workspaceFacts } from "./context.ts";
import { fixedBytes } from "./fixed.ts";
import { COMMAND_NAME } from "./rule.ts";
import type { CommandResult, Seam } from "./seam.ts";
import { type NoteRow, type Store, statusLabel } from "./store.ts";
import { visibleFrom } from "./visibility.ts";
import { readWorkspaceFiles } from "./workspace-files.ts";

const LOOKUP_FAILED =
	"the client failed while listing notes; nothing was changed.";
const READ_FAILED =
	"the client failed while reading the note; nothing was changed.";
export const BAD_GROUP = "--group must be a whole number of 1 or more";
const BAD_INSTALLED = "--installed is not a valid version for this box";
const BAD_NAME =
	"not a box address or a name: use letters, digits and . _ @ ~ / - only";
export const BAD_NOTE_NUMBER =
	"no such note: not a note number (a note is named L<number>, for example L3)";
const NO_NOTES = "this machine has no notes for this box.";
const NOTES_HEAD =
	"this machine's notes for this box (written here; not from the mailbox):";
const NOTES_EMPTY_GROUP = "  (no notes in this group)";
const MAILBOX_LINE =
	"mailbox notes: none (this client is not connected; only this machine's notes are listed)";

/** What a bare name may hold: nothing that could be shell syntax, an escape or a line break. */
const NAME_CHARS = /^[A-Za-z0-9._@~/-]+$/;
/** The prefixes a bare name is offered under, in the order of the Surface. */
const PREFIXES = ["npm", "cargo", "pypi", "go", "tool"] as const;
/** The file each ecosystem's installed version is read from; pypi and tool have none. */
const LOCK_FILE: Readonly<Record<string, string>> = {
	npm: "package-lock.json",
	cargo: "Cargo.lock",
	go: "go.mod",
};

const fail = (text: string, exit: 1 | 2 | 3): CommandResult => ({ text, exit });

/** A stored note whose bytes pass `prepareDraft`: the parsed text and the validated content. */
type Valid = { raw: Record<string, unknown>; content: NoteContent };

function validated(bytes: string): Valid | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(bytes);
	} catch {
		return undefined;
	}
	const prepared = prepareDraft(parsed);
	if (!prepared.ok) return undefined;
	// prepareDraft accepts only a plain object
	return { raw: parsed as Record<string, unknown>, content: prepared.value };
}

/**
 * `  L<n> <kind> | <label> | <summary>[ | version <v>]`. The gate is `prepareDraft`, run once
 * in `visibleNotes`; the
 * summary is cleaned from the stored string, so the cleaning is what the output depends on
 * (for a valid row it gives the text `prepareDraft` already stripped).
 */
function noteLine({ note, valid }: Shown): string {
	const stored = valid.raw.summary;
	const summary = cleanText(
		typeof stored === "string" ? stored : valid.content.summary,
		{ codePoints: LIMITS.summaryCodePoints },
		true,
	).text;
	const parts = [
		`  L${note.localId} ${valid.content.kind}`,
		statusLabel(note.status, note.reason),
		summary,
	];
	if ("version" in valid.content && valid.content.version !== undefined) {
		parts.push(
			`version ${cleanText(valid.content.version, { codePoints: LIMITS.versionChars }, true).text}`,
		);
	}
	return parts.join(" | ");
}

/** A stored note that is shown: the row and its bytes, validated once. */
type Shown = { note: NoteRow; valid: Valid };

/** The notes of `box` that belong here (9.6 rule 4) and pass validation, newest first. */
function visibleNotes(
	store: Store,
	box: string,
	here: Pick<Workspace, "workspaceDir" | "remotes">,
): Shown[] {
	const shown: Shown[] = [];
	for (const note of store.notesForBox(box)) {
		if (!visibleFrom(note, here)) continue;
		const valid = validated(note.bytes);
		if (valid !== undefined) shown.push({ note, valid });
	}
	return shown;
}

const lastSegment = (box: string): string =>
	box.slice(box.lastIndexOf("/") + 1);

/** The first of `npm/<name>`, `cargo/<name>`, `pypi/<name>`, `go/<name>`, `tool/<name>` that `canonicalise` accepts. */
function firstAddress(name: string): string | undefined {
	for (const prefix of PREFIXES) {
		const address = canonicalise(`${prefix}/${name}`);
		if (address.ok) return address.value;
	}
	return undefined;
}

export async function runLookup(
	seam: Seam,
	store: Store,
	args: { target: string; installed?: string; group: number },
): Promise<CommandResult> {
	try {
		return await lookup(seam, store, args);
	} catch {
		// no message of the error: it could hold a path or a piece of a note
		return fail(LOOKUP_FAILED, 3);
	}
}

async function lookup(
	seam: Seam,
	store: Store,
	args: { target: string; installed?: string; group: number },
): Promise<CommandResult> {
	const group = args.group;
	if (!Number.isSafeInteger(group) || group < 1) return fail(BAD_GROUP, 2);

	const given = canonicalise(args.target);
	if (!given.ok && !NAME_CHARS.test(args.target)) return fail(BAD_NAME, 2);

	const ws = await workspaceFacts(seam);

	let box: string;
	if (given.ok) {
		box = given.value;
	} else {
		// a bare name: a stored box is a candidate only when a note of it shows from here, so the
		// name of a box known only from a hidden note is not given away
		const name = args.target;
		const boxes = store.boxes();
		const shown = (candidate: string): boolean =>
			visibleNotes(store, candidate, ws).length > 0;
		let matches = boxes
			.filter((candidate) => lastSegment(candidate) === name)
			.filter(shown);
		let byCase = false;
		if (matches.length === 0) {
			byCase = true;
			// 6.2 rule 7: a bare npm name in the wrong case is offered the npm boxes that differ
			// only by case; one is offered too, because the client never picks
			const folded = foldText(name);
			matches = boxes
				.filter(
					(candidate) =>
						candidate.startsWith("npm/") &&
						foldText(lastSegment(candidate)) === folded,
				)
				.filter(shown);
		}
		const [only, second] = matches;
		if (only === undefined) {
			const offered = firstAddress(name);
			return {
				text: [
					`no box known for "${name}"; give an address: npm/${name}, cargo/${name}, pypi/${name}, go/<module> or tool/<host>/<path>`,
					...(offered === undefined
						? []
						: [`next: ${COMMAND_NAME} lookup ${offered}`]),
				].join("\n"),
				exit: 0,
			};
		}
		if (second !== undefined || byCase) {
			return {
				text: [
					`several boxes match "${name}": ${matches.join(", ")}; run again with one of them`,
					`next: ${COMMAND_NAME} lookup ${only}`,
				].join("\n"),
				exit: 0,
			};
		}
		box = only;
	}

	// 12.4 rule 4: an explicit version decides alone; the files are read only when one can answer
	const file = LOCK_FILE[ecosystemOf(box)];
	const files =
		args.installed === undefined && file !== undefined
			? await readWorkspaceFiles(seam, ws)
			: [];
	const installed = detectInstalled(box, args.installed, files);
	if (!installed.ok) return fail(BAD_INSTALLED, 2);
	let installedLine = "installed version: unknown";
	if (installed.value !== undefined) {
		if (args.installed !== undefined) {
			installedLine = `installed version: ${installed.value} (given)`;
		} else if (file !== undefined) {
			installedLine = `installed version: ${installed.value} (from ${file})`;
		}
	}

	const notes = visibleNotes(store, box, ws);
	const start = (group - 1) * LIMITS.summariesPerGroup;
	const end = start + LIMITS.summariesPerGroup;
	const lines = notes.slice(start, end).map(noteLine);
	const block: string[] = [];
	if (notes.length === 0) {
		block.push(NO_NOTES);
	} else {
		block.push(
			NOTES_HEAD,
			...(lines.length === 0 ? [NOTES_EMPTY_GROUP] : lines),
		);
		if (notes.length > end) {
			block.push(
				`${notes.length - end} more not shown; next group: ${COMMAND_NAME} lookup ${box} --group ${group + 1}`,
			);
		}
	}

	return {
		text: [
			`lookup ${box}`,
			installedLine,
			...block,
			MAILBOX_LINE,
			`next: ${COMMAND_NAME} draft ${box} <problem|question> --file <draft.json>   (run without input to see the fields)`,
		].join("\n"),
		exit: 0,
	};
}

/** `L<digits>`: at most 15 digits, so the number is a safe integer. */
export const NOTE_ID = /^L([0-9]{1,15})$/;

export async function runRead(
	seam: Seam,
	store: Store,
	localId: string,
): Promise<CommandResult> {
	try {
		return await read(seam, store, localId);
	} catch {
		// no message of the error: it could hold a path or a piece of a note
		return fail(READ_FAILED, 3);
	}
}

async function read(
	seam: Seam,
	store: Store,
	localId: string,
): Promise<CommandResult> {
	const match = NOTE_ID.exec(localId);
	// the argument is never echoed: only the digits of a well-formed number are
	if (match === null) return fail(BAD_NOTE_NUMBER, 1);
	const id = Number(match[1]);
	const missing = fail(`no such note: L${id}`, 1);
	if (id < 1) return missing;

	const note = store.getNote(id);
	if (note === undefined) return missing;
	// the same rule as a lookup: a note it would not show is not readable from here either
	const ws = await workspaceFacts(seam);
	if (!visibleFrom(note, ws)) return missing;
	// the row is validated again, whatever the store did: nothing of a row that fails is printed
	if (!isCanonical(note.box)) return missing;
	const valid = validated(note.bytes);
	if (valid === undefined) return missing;

	return {
		text: `L${id} ${note.box} ${valid.content.kind} (${statusLabel(note.status, note.reason)})\n${fixedBytes(valid.content)}end of L${id}\n`,
		exit: 0,
	};
}
