// `send`: applies the policy, as it is now, to a draft that `draft` fixed, and stores it.
// The order is the point (8.1, 8.2, 8.4, 9.6): the draft must be there and be what its id says
// it is, the stored text is scanned again (an edit of the store between the two commands is the
// attack), and only then does the policy decide. The decision is the stricter of the send call
// and the draft's origin, so a veto or a deny at either end stands, and an origin that has
// vanished can no longer vouch for an allow. This client version has no connection, so the
// best outcome is `pending: not connected`. The one write is `takeDraft`: the draft's deletion
// and the note's insertion in one transaction, so two sends of one id make one note.

import { canonicalise } from "../core/address.ts";
import { prepareDraft } from "../core/note.ts";
import { policyPermission, type Resolution } from "../core/policy.ts";
import { scanOutgoing } from "../core/scanner.ts";
import { scanContext, workspaceFacts } from "./context.ts";
import { draftId, fixedBytes, scannedFields } from "./fixed.ts";
import { policyPath, shellQuote, showPath } from "./paths.ts";
import { type Decision, decide, stricter, wouldAllow } from "./policy-file.ts";
import { COMMAND_NAME } from "./rule.ts";
import type { CommandResult, Seam } from "./seam.ts";
import { type NewNote, type Store, statusLabel } from "./store.ts";

/** A draft id: 16 lowercase hexadecimal characters. */
export const DRAFT_ID = /^[0-9a-f]{16}$/;
export const BAD_ID = "a draft id is 16 lowercase hexadecimal characters";
const CLIENT_FAILED =
	"the client failed while sending the draft; nothing was sent.";
const NO_COMMAND =
	"the directory name has characters that cannot be shown safely, so no command is offered; the human can add the rule by editing the policy file";

const fail = (text: string, exit: 1 | 2 | 3): CommandResult => ({ text, exit });

const noSuchDraft = (id: string): CommandResult =>
	fail(`no such draft: ${id} (drafts are kept 24 hours; draft again)`, 1);

export async function runSend(
	seam: Seam,
	store: Store,
	id: string,
): Promise<CommandResult> {
	// the argument is never echoed unless it is exactly 16 lowercase hexadecimal characters
	if (!DRAFT_ID.test(id)) return fail(BAD_ID, 2);
	try {
		return await send(seam, store, id);
	} catch {
		// no message of the error: it could hold a path or a piece of the draft
		return fail(CLIENT_FAILED, 3);
	}
}

/** 9.6 rule 4: no policy can be established for a vanished workspace; the clamp only restricts. */
function clamped(decision: Decision): Decision {
	const resolution: Resolution = {
		mode:
			decision.resolution.mode === "allow"
				? "confirm-each"
				: decision.resolution.mode,
		vetoed: decision.resolution.vetoed,
		unattendedPostRead: false,
	};
	const out: Decision = {
		resolution,
		permission: policyPermission(resolution, "other"),
		directory: decision.directory,
	};
	if (decision.problem !== undefined) out.problem = decision.problem;
	return out;
}

/**
 * What a deny tells the human to do. The `policy allow` command is offered only when running it
 * would let a send from both places through (`wouldAllow`); when a rule elsewhere would still
 * deny, the line names the policy file instead; when the policy file has a problem, the problem
 * line already names the cause and no command is offered (`policy allow` refuses then).
 */
async function allowOffer(
	seam: Seam,
	decision: Decision,
	places: Parameters<typeof wouldAllow>[1],
): Promise<string[]> {
	if (decision.problem !== undefined) return [];
	if (!(await wouldAllow(seam, places, decision.directory))) {
		const file = policyPath(seam);
		return file === undefined
			? []
			: [
					`a rule in the policy file denies sending from here; the human can change it by editing ${showPath(file)}`,
				];
	}
	const quoted = shellQuote(decision.directory);
	return [
		quoted === undefined
			? NO_COMMAND
			: `so that later sends from here are accepted, the human can run, at an interactive terminal (an agent must not run this): ${COMMAND_NAME} policy allow ${quoted}`,
	];
}

/** Whether the origin workspace directory is gone; a file system that cannot answer counts as gone. */
async function isGone(seam: Seam, directory: string): Promise<boolean> {
	try {
		return !(await seam.fs.exists(directory));
	} catch {
		return true;
	}
}

async function send(
	seam: Seam,
	store: Store,
	id: string,
): Promise<CommandResult> {
	// getDraft hides and deletes a draft past its keep time; takeDraft does not look at the age
	const draft = store.getDraft(id, seam.now());
	if (draft === undefined) return noSuchDraft(id);

	const refuseDamaged = (): CommandResult => {
		store.deleteDraft(id);
		return fail(`the draft ${id} is damaged; draft again`, 1);
	};

	// the id covers the box, the bytes and both directories: any change after `draft` shows here
	if (
		draftId(draft.box, draft.bytes, draft.callDir, draft.workspaceDir) !== id
	) {
		return refuseDamaged();
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(draft.bytes);
	} catch {
		return refuseDamaged();
	}
	const prepared = prepareDraft(parsed);
	if (!prepared.ok) return refuseDamaged();
	const content = prepared.value;
	const address = canonicalise(draft.box);
	if (!address.ok || address.value !== draft.box) return refuseDamaged();
	if (draft.kind !== content.kind) return refuseDamaged();

	// the scan runs again, with what the send call knows now (8.1: nothing is sent or saved with a secret in it)
	const ws = await workspaceFacts(seam);
	const ctx = scanContext(seam, ws);
	const rules = new Set<string>();
	for (const { text } of scannedFields(content)) {
		const outcome = scanOutgoing(text, ctx);
		if (outcome.outcome === "secret") {
			for (const rule of outcome.rules) rules.add(rule);
		}
	}
	if (rules.size > 0) {
		store.deleteDraft(id);
		return fail(
			`refused: the stored draft now matches a secret rule (rule: ${[...rules].sort().join(", ")}). The draft was deleted; nothing was stored or sent.`,
			1,
		);
	}
	// the bytes `draft` showed are the bytes stored (8.2): anything else is not that draft
	if (fixedBytes(content) !== draft.bytes) return refuseDamaged();

	// the stricter of the send call and the origin; the origin's stored remotes stand for raw ones:
	// the canonical remotes plus one UNPARSABLE_REMOTE placeholder for each remote git printed
	// that could not be canonicalised (canonicalRemote refuses the placeholder, so resolvePolicy's
	// fail-closed clamp applies)
	const here = await decide(seam, ws);
	const originPlace = {
		callDir: draft.callDir,
		workspaceDir: draft.workspaceDir,
		rawRemotes: draft.remotes,
	};
	const origin = await decide(seam, originPlace);
	const gone = await isGone(seam, draft.workspaceDir);
	const decision = stricter(here, gone ? clamped(origin) : origin);
	const vanished =
		gone &&
		decision.permission === "needs-human" &&
		stricter(here, origin).permission === "yes";

	const decided = (
		status: NewNote["status"],
		reason: NewNote["reason"],
	): NewNote => ({
		box: draft.box,
		kind: content.kind,
		bytes: draft.bytes,
		status,
		reason,
		provenance: "pre-read",
		workspaceDir: draft.workspaceDir,
		callDir: draft.callDir,
		remotes: [...draft.remotes],
		createdAt: seam.now(),
		formatVersion: 1,
	});
	// "unresolvable" comes from a call or rule directory, not from the policy file
	const problemLine =
		decision.problem === undefined
			? []
			: decision.problem === "unresolvable"
				? [
						`a directory could not be resolved, so the default (deny) applied: ${decision.problem}`,
					]
				: [
						`the policy file could not be read, so the default (deny) applied: ${decision.problem}`,
					];

	let note: NewNote;
	let lines: (n: number) => string[];
	let exit: 0 | 1 = 1;
	if (decision.resolution.vetoed) {
		note = decided("local-only", "veto");
		lines = (n) => [
			"not sent: this repository has a veto file (.aimailbox-veto), which switches off sending.",
			`saved on this machine as L${n} (${statusLabel("local-only", "veto")}); it is shown only for lookups made from this repository.`,
			...problemLine,
			"",
		];
	} else if (decision.permission === "yes") {
		note = decided("pending", "not-connected");
		exit = 0;
		lines = (n) => [
			`saved: L${n} (${statusLabel("pending", "not-connected")}). Nothing was published; this client version has no connection.`,
		];
	} else if (decision.permission === "needs-human") {
		note = decided("pending", "needs-human");
		const saved = (n: number): string =>
			`saved on this machine as L${n} (${statusLabel("pending", "needs-human")}). This client version cannot publish or ask; the note waits on this machine.`;
		lines = vanished
			? (n) => [
					`not sent: the directory this draft was written in (${showPath(draft.workspaceDir)}) no longer exists, so no policy can be established for it; the human must confirm.`,
					saved(n),
					...problemLine,
				]
			: (n) => [
					`not sent: the policy asks the human to confirm every item from ${showPath(decision.directory)}, and this client version cannot ask yet.`,
					saved(n),
					...problemLine,
				];
	} else {
		note = decided("pending", "policy");
		const allowLine = await allowOffer(seam, decision, [ws, originPlace]);
		lines = (n) => [
			`not sent: the policy denies sending from ${showPath(decision.directory)} (${decision.resolution.mode}).`,
			`saved on this machine as L${n} (${statusLabel("pending", "policy")}), in its fixed form. This client version cannot publish; the note waits on this machine.`,
			...allowLine,
			...problemLine,
		];
	}

	const saved = store.takeDraft(id, note);
	// another send of this id got there first
	if (saved === undefined) return noSuchDraft(id);
	return { text: lines(saved.localId).join("\n"), exit };
}
