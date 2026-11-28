// Which stored notes show from where (9.6 rule 4). `draft` lists the box's own notes with it and
// `lookup` and `read` show them with it, so the rule lives in one place.

import type { Workspace } from "./context.ts";
import type { NoteRow } from "./store.ts";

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
