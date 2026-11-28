// `status`: where the store and the policy are, what the policy decides for this directory, and
// how many notes are waiting. It prints no stored text, only counts, and every path goes
// through `showPath` (a directory name can hold a line feed or an escape sequence).

import { workspaceFacts } from "./context.ts";
import { policyPath, showPath, storePath } from "./paths.ts";
import { decide, loadPolicy } from "./policy-file.ts";
import { COMMAND_NAME } from "./rule.ts";
import type { CommandResult, Seam } from "./seam.ts";
import type { Store } from "./store.ts";

// the same text as policy-file.ts, which does not export it
const NO_HOME =
	"no home directory found; set AIMAILBOX_CONFIG_DIR and AIMAILBOX_DATA_DIR";
const FAILED =
	"the client failed while reading its state; nothing was changed.";

/** Runs with whatever store it is given: the caller opened it, creating an empty one when it was missing. */
export async function runStatus(
	seam: Seam,
	store: Store,
): Promise<CommandResult> {
	try {
		return await status(seam, store);
	} catch {
		// no message of the error: it could hold a path or a piece of a note
		return { text: FAILED, exit: 3 };
	}
}

async function status(seam: Seam, store: Store): Promise<CommandResult> {
	const storeFile = storePath(seam);
	const policyFile = policyPath(seam);
	if (storeFile === undefined || policyFile === undefined) {
		return { text: NO_HOME, exit: 3 };
	}
	const ws = await workspaceFacts(seam);
	const { policy, problem } = await loadPolicy(seam);
	const decision = await decide(seam, ws);

	// the default applies when there is no file, and then it is deny with no rule
	const isDefault =
		policy.rules.length === 0 &&
		policy.defaultMode === "deny" &&
		!policy.unattendedPostRead;
	const rules = isDefault ? "default deny" : `${policy.rules.length} rules`;
	const problemText =
		problem === undefined
			? ""
			: `; problem: ${problem}, so the default applies`;

	// boxes() reads every row, so skipped() is the count of rows that fail validation now
	store.boxes();
	const skipped = store.skipped();
	const counts = store.counts();

	const lines = [
		`${COMMAND_NAME} status (local only; not connected)`,
		`store: ${showPath(storeFile)} (format ${store.formatVersion})`,
		`policy: ${showPath(policyFile)} (${rules})${problemText}`,
		`this directory: ${showPath(ws.callDir)}; workspace: ${showPath(ws.workspaceDir)}`,
		`decision here: ${decision.resolution.mode}${decision.resolution.vetoed ? ", vetoed" : ""}`,
		`notes on this machine: ${counts.pending} pending, ${counts.localOnly} local only; drafts waiting: ${counts.drafts}`,
		...(skipped > 0 ? [`skipped rows: ${skipped}`] : []),
		"",
	];
	return { text: lines.join("\n"), exit: 0 };
}
