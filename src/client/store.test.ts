import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { LIMITS } from "../core/limits.ts";
import { prepareDraft } from "../core/note.ts";
import type { Seam } from "./seam.ts";
import {
	countStore,
	type DraftRow,
	isPruneSkippable,
	type NewNote,
	type NoteRow,
	openStore,
	type Store,
	statusLabel,
} from "./store.ts";
import { TEST_NOW, testSeam } from "./testing.ts";

let dir = "";
let dbPath = "";
beforeEach(() => {
	dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aimb-store-")));
	dbPath = path.join(dir, "data", "store.db");
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

const validBytes = (summary = "rtk cuts output"): string =>
	`${JSON.stringify({ formatVersion: 1, kind: "question", summary, freeText: "does it read stdin" })}\n`;

function draft(overrides: Partial<DraftRow> = {}): DraftRow {
	return {
		draftId: "3f9a1c0b7d2e4a68",
		box: "npm/left-pad",
		kind: "question",
		bytes: validBytes(),
		workspaceDir: "/work/space",
		callDir: "/work/space/sub",
		remotes: ["github.com/acme/rtk"],
		createdAt: TEST_NOW,
		...overrides,
	};
}

function note(overrides: Partial<NewNote> = {}): NewNote {
	return {
		box: "npm/left-pad",
		kind: "question",
		bytes: validBytes(),
		status: "pending",
		reason: "not-connected",
		provenance: "pre-read",
		workspaceDir: "/work/space",
		callDir: "/work/space/sub",
		remotes: [],
		createdAt: TEST_NOW,
		formatVersion: 1,
		...overrides,
	};
}

async function open(file = dbPath, seam: Seam = testSeam(dir)): Promise<Store> {
	const result = await openStore(file, seam);
	if (!result.ok) throw new Error(`openStore: ${result.error}`);
	return result.value;
}

/** Raw access for the assertions that must not go through the Store under test. */
function raw<T>(work: (db: Database) => T): T {
	const db = new Database(dbPath);
	try {
		return work(db);
	} finally {
		db.close();
	}
}

const INSERT_RAW = `INSERT INTO notes (box, kind, bytes, status, reason, provenance, workspace_dir, call_dir, remotes_json, created_at, format_version)
	VALUES (?, 'question', ?, 'pending', 'not-connected', 'pre-read', '/w', '/w', ?, 1, 1)`;

describe("openStore", () => {
	test("a new path gets a 0600 file in a 0700 directory with user_version 1; reopening keeps rows", async () => {
		const store = await open();
		expect<unknown>(store.formatVersion).toBe(1);
		expect<unknown>(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
		expect<unknown>(fs.statSync(path.dirname(dbPath)).mode & 0o777).toBe(0o700);
		expect<unknown>(raw((db) => db.query("PRAGMA user_version").get())).toEqual(
			{ user_version: 1 },
		);
		store.putNote(note());
		const again = await open();
		expect<unknown>(again.notesForBox("npm/left-pad").length).toBe(1);
	});

	test("an existing empty file is a valid empty database", async () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		fs.writeFileSync(dbPath, "");
		const store = await open();
		expect<unknown>(store.counts()).toEqual({
			pending: 0,
			localOnly: 0,
			drafts: 0,
		});
	});

	test("journal_mode is left at its default (delete)", async () => {
		await open();
		expect<unknown>(raw((db) => db.query("PRAGMA journal_mode").get())).toEqual(
			{ journal_mode: "delete" },
		);
	});

	test("a file with user_version 2 gives newer-format and is not modified", async () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("CREATE TABLE later (x TEXT)");
		db.run("PRAGMA user_version = 2");
		db.close();
		const before = fs.readFileSync(dbPath);
		const result = await openStore(dbPath, testSeam(dir));
		expect<unknown>(result).toEqual({ ok: false, error: "newer-format" });
		expect<unknown>(fs.readFileSync(dbPath).equals(before)).toBe(true);
	});

	test("a file that is not a database gives unreadable", async () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		fs.writeFileSync(dbPath, "this is not a database file. ".repeat(200));
		expect<unknown>(await openStore(dbPath, testSeam(dir))).toEqual({
			ok: false,
			error: "unreadable",
		});
		fs.writeFileSync(dbPath, "short junk");
		expect<unknown>(await openStore(dbPath, testSeam(dir))).toEqual({
			ok: false,
			error: "unreadable",
		});
	});

	test("a path that is a directory gives unreadable", async () => {
		fs.mkdirSync(dbPath, { recursive: true });
		expect<unknown>(await openStore(dbPath, testSeam(dir))).toEqual({
			ok: false,
			error: "unreadable",
		});
	});
});

describe("openStore: the prune of old drafts is best-effort (capstone CA-1)", () => {
	// chmod does not stop root, so these tests have nothing to prove as root
	const asRoot = process.getuid?.() === 0;
	const readOnly = asRoot ? test.skip : test;
	if (asRoot)
		console.log("skipped: running as root, chmod does not block writes");

	readOnly(
		"a store file that cannot be written still opens, and the reads work",
		async () => {
			const store = await open();
			const written = store.putNote(note());
			store.putDraft(draft());
			fs.chmodSync(dbPath, 0o444);
			try {
				const result = await openStore(dbPath, testSeam(dir));
				if (!result.ok) throw new Error(`openStore: ${result.error}`);
				expect<unknown>(result.value.counts()).toEqual({
					pending: 1,
					localOnly: 0,
					drafts: 1,
				});
				expect<unknown>(result.value.notesForBox("npm/left-pad")).toEqual([
					written,
				]);
			} finally {
				fs.chmodSync(dbPath, 0o600);
			}
		},
	);

	readOnly(
		"a store file that cannot be written leaves an old draft in place",
		async () => {
			await open();
			raw((db) => {
				db.prepare(
					"INSERT INTO drafts (draft_id, box, kind, bytes, workspace_dir, call_dir, remotes_json, created_at) VALUES ('old', 'npm/a', 'question', 'b', '/w', '/w', '[]', ?)",
				).run(TEST_NOW - LIMITS.draftKeepMs - 1);
			});
			fs.chmodSync(dbPath, 0o444);
			try {
				const result = await openStore(dbPath, testSeam(dir));
				expect<unknown>(result.ok).toBe(true);
			} finally {
				fs.chmodSync(dbPath, 0o600);
			}
			expect<unknown>(
				raw((db) => db.query("SELECT draft_id FROM drafts").all()),
			).toEqual([{ draft_id: "old" }]);
		},
	);

	readOnly(
		"a new store at a location that cannot be written is still unreadable",
		async () => {
			fs.mkdirSync(path.join(dir, "locked"), { mode: 0o500 });
			try {
				expect<unknown>(
					await openStore(path.join(dir, "locked", "store.db"), testSeam(dir)),
				).toEqual({ ok: false, error: "unreadable" });
			} finally {
				fs.chmodSync(path.join(dir, "locked"), 0o700);
			}
		},
	);

	test("a foreign SQLite file with user_version 1 and no drafts table is unreadable", async () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("CREATE TABLE other (x TEXT)");
		db.run("PRAGMA user_version = 1");
		db.close();
		expect<unknown>(await openStore(dbPath, testSeam(dir))).toEqual({
			ok: false,
			error: "unreadable",
		});
	});

	test("a store whose drafts table lacks created_at is unreadable", async () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("CREATE TABLE drafts (draft_id TEXT)");
		db.run("PRAGMA user_version = 1");
		db.close();
		expect<unknown>(await openStore(dbPath, testSeam(dir))).toEqual({
			ok: false,
			error: "unreadable",
		});
	});

	test("isPruneSkippable: read-only, busy, locked and cannot-open codes by prefix; nothing else", () => {
		for (const code of [
			"SQLITE_READONLY",
			"SQLITE_READONLY_DBMOVED",
			"SQLITE_BUSY",
			"SQLITE_BUSY_SNAPSHOT",
			"SQLITE_LOCKED",
			"SQLITE_LOCKED_SHAREDCACHE",
			"SQLITE_CANTOPEN",
			"SQLITE_CANTOPEN_ISDIR",
		]) {
			expect<unknown>(isPruneSkippable({ code })).toBe(true);
		}
		for (const bad of [
			{ code: "SQLITE_ERROR" },
			{ code: "SQLITE_CORRUPT" },
			{ code: "SQLITE_NOTADB" },
			{ code: 8 },
			{},
			"SQLITE_BUSY",
			null,
			undefined,
			42,
		]) {
			expect<unknown>(isPruneSkippable(bad)).toBe(false);
		}
	});

	test("a writable store still prunes an old draft on open", async () => {
		await open();
		raw((db) => {
			db.prepare(
				"INSERT INTO drafts (draft_id, box, kind, bytes, workspace_dir, call_dir, remotes_json, created_at) VALUES ('old', 'npm/a', 'question', 'b', '/w', '/w', '[]', ?)",
			).run(TEST_NOW - LIMITS.draftKeepMs - 1);
		});
		const store = await open();
		expect<unknown>(store.counts().drafts).toBe(0);
	});
});

describe("drafts", () => {
	test("putDraft twice with one id leaves one row with the later time and remotes", async () => {
		const store = await open();
		store.putDraft(draft());
		store.putDraft(
			draft({ createdAt: TEST_NOW + 1000, remotes: ["github.com/other/x"] }),
		);
		expect<unknown>(
			raw((db) => db.query("SELECT COUNT(*) AS n FROM drafts").get()),
		).toEqual({ n: 1 });
		expect<unknown>(
			store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW + 1000),
		).toEqual(
			draft({ createdAt: TEST_NOW + 1000, remotes: ["github.com/other/x"] }),
		);
	});

	test("openStore deletes the drafts older than draftKeepMs and keeps the younger", async () => {
		await open();
		const keep = LIMITS.draftKeepMs;
		raw((db) => {
			const insert = db.prepare(
				"INSERT INTO drafts (draft_id, box, kind, bytes, workspace_dir, call_dir, remotes_json, created_at) VALUES (?, 'npm/a', 'question', 'b', '/w', '/w', '[]', ?)",
			);
			insert.run("old", TEST_NOW - keep - 1);
			insert.run("young", TEST_NOW - keep + 1);
		});
		const store = await open();
		expect<unknown>(
			raw((db) => db.query("SELECT draft_id FROM drafts").all()),
		).toEqual([{ draft_id: "young" }]);
		expect<unknown>(store.counts().drafts).toBe(1);
	});

	test("getDraft returns the row; a draft at draftKeepMs plus 1 is gone and deleted", async () => {
		const store = await open();
		store.putDraft(draft());
		expect<unknown>(store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW)).toEqual(
			draft(),
		);
		expect<unknown>(
			store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW + LIMITS.draftKeepMs),
		).toEqual(draft());
		expect<unknown>(
			store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW + LIMITS.draftKeepMs + 1),
		).toBeUndefined();
		expect<unknown>(store.counts().drafts).toBe(0);
		expect<unknown>(store.getDraft("nothing", TEST_NOW)).toBeUndefined();
	});

	test("deleteDraft removes the draft", async () => {
		const store = await open();
		store.putDraft(draft());
		store.deleteDraft("3f9a1c0b7d2e4a68");
		expect<unknown>(
			store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW),
		).toBeUndefined();
	});

	test("takeDraft with a note the schema refuses throws and leaves the draft and the notes as they were", async () => {
		const store = await open();
		store.putDraft(draft());
		const bad = note({
			status: "bogus" as unknown as NoteRow["status"],
		});
		expect(() => store.takeDraft("3f9a1c0b7d2e4a68", bad)).toThrow();
		expect<unknown>(store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW)).toEqual(
			draft(),
		);
		expect<unknown>(
			raw((db) => db.query("SELECT COUNT(*) AS n FROM notes").get()),
		).toEqual({ n: 0 });
	});

	test("takeDraft removes the draft and returns the note with localId 1; a second take returns undefined and adds no note", async () => {
		const store = await open();
		store.putDraft(draft());
		const taken = store.takeDraft("3f9a1c0b7d2e4a68", note());
		expect<unknown>(taken).toEqual({ ...note(), localId: 1 });
		expect<unknown>(
			store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW),
		).toBeUndefined();
		expect<unknown>(
			store.takeDraft("3f9a1c0b7d2e4a68", note()),
		).toBeUndefined();
		expect<unknown>(
			raw((db) => db.query("SELECT COUNT(*) AS n FROM notes").get()),
		).toEqual({ n: 1 });
	});
});

describe("notes", () => {
	test("putNote returns the stored row and getNote reads it back", async () => {
		const store = await open();
		const first = store.putNote(note({ remotes: ["github.com/a/b"] }));
		const second = store.putNote(
			note({ status: "local-only", reason: "veto" }),
		);
		expect<unknown>(first.localId).toBe(1);
		expect<unknown>(second.localId).toBe(2);
		expect<unknown>(store.getNote(1)).toEqual(first);
		expect<unknown>(store.getNote(2)).toEqual(second);
		expect<unknown>(store.getNote(3)).toBeUndefined();
	});

	test("notesForBox of npm/MEAN and npm/mean are two separate lists, newest first", async () => {
		const store = await open();
		const a1 = store.putNote(note({ box: "npm/MEAN" }));
		const b1 = store.putNote(note({ box: "npm/mean" }));
		const a2 = store.putNote(note({ box: "npm/MEAN" }));
		expect<unknown>(store.notesForBox("npm/MEAN")).toEqual([a2, a1]);
		expect<unknown>(store.notesForBox("npm/mean")).toEqual([b1]);
		expect<unknown>(store.boxes()).toEqual(["npm/MEAN", "npm/mean"]);
	});

	test("counts counts pending, local-only and drafts", async () => {
		const store = await open();
		store.putNote(note());
		store.putNote(note());
		store.putNote(note({ status: "local-only", reason: "context" }));
		store.putNote(note({ status: "published" }));
		store.putDraft(draft());
		store.putDraft(draft({ draftId: "second" }));
		expect<unknown>(store.counts()).toEqual({
			pending: 2,
			localOnly: 1,
			drafts: 2,
		});
	});

	test("a hostile row is skipped by notesForBox and boxes and counted by skipped(); nothing throws", async () => {
		const store = await open();
		const good = store.putNote(note());
		const unknownField = JSON.stringify({
			formatVersion: 1,
			kind: "question",
			summary: "x",
			freeText: "y",
			extra: 1,
		});
		raw((db) => {
			const insert = db.prepare(INSERT_RAW);
			insert.run("npm/left-pad", validBytes(), "not json");
			insert.run("npm/left-pad", validBytes(), '{"a":"b"}');
			insert.run("npm/left-pad", validBytes(), "[1]");
			insert.run("npm/left-pad", "not json", "[]");
			insert.run("npm/left-pad", "{}", "[]");
			insert.run("npm/left-pad", unknownField, "[]");
			insert.run("npm/Bad Name!", validBytes(), "[]");
		});
		expect<unknown>(store.notesForBox("npm/left-pad")).toEqual([good]);
		expect<unknown>(store.skipped()).toBe(6);
		expect<unknown>(store.notesForBox("npm/Bad Name!")).toEqual([]);
		expect<unknown>(store.skipped()).toBe(1);
		expect<unknown>(store.boxes()).toEqual(["npm/left-pad"]);
		expect<unknown>(store.skipped()).toBe(7);
		expect<unknown>(store.getNote(2)).toBeUndefined();
		expect<unknown>(store.notesForBox("npm/nothing")).toEqual([]);
		expect<unknown>(store.skipped()).toBe(0);
	});

	test("a note row with a format_version other than 1 is skipped and counted", async () => {
		const store = await open();
		const good = store.putNote(note());
		raw((db) => {
			db.prepare(
				`INSERT INTO notes (box, kind, bytes, status, reason, provenance, workspace_dir, call_dir, remotes_json, created_at, format_version)
				VALUES ('npm/left-pad', 'question', ?, 'pending', 'not-connected', 'pre-read', '/w', '/w', '[]', 1, 2)`,
			).run(validBytes());
		});
		expect<unknown>(store.notesForBox("npm/left-pad")).toEqual([good]);
		expect<unknown>(store.skipped()).toBe(1);
		expect<unknown>(store.getNote(2)).toBeUndefined();
		expect<unknown>(store.boxes()).toEqual(["npm/left-pad"]);
		expect<unknown>(store.skipped()).toBe(1);
	});

	test("the helper bytes are a valid draft", () => {
		expect<unknown>(prepareDraft(JSON.parse(validBytes())).ok).toBe(true);
	});

	test("a value that looks like SQL is stored and read back as itself and the tables survive", async () => {
		const evil = "'); DROP TABLE notes; --";
		const store = await open();
		const bytes = validBytes(evil);
		store.putDraft(
			draft({ box: evil, bytes, workspaceDir: evil, callDir: evil }),
		);
		expect<unknown>(store.getDraft("3f9a1c0b7d2e4a68", TEST_NOW)).toEqual(
			draft({ box: evil, bytes, workspaceDir: evil, callDir: evil }),
		);
		const stored = store.putNote(
			note({ bytes, workspaceDir: evil, callDir: evil, remotes: [evil] }),
		);
		expect<unknown>(store.getNote(stored.localId)).toEqual(stored);
		expect<unknown>(stored.bytes).toBe(bytes);
		// as a box it is stored as itself, and is then refused on read because it is not canonical
		store.putNote(note({ box: evil }));
		expect<unknown>(
			raw((db) => db.query("SELECT box FROM notes WHERE box = ?").all(evil)),
		).toEqual([{ box: evil }]);
		expect<unknown>(store.notesForBox(evil)).toEqual([]);
		expect<unknown>(store.skipped()).toBe(1);
		expect<unknown>(store.counts().pending).toBe(2);
	});
});

describe("first creation of the store", () => {
	test("two first opens of one missing path at once: both succeed on one valid database", async () => {
		const [a, b] = await Promise.all([
			openStore(dbPath, testSeam(dir)),
			openStore(dbPath, testSeam(dir)),
		]);
		if (!a.ok || !b.ok) throw new Error("an open failed");
		const written = a.value.putNote(note());
		expect<unknown>(b.value.notesForBox("npm/left-pad")).toEqual([written]);
		const again = await open();
		expect<unknown>(again.notesForBox("npm/left-pad")).toEqual([written]);
		expect<unknown>(fs.statSync(dbPath).mode & 0o777).toBe(0o600);
	});

	test("a store with rows is never replaced by a later openStore", async () => {
		const first = await open();
		const written = first.putNote(note());
		const second = await open(dbPath, testSeam(dir));
		expect<unknown>(second.notesForBox("npm/left-pad")).toEqual([written]);
	});

	test("a later openStore that saw the file missing (the race window) does not replace it", async () => {
		const first = await open();
		const written = first.putNote(note());
		// another process checked before the file existed: its check says missing, the file is there
		const inner = testSeam(dir);
		const late: Seam = {
			...inner,
			fs: { ...inner.fs, exists: async () => false },
		};
		const second = await open(dbPath, late);
		expect<unknown>(second.notesForBox("npm/left-pad")).toEqual([written]);
		expect<unknown>(first.notesForBox("npm/left-pad")).toEqual([written]);
		const third = await open();
		expect<unknown>(third.notesForBox("npm/left-pad")).toEqual([written]);
	});
});

describe("two stores on one file", () => {
	test("an insert from one is seen by the other", async () => {
		const a = await open();
		const b = await open();
		const written = a.putNote(note());
		expect<unknown>(b.notesForBox("npm/left-pad")).toEqual([written]);
	});

	test("a write while another process holds BEGIN IMMEDIATE waits and then succeeds", async () => {
		const store = await open();
		const holdMs = 600;
		const script = `
				const { Database } = require("bun:sqlite");
				const db = new Database(process.env.LOCK_DB);
				db.run("PRAGMA busy_timeout = 5000");
				db.run("BEGIN IMMEDIATE");
				console.log("locked");
				setTimeout(() => { db.run("COMMIT"); process.exit(0); }, Number(process.env.HOLD_MS));
			`;
		const child = Bun.spawn([process.execPath, "-e", script], {
			env: { ...process.env, LOCK_DB: dbPath, HOLD_MS: String(holdMs) },
			stdout: "pipe",
			stderr: "ignore",
		});
		try {
			const reader = child.stdout.getReader();
			const seen = await Promise.race([
				reader.read().then((chunk) => new TextDecoder().decode(chunk.value)),
				new Promise<string>((resolve) =>
					setTimeout(() => resolve("timeout"), 10_000),
				),
			]);
			expect<unknown>(seen.trim()).toBe("locked");
			const started = performance.now();
			// without the busy timeout this throws at once (the database is locked)
			const written = store.putNote(note());
			const waited = performance.now() - started;
			expect<unknown>(written.localId).toBe(1);
			// no lower bound on the wait: under load the child may commit before the write starts,
			// and a bound would flake; a write that starts under the lock and still succeeds is
			// the point, and it can only succeed once the lock is released
			expect<unknown>(waited).toBeLessThan(LIMITS.storeBusyMs + 1_000);
			expect<unknown>(store.notesForBox("npm/left-pad")).toEqual([written]);
		} finally {
			child.kill();
		}
	}, 20_000);
});

describe("statusLabel", () => {
	test("the five valid pairs have their label and every other pair is unknown", () => {
		const statuses = ["published", "pending", "local-only"];
		const reasons = [
			"not-connected",
			"policy",
			"needs-human",
			"context",
			"veto",
		];
		const labels: Record<string, string> = {
			"pending/not-connected": "pending: not connected",
			"pending/policy": "pending: policy",
			"pending/needs-human": "pending: needs the human",
			"local-only/context": "local only: context",
			"local-only/veto": "local only: veto",
		};
		let known = 0;
		for (const status of statuses) {
			for (const reason of reasons) {
				const expected = labels[`${status}/${reason}`];
				if (expected !== undefined) known += 1;
				expect<unknown>(statusLabel(status, reason)).toBe(
					expected ?? "unknown",
				);
			}
		}
		expect<unknown>(known).toBe(5);
		expect<unknown>(statusLabel("pending", "toString")).toBe("unknown");
		expect<unknown>(statusLabel("__proto__", "x")).toBe("unknown");
	});
});

describe("countStore: counting without opening for writes", () => {
	/** The bytes and the mtime of the file, to show a call changed neither. */
	const fingerprint = (file: string): string =>
		`${fs.statSync(file).mtimeMs} ${Bun.hash(fs.readFileSync(file))}`;

	test("a fresh store counts 0, 0, 0", async () => {
		await open();
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: true,
			value: { pending: 0, localOnly: 0, drafts: 0 },
		});
	});

	test("a populated store counts what counts() counts", async () => {
		const store = await open();
		store.putNote(note());
		store.putNote(note());
		store.putNote(note({ status: "local-only", reason: "context" }));
		store.putDraft(draft());
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: true,
			value: store.counts(),
		});
		expect<unknown>(store.counts()).toEqual({
			pending: 2,
			localOnly: 1,
			drafts: 1,
		});
	});

	test("an old draft is counted and kept: nothing is pruned", async () => {
		const store = await open();
		store.putDraft(draft({ createdAt: TEST_NOW - LIMITS.draftKeepMs - 1 }));
		const before = fingerprint(dbPath);
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: true,
			value: { pending: 0, localOnly: 0, drafts: 1 },
		});
		expect<unknown>(fingerprint(dbPath)).toBe(before);
		expect<unknown>(
			raw((db) => db.query("SELECT COUNT(*) AS n FROM drafts").get()),
		).toEqual({ n: 1 });
	});

	test("a database of someone else's with user_version 0 and a table is unreadable, not 0, 0, 0 (capstone BS-3)", () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("CREATE TABLE other (x INTEGER)");
		db.run("INSERT INTO other VALUES (1)");
		db.close();
		const before = fingerprint(dbPath);
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "unreadable",
		});
		expect<unknown>(fingerprint(dbPath)).toBe(before);
	});

	test("a database with user_version 0 and nothing in it counts 0, 0, 0", () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("PRAGMA user_version = 0");
		db.run("CREATE TABLE gone (x INTEGER)");
		db.run("DROP TABLE gone");
		db.close();
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: true,
			value: { pending: 0, localOnly: 0, drafts: 0 },
		});
	});

	test("a 0-byte file counts 0, 0, 0 and stays 0 bytes", () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		fs.writeFileSync(dbPath, "");
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: true,
			value: { pending: 0, localOnly: 0, drafts: 0 },
		});
		expect<unknown>(fs.statSync(dbPath).size).toBe(0);
	});

	test("a file that is not a database is unreadable and unchanged", () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		fs.writeFileSync(dbPath, "this is not a database, only text\n".repeat(20));
		const before = fingerprint(dbPath);
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "unreadable",
		});
		expect<unknown>(fingerprint(dbPath)).toBe(before);
	});

	test("a newer user_version is newer-format and unchanged", async () => {
		await open();
		raw((db) => db.run("PRAGMA user_version = 2"));
		const before = fingerprint(dbPath);
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "newer-format",
		});
		expect<unknown>(fingerprint(dbPath)).toBe(before);
	});

	test("a database of someone else's, version 1 without our tables, is unreadable", () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const db = new Database(dbPath);
		db.run("CREATE TABLE other (x INTEGER)");
		db.run("PRAGMA user_version = 1");
		db.close();
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "unreadable",
		});
	});

	test("an existing directory without the file is unreadable and nothing is created in it", () => {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "unreadable",
		});
		expect<unknown>(fs.readdirSync(path.dirname(dbPath))).toEqual([]);
	});

	test("a store with a hot rollback journal is unreadable, and the store and the journal stay as they are", () => {
		// A writer's transaction copied half-way (its pages spilled to the file), next to a
		// valid store: the copy has a hot journal that only a writable open would roll back.
		const live = path.join(dir, "live", "store.db");
		fs.mkdirSync(path.dirname(live), { recursive: true });
		fs.mkdirSync(path.dirname(dbPath), { recursive: true });
		const writer = new Database(live);
		writer.run("PRAGMA user_version = 1");
		writer.run("CREATE TABLE filler (x TEXT)");
		for (let i = 0; i < 200; i += 1) {
			writer.run("INSERT INTO filler VALUES (?)", ["a".repeat(500)]);
		}
		writer.run("PRAGMA cache_size = 1");
		writer.run("BEGIN");
		writer.run("UPDATE filler SET x = 'b'");
		fs.copyFileSync(live, dbPath);
		fs.copyFileSync(`${live}-journal`, `${dbPath}-journal`);
		writer.run("ROLLBACK");
		writer.close();
		const sized = (file: string): string =>
			`${fs.statSync(file).size} ${fingerprint(file)}`;
		const before = [sized(dbPath), sized(`${dbPath}-journal`)];
		expect<unknown>(fs.statSync(`${dbPath}-journal`).size > 0).toBe(true);
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "unreadable",
		});
		expect<unknown>([sized(dbPath), sized(`${dbPath}-journal`)]).toEqual(
			before,
		);
	});

	test("a missing file is unreadable and none is created", () => {
		expect<unknown>(countStore(dbPath)).toEqual({
			ok: false,
			error: "unreadable",
		});
		expect<unknown>(fs.existsSync(dbPath)).toBe(false);
		expect<unknown>(fs.existsSync(path.dirname(dbPath))).toBe(false);
	});
});
