// The lock and module files `lookup` hands to `detectInstalled` (12.4 rule 4). They are
// workspace content, so untrusted text: this file only reads them, capped, and never fails:
// a file that is missing, too long, not a regular file or unreadable is left out.

import type { WorkspaceFile } from "../core/detect.ts";
import { LIMITS } from "../core/limits.ts";
import type { Workspace } from "./context.ts";
import type { Seam } from "./seam.ts";

const NAMES: readonly WorkspaceFile["name"][] = [
	"package-lock.json",
	"Cargo.lock",
	"go.mod",
];

/** The files `package-lock.json`, `Cargo.lock` and `go.mod` of the workspace directory that can be read. */
export async function readWorkspaceFiles(
	seam: Seam,
	ws: Pick<Workspace, "workspaceDir">,
): Promise<WorkspaceFile[]> {
	// the root directory is "/": no second slash
	const base = ws.workspaceDir.replace(/\/+$/, "");
	const found: WorkspaceFile[] = [];
	for (const name of NAMES) {
		try {
			const text = await seam.fs.readText(
				`${base}/${name}`,
				LIMITS.lockFileBytes,
			);
			if (text !== undefined && text !== "too-long") found.push({ name, text });
		} catch {
			// a directory, a FIFO or a device: not a lock file
		}
	}
	return found;
}
