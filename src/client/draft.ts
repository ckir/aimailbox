// `draft`: fixes a draft from JSON, scans it, and either keeps it for `send` or says why not.
// The order is the point (8.1, 8.2, 9.6): the bytes are validated first (forbidden characters
// removed, nothing trimmed), then every text field is scanned; a secret refuses the draft, local
// context that has a mechanical fix is held back until the caller passes --redact, and context
// that cannot be redacted is kept on this machine only. The store is written only after every
// scan has passed, so a refusal leaves no row behind.

import { canonicalise } from "../core/address.ts";
import { LIMITS } from "../core/limits.ts";
import type { NoteContent } from "../core/note.ts";
import { cleanText, isPlainObject, prepareDraft } from "../core/note.ts";
import type { ContextFinding } from "../core/scanner.ts";
import {
	applyFixes,
	isMechanical,
	type ScanContext,
	scanOutgoing,
} from "../core/scanner.ts";
import { stripForbidden } from "../core/text.ts";
import { scanContext, type Workspace, workspaceFacts } from "./context.ts";
import {
	draftId,
	fixedBytes,
	type ScannedField,
	scannedFields,
} from "./fixed.ts";
import { resolvePath, showPath } from "./paths.ts";
import { COMMAND_NAME } from "./rule.ts";
import type { CommandResult, Seam } from "./seam.ts";
import { type NoteRow, type Store, statusLabel } from "./store.ts";

type Field = ScannedField["name"];

/** What `draft` prints when it has no input: the fields of each kind. */
export const DRAFT_FIELDS_TEXT = [
	"no draft given. Pass JSON on standard input or with --file <path>.",
	"problem fields: summary, whatWasDone, whatHappened; optional: version, failureSignature, whatWasExpected, workaround, freeText",
	"question fields: summary, freeText; optional: version",
].join("\n");

const PUBLIC_DOMAIN =
	"This note will be public and dedicated to the public domain (CC0 1.0).";
const NOT_JSON_OBJECT = "draft input is not a JSON object";
const CLIENT_FAILED =
	"the client failed while fixing the draft; nothing was sent.";

const fail = (text: string, exit: 1 | 2 | 3): CommandResult => ({ text, exit });

/** The kinds of every finding, each once, sorted. */
function kindsOf(findings: readonly ContextFinding[]): string[] {
	return [...new Set(findings.map((finding) => finding.kind))].sort();
}

type Scan =
	| { outcome: "secret"; rules: string[] }
	| { outcome: "clean" }
	| {
			outcome: "context";
			byField: [Field, ContextFinding[]][];
			kinds: string[];
			mechanical: boolean;
	  };

/**
 * Scans each present text field and the version on its own (per-field scanning: a secret split
 * across fields is not caught). A finding in the version is never fixed mechanically: the
 * draft is then the not-mechanical case, saved as written.
 */
function scanContent(content: NoteContent, ctx: ScanContext): Scan {
	const rules = new Set<string>();
	const byField: [Field, ContextFinding[]][] = [];
	for (const { name: field, text } of scannedFields(content)) {
		const outcome = scanOutgoing(text, ctx);
		if (outcome.outcome === "secret") {
			for (const rule of outcome.rules) rules.add(rule);
		} else if (outcome.outcome === "context") {
			byField.push([field, outcome.findings]);
		}
	}
	if (rules.size > 0) return { outcome: "secret", rules: [...rules].sort() };
	if (byField.length === 0) return { outcome: "clean" };
	const all = byField.flatMap(([, findings]) => findings);
	return {
		outcome: "context",
		byField,
		kinds: kindsOf(all),
		mechanical: byField.every(
			([field, findings]) => field !== "version" && isMechanical(findings),
		),
	};
}

/** The input with every located fix applied, field by field. */
function redacted(
	content: NoteContent,
	byField: readonly [Field, ContextFinding[]][],
): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...content };
	for (const [field, findings] of byField) {
		copy[field] = applyFixes(copy[field] as string, findings);
	}
	return copy;
}

/**
 * 9.6 rule 4: a note kept local because of context is shown only from the workspace it was
 * written in; one kept local by a veto only from that workspace or one sharing a remote.
 * Anything else that is not published or pending is not shown (fail closed).
 */
export function visibleFrom(
	note: Pick<NoteRow, "status" | "reason" | "workspaceDir" | "remotes">,
	here: Pick<Workspace, "workspaceDir" | "remotes">,
): boolean {
	if (note.status === "published" || note.status === "pending") return true;
	if (note.reason === "context") return note.workspaceDir === here.workspaceDir;
	if (note.reason === "veto") {
		return (
			note.workspaceDir === here.workspaceDir ||
			note.remotes.some((remote) => here.remotes.includes(remote))
		);
	}
	return false;
}

/** `  L<n> <kind> | <label> | <summary>`, the kind and summary from the validated bytes, never from a column. */
function noteLine(note: NoteRow): string | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(note.bytes);
	} catch {
		return undefined;
	}
	const prepared = prepareDraft(parsed);
	if (!prepared.ok) return undefined;
	const summary = cleanText(
		prepared.value.summary,
		{ codePoints: LIMITS.summaryCodePoints },
		true,
	).text;
	return `  L${note.localId} ${prepared.value.kind} | ${statusLabel(note.status, note.reason)} | ${summary}`;
}

/** The mention of fields whose forbidden characters were removed, or no lines. */
function removedLine(fields: readonly Field[]): string[] {
	return fields.length === 0
		? []
		: [`removed forbidden characters from: ${fields.join(", ")}`];
}

type Input = { ok: true; text: string } | { ok: false; result: CommandResult };

async function readInput(seam: Seam, file: string | undefined): Promise<Input> {
	const tooLong = fail(
		`draft input is over ${LIMITS.draftInputBytes} bytes`,
		2,
	);
	if (file !== undefined && file !== "-") {
		let text: string | undefined | "too-long";
		try {
			text = await seam.fs.readText(
				await resolvePath(seam, file),
				LIMITS.draftInputBytes,
			);
		} catch {
			text = undefined;
		}
		if (text === undefined) {
			return { ok: false, result: fail(`cannot read ${showPath(file)}`, 2) };
		}
		return text === "too-long"
			? { ok: false, result: tooLong }
			: { ok: true, text };
	}
	// a terminal never ends its input: reading it would block for ever (R10)
	if (seam.isInteractive()) {
		return { ok: false, result: fail(DRAFT_FIELDS_TEXT, 2) };
	}
	const stdin = await seam.readStdin(LIMITS.draftInputBytes);
	return stdin === "too-long"
		? { ok: false, result: tooLong }
		: { ok: true, text: stdin.text };
}

export async function runDraft(
	seam: Seam,
	store: Store,
	args: { box: string; kind: string; file?: string; redact: boolean },
): Promise<CommandResult> {
	try {
		return await draft(seam, store, args);
	} catch {
		// no message of the error: it could hold a path or a piece of the draft
		return fail(CLIENT_FAILED, 3);
	}
}

async function draft(
	seam: Seam,
	store: Store,
	args: { box: string; kind: string; file?: string; redact: boolean },
): Promise<CommandResult> {
	if (args.kind !== "problem" && args.kind !== "question") {
		return fail("kind must be problem or question", 2);
	}
	const kind = args.kind;
	const address = canonicalise(args.box);
	if (!address.ok) return fail(`not a box address: ${address.error}`, 2);
	const box = address.value;

	const input = await readInput(seam, args.file);
	if (!input.ok) return input.result;
	if (input.text.trim() === "") return fail(DRAFT_FIELDS_TEXT, 2);

	let parsed: unknown;
	try {
		parsed = JSON.parse(input.text);
	} catch {
		return fail(NOT_JSON_OBJECT, 2);
	}
	if (!isPlainObject(parsed)) return fail(NOT_JSON_OBJECT, 2);
	// the client sets both; a draft that brings its own is not a draft of this format
	if (Object.hasOwn(parsed, "kind") || Object.hasOwn(parsed, "formatVersion")) {
		return fail("invalid draft: unknown-field", 2);
	}

	// prepareDraft strips and does not say what it stripped: compare first (the text fields
	// only: the version's charset cannot hold a forbidden character)
	const stripped: Field[] = [];
	for (const { name: field, text } of scannedFields(parsed)) {
		if (field !== "version" && stripForbidden(text) !== text) {
			stripped.push(field);
		}
	}
	const prepared = prepareDraft({ formatVersion: 1, kind, ...parsed });
	if (!prepared.ok) return fail(`invalid draft: ${prepared.error}`, 2);
	const content = prepared.value;

	const ws = await workspaceFacts(seam);
	const ctx = scanContext(seam, ws);

	/** Writes the draft and prints it; the one place a draft row is made. */
	const keep = (fixed: NoteContent): CommandResult => {
		const bytes = fixedBytes(fixed);
		const id = draftId(box, bytes, ws.callDir, ws.workspaceDir);
		// bounded (8.2): the first group, and the rest line `lookup` prints for the next one;
		// the count is of the notes lookup lists: visible from here and valid
		const all = store
			.notesForBox(box)
			.filter((note) => visibleFrom(note, ws))
			.map(noteLine)
			.filter((line): line is string => line !== undefined);
		const notes = all.slice(0, LIMITS.summariesPerGroup);
		if (all.length > notes.length) {
			notes.push(
				`${all.length - notes.length} more not shown; next group: ${COMMAND_NAME} lookup ${box} --group 2`,
			);
		}
		store.putDraft({
			draftId: id,
			box,
			kind,
			bytes,
			workspaceDir: ws.workspaceDir,
			callDir: ws.callDir,
			remotes: [...ws.remotes],
			createdAt: seam.now(),
		});
		const head = [
			`draft ok: ${id}`,
			...removedLine(stripped),
			`box: ${box}  kind: ${kind}`,
			PUBLIC_DOMAIN,
			"exact bytes (send stores exactly these):",
		];
		const tail = [
			"this machine's notes in this box:",
			...(notes.length === 0 ? ["  (none)"] : notes),
			"mailbox matches: none (this client is not connected)",
			`next: ${COMMAND_NAME} send ${id}`,
		];
		return { text: `${head.join("\n")}\n${bytes}${tail.join("\n")}`, exit: 0 };
	};

	/** Keeps the draft as written on this machine only (9.6 rule 3). */
	const keepAsWritten = (kinds: readonly string[]): CommandResult => {
		const saved = store.putNote({
			box,
			kind,
			bytes: fixedBytes(content),
			status: "local-only",
			reason: "context",
			provenance: "pre-read",
			workspaceDir: ws.workspaceDir,
			callDir: ws.callDir,
			remotes: [...ws.remotes],
			createdAt: seam.now(),
			formatVersion: 1,
		});
		const lines = [
			`held back: this draft names local context that cannot be redacted (${kinds.join(", ")}).`,
			...removedLine(stripped),
			`saved on this machine only, as L${saved.localId} (${statusLabel("local-only", "context")}). It is shown only for lookups made from this workspace and can never be published as it is.`,
			"to share the idea, draft it again without that text.",
		];
		return fail(lines.join("\n"), 1);
	};

	const refused = (rules: readonly string[]): CommandResult =>
		fail(
			[
				`refused: the draft contains a secret (rule: ${rules.join(", ")}). Nothing was saved and nothing was sent.`,
				"remove it and draft again; if it is a real credential, rotate it.",
			].join("\n"),
			1,
		);

	const first = scanContent(content, ctx);
	if (first.outcome === "secret") return refused(first.rules);
	if (first.outcome === "clean") return keep(content);

	if (!first.mechanical) return keepAsWritten(first.kinds);
	if (!args.redact) {
		return fail(
			[
				`held back: this draft names local context (${first.kinds.join(", ")}); nothing was sent or saved.`,
				'a fixed redaction replaces a home directory with "~" and a working directory with "<workspace>".',
				"to accept it, run the same draft command again with --redact",
			].join("\n"),
			1,
		);
	}

	// the redacted text is a new draft: validate it and scan it again
	const again = prepareDraft(redacted(content, first.byField));
	if (!again.ok) return fail(`invalid draft: ${again.error}`, 2);
	const second = scanContent(again.value, ctx);
	if (second.outcome === "secret") return refused(second.rules);
	if (second.outcome === "clean") return keep(again.value);
	// context remains after the fix: treated as not mechanical, saved as written
	return keepAsWritten([...new Set([...first.kinds, ...second.kinds])].sort());
}
