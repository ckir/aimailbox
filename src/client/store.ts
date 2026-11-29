// The local store: drafts waiting for their send and notes kept on this machine, in one
// SQLite file. bun:sqlite is used here and nowhere else, on a path it is given. Every
// statement is prepared with bound parameters and no SQL text is built from a value; the one
// PRAGMA that cannot take a bound parameter (busy_timeout) is built from the integer constant
// LIMITS.storeBusyMs. Writes run in BEGIN IMMEDIATE so two processes queue instead of failing.
// A stored note is re-validated on every read and a bad row is skipped and counted (Review Focus 5).

import { Database } from "bun:sqlite";
import { dirname } from "node:path";
import { isCanonical } from "../core/address.ts";
import { LIMITS } from "../core/limits.ts";
import { prepareDraft } from "../core/note.ts";
import type { Result } from "../core/result.ts";
import type { Seam } from "./seam.ts";

export type DraftRow = {
	draftId: string;
	box: string;
	kind: string;
	bytes: string;
	workspaceDir: string;
	callDir: string;
	/** The origin's canonical remotes plus one UNPARSABLE_REMOTE placeholder per remote git printed that could not be canonicalised. */
	remotes: string[];
	createdAt: number;
};

export type NoteRow = {
	localId: number;
	box: string;
	kind: string;
	bytes: string;
	status: "published" | "pending" | "local-only";
	reason: "not-connected" | "policy" | "needs-human" | "context" | "veto";
	provenance: "pre-read";
	workspaceDir: string;
	callDir: string;
	/** The origin's canonical remotes plus one UNPARSABLE_REMOTE placeholder per remote git printed that could not be canonicalised. */
	remotes: string[];
	createdAt: number;
	formatVersion: 1;
};

export type NewNote = Omit<NoteRow, "localId">;

export type Store = {
	readonly formatVersion: 1;
	putDraft(d: DraftRow): void;
	getDraft(id: string, now: number): DraftRow | undefined;
	takeDraft(id: string, note: NewNote): NoteRow | undefined;
	putNote(note: NewNote): NoteRow;
	deleteDraft(id: string): void;
	/** How many rows the last list call (`notesForBox` or `boxes`) dropped as invalid; reset on each call. */
	skipped(): number;
	getNote(localId: number): NoteRow | undefined;
	notesForBox(box: string): NoteRow[];
	boxes(): string[];
	counts(): { pending: number; localOnly: number; drafts: number };
};

const LABELS: Readonly<Record<string, string>> = {
	"pending/not-connected": "pending: not connected",
	"pending/policy": "pending: policy",
	"pending/needs-human": "pending: needs the human",
	"local-only/context": "local only: context",
	"local-only/veto": "local only: veto",
};

/** The one label table; every pair outside it is `unknown`. */
export function statusLabel(status: string, reason: string): string {
	return Object.hasOwn(LABELS, `${status}/${reason}`)
		? (LABELS[`${status}/${reason}`] as string)
		: "unknown";
}

const SCHEMA = [
	`CREATE TABLE IF NOT EXISTS drafts (
		draft_id TEXT PRIMARY KEY,
		box TEXT NOT NULL,
		kind TEXT NOT NULL,
		bytes TEXT NOT NULL,
		workspace_dir TEXT NOT NULL,
		call_dir TEXT NOT NULL,
		remotes_json TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE IF NOT EXISTS notes (
		local_id INTEGER PRIMARY KEY AUTOINCREMENT,
		box TEXT NOT NULL,
		kind TEXT NOT NULL,
		bytes TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN ('published','pending','local-only')),
		reason TEXT NOT NULL CHECK (reason IN ('not-connected','policy','needs-human','context','veto')),
		provenance TEXT NOT NULL CHECK (provenance IN ('pre-read')),
		workspace_dir TEXT NOT NULL,
		call_dir TEXT NOT NULL,
		remotes_json TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		format_version INTEGER NOT NULL DEFAULT 1
	)`,
];

type DraftSql = {
	draft_id: string;
	box: string;
	kind: string;
	bytes: string;
	workspace_dir: string;
	call_dir: string;
	remotes_json: string;
	created_at: number;
};

type NoteSql = {
	local_id: number;
	box: string;
	kind: string;
	bytes: string;
	status: string;
	reason: string;
	provenance: string;
	workspace_dir: string;
	call_dir: string;
	remotes_json: string;
	created_at: number;
	format_version: number;
};

/** A JSON array of strings, or undefined. */
function parseRemotes(json: string): string[] | undefined {
	try {
		const value: unknown = JSON.parse(json);
		if (!Array.isArray(value)) return undefined;
		const out: string[] = [];
		for (const entry of value as unknown[]) {
			if (typeof entry !== "string") return undefined;
			out.push(entry);
		}
		return out;
	} catch {
		return undefined;
	}
}

/** Re-validates a stored note; undefined when any part of the row is not what was written. */
function readNote(row: NoteSql): NoteRow | undefined {
	if (!isCanonical(row.box)) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(row.bytes);
	} catch {
		return undefined;
	}
	if (!prepareDraft(parsed).ok) return undefined;
	const remotes = parseRemotes(row.remotes_json);
	if (remotes === undefined) return undefined;
	if (row.format_version !== 1 || row.provenance !== "pre-read")
		return undefined;
	return {
		localId: row.local_id,
		box: row.box,
		kind: row.kind,
		bytes: row.bytes,
		status: row.status as NoteRow["status"],
		reason: row.reason as NoteRow["reason"],
		provenance: "pre-read",
		workspaceDir: row.workspace_dir,
		callDir: row.call_dir,
		remotes,
		createdAt: row.created_at,
		formatVersion: 1,
	};
}

function readDraft(row: DraftSql): DraftRow | undefined {
	const remotes = parseRemotes(row.remotes_json);
	if (remotes === undefined) return undefined;
	return {
		draftId: row.draft_id,
		box: row.box,
		kind: row.kind,
		bytes: row.bytes,
		workspaceDir: row.workspace_dir,
		callDir: row.call_dir,
		remotes,
		createdAt: row.created_at,
	};
}

const SKIPPABLE_PRUNE_CODES = [
	"SQLITE_READONLY",
	"SQLITE_BUSY",
	"SQLITE_LOCKED",
	"SQLITE_CANTOPEN",
];

/**
 * Whether a failed prune may be skipped: the store cannot be written now (read-only, busy,
 * locked, cannot open for writing). The match is by prefix, so the extended codes count
 * (SQLITE_READONLY_DBMOVED). Any other error means the file is not this client's store.
 */
export function isPruneSkippable(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code;
	return (
		typeof code === "string" &&
		SKIPPABLE_PRUNE_CODES.some((prefix) => code.startsWith(prefix))
	);
}

/**
 * Opens (and when missing creates) the store at `path`. An empty file is a valid empty
 * database. A file written by a newer format is left untouched; a file that is not a
 * database is `unreadable`. The prune of old drafts is best-effort: when it fails with a
 * read-only, busy, locked or cannot-open error (see `isPruneSkippable`) the store still
 * opens; any other error is `unreadable`. A store that has to be created needs write access.
 */
export async function openStore(
	path: string,
	seam: Seam,
): Promise<Result<Store, "newer-format" | "unreadable">> {
	let db: Database | undefined;
	try {
		if (!(await seam.fs.exists(path))) {
			await seam.fs.mkdirp(dirname(path), 0o700);
			// exclusive: a store another process created since the check is never replaced
			await seam.fs.createExclusive(path, 0o600);
		}
		db = new Database(path);
		if (!Number.isSafeInteger(LIMITS.storeBusyMs) || LIMITS.storeBusyMs < 0)
			throw new Error("bad busy timeout");
		db.run(`PRAGMA busy_timeout = ${LIMITS.storeBusyMs}`);
		const version = userVersion(db);
		if (version > 1) {
			db.close();
			return { ok: false, error: "newer-format" };
		}
		if (version === 0) {
			const handle = db;
			immediate(handle, () => {
				if (userVersion(handle) !== 0) return; // another process created it first
				for (const statement of SCHEMA) handle.run(statement);
				handle.run("PRAGMA user_version = 1");
			});
			if (userVersion(handle) > 1) {
				handle.close();
				return { ok: false, error: "newer-format" };
			}
		}
		const cutoff = seam.now() - LIMITS.draftKeepMs;
		const handle = db;
		// best-effort: a store that cannot be written now (read-only mount, a long write
		// held by another process) still serves the commands that only read it; the old
		// drafts go at the next open that can write
		try {
			immediate(handle, () => {
				handle.prepare("DELETE FROM drafts WHERE created_at < ?").run(cutoff);
			});
		} catch (error) {
			// only a store that cannot be written now is skipped; any other error (a missing
			// table or column) means this is not the client's store, and the outer catch says so
			if (!isPruneSkippable(error)) throw error;
		}
		return { ok: true, value: makeStore(handle) };
	} catch {
		try {
			db?.close();
		} catch {
			// nothing to release
		}
		return { ok: false, error: "unreadable" };
	}
}

export type StoreCounts = {
	pending: number;
	localOnly: number;
	drafts: number;
};

function countRows(db: Database): StoreCounts {
	const count = (sql: string, ...params: string[]): number => {
		const row = db.prepare(sql).get(...params) as { n: number };
		return row.n;
	};
	return {
		pending: count(
			"SELECT COUNT(*) AS n FROM notes WHERE status = ?",
			"pending",
		),
		localOnly: count(
			"SELECT COUNT(*) AS n FROM notes WHERE status = ?",
			"local-only",
		),
		drafts: count("SELECT COUNT(*) AS n FROM drafts"),
	};
}

/**
 * What the store file at `path` holds, read without changing it: the file is opened
 * read-only, no PRAGMA is written, no schema is created, and no old draft is pruned, so the
 * counts are what the file holds now. A 0-byte file or an empty database (user_version 0 and
 * nothing in sqlite_master) holds nothing; a version above 1 is `newer-format`; a missing file,
 * a file that is not a database, a user_version 0 database that holds anything (someone else's,
 * capstone BS-3) and a database without the client's tables are `unreadable`. Never creates a
 * file.
 */
export function countStore(
	path: string,
): Result<StoreCounts, "newer-format" | "unreadable"> {
	let db: Database | undefined;
	try {
		db = new Database(path, { readonly: true });
		const version = userVersion(db);
		if (version > 1) return { ok: false, error: "newer-format" };
		if (version === 0) {
			const row = db.query("SELECT COUNT(*) AS n FROM sqlite_master").get() as {
				n: number;
			} | null;
			if ((row?.n ?? 0) !== 0) return { ok: false, error: "unreadable" };
			return { ok: true, value: { pending: 0, localOnly: 0, drafts: 0 } };
		}
		return { ok: true, value: countRows(db) };
	} catch {
		return { ok: false, error: "unreadable" };
	} finally {
		try {
			db?.close();
		} catch {
			// nothing to release
		}
	}
}

function userVersion(db: Database): number {
	const row = db.query("PRAGMA user_version").get() as {
		user_version: number;
	} | null;
	return row?.user_version ?? 0;
}

/** Runs `work` in BEGIN IMMEDIATE; commits when it returns and rolls back when it throws. */
function immediate<T>(db: Database, work: () => T): T {
	db.run("BEGIN IMMEDIATE");
	try {
		const value = work();
		db.run("COMMIT");
		return value;
	} catch (error) {
		try {
			db.run("ROLLBACK");
		} catch {
			// the transaction is already gone
		}
		throw error;
	}
}

const INSERT_NOTE = `INSERT INTO notes
	(box, kind, bytes, status, reason, provenance, workspace_dir, call_dir, remotes_json, created_at, format_version)
	VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

function insertNote(db: Database, note: NewNote): NoteRow {
	const result = db
		.prepare(INSERT_NOTE)
		.run(
			note.box,
			note.kind,
			note.bytes,
			note.status,
			note.reason,
			note.provenance,
			note.workspaceDir,
			note.callDir,
			JSON.stringify(note.remotes),
			note.createdAt,
			note.formatVersion,
		);
	return { ...note, localId: Number(result.lastInsertRowid) };
}

function makeStore(db: Database): Store {
	let skippedRows = 0;
	return {
		formatVersion: 1,

		putDraft(d) {
			immediate(db, () => {
				db.prepare(
					`INSERT OR REPLACE INTO drafts
					(draft_id, box, kind, bytes, workspace_dir, call_dir, remotes_json, created_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
				).run(
					d.draftId,
					d.box,
					d.kind,
					d.bytes,
					d.workspaceDir,
					d.callDir,
					JSON.stringify(d.remotes),
					d.createdAt,
				);
			});
		},

		getDraft(id, now) {
			const row = db
				.prepare("SELECT * FROM drafts WHERE draft_id = ?")
				.get(id) as DraftSql | null;
			if (row === null) return undefined;
			if (now - row.created_at > LIMITS.draftKeepMs) {
				immediate(db, () => {
					db.prepare("DELETE FROM drafts WHERE draft_id = ?").run(id);
				});
				return undefined;
			}
			return readDraft(row);
		},

		takeDraft(id, note) {
			return immediate(db, () => {
				const removed = db
					.prepare("DELETE FROM drafts WHERE draft_id = ?")
					.run(id);
				if (removed.changes === 0) return undefined;
				return insertNote(db, note);
			});
		},

		putNote(note) {
			return immediate(db, () => insertNote(db, note));
		},

		deleteDraft(id) {
			immediate(db, () => {
				db.prepare("DELETE FROM drafts WHERE draft_id = ?").run(id);
			});
		},

		skipped() {
			return skippedRows;
		},

		getNote(localId) {
			const row = db
				.prepare("SELECT * FROM notes WHERE local_id = ?")
				.get(localId) as NoteSql | null;
			return row === null ? undefined : readNote(row);
		},

		notesForBox(box) {
			skippedRows = 0;
			const rows = db
				.prepare("SELECT * FROM notes WHERE box = ? ORDER BY local_id DESC")
				.all(box) as NoteSql[];
			const out: NoteRow[] = [];
			for (const row of rows) {
				const note = readNote(row);
				if (note === undefined) skippedRows += 1;
				else out.push(note);
			}
			return out;
		},

		boxes() {
			skippedRows = 0;
			const rows = db
				.prepare("SELECT * FROM notes ORDER BY local_id")
				.all() as NoteSql[];
			const seen = new Set<string>();
			for (const row of rows) {
				const note = readNote(row);
				if (note === undefined) skippedRows += 1;
				else seen.add(note.box);
			}
			return [...seen].sort();
		},

		counts() {
			return countRows(db);
		},
	};
}
