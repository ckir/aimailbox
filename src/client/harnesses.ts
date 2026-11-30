// The two harnesses setup writes a rule for, and where each keeps it. The directory checks
// and every write go through install-files.ts; this file only knows names and paths.

import { isDirectoryFollowing, type Managed } from "./install-files.ts";
import { stripSlashes, underHome, usable } from "./paths.ts";
import {
	agyRuleText,
	claudeRuleText,
	isOwnAgyRule,
	isOwnClaudeRule,
} from "./rule-files.ts";
import type { Seam } from "./seam.ts";

export type HarnessName = "claude" | "agy";

export type Harness = {
	name: HarnessName;
	label: "rule (claude)" | "rule (agy)";
	dir: string;
	file: Managed;
};

/**
 * Claude Code: `CLAUDE_CONFIG_DIR` when it counts, else `<home>/.claude`. Antigravity:
 * `<home>/.gemini`. Undefined when the home is empty or not absolute and no variable applies.
 */
export function harnessDir(seam: Seam, name: HarnessName): string | undefined {
	if (name === "agy") return underHome(seam, ".gemini");
	const own = usable(seam, "CLAUDE_CONFIG_DIR");
	if (own !== undefined) return stripSlashes(own);
	return underHome(seam, ".claude");
}

export function ruleFile(seam: Seam, name: HarnessName): Managed | undefined {
	const dir = harnessDir(seam, name);
	if (dir === undefined) return undefined;
	if (name === "claude") {
		return {
			path: `${dir}/rules/aimailbox.md`,
			mode: 0o644,
			content: claudeRuleText(),
			ours: isOwnClaudeRule,
			below: [`${dir}/rules`],
		};
	}
	return {
		path: `${dir}/config/rules/aimailbox.md`,
		mode: 0o644,
		content: agyRuleText(),
		ours: isOwnAgyRule,
		below: [`${dir}/config`, `${dir}/config/rules`],
	};
}

const LABELS: Record<HarnessName, Harness["label"]> = {
	claude: "rule (claude)",
	agy: "rule (agy)",
};

function harness(seam: Seam, name: HarnessName): Harness | undefined {
	const dir = harnessDir(seam, name);
	const file = ruleFile(seam, name);
	if (dir === undefined || file === undefined) return undefined;
	return { name, label: LABELS[name], dir, file };
}

/** `undefined`: every harness whose directory exists; `all`: both; a name: that one; `none`: none. */
export async function selectHarnesses(
	seam: Seam,
	choice: "claude" | "agy" | "all" | "none" | undefined,
): Promise<Harness[]> {
	if (choice === "none") return [];
	const names: HarnessName[] =
		choice === "claude" || choice === "agy" ? [choice] : ["claude", "agy"];
	const picked: Harness[] = [];
	for (const name of names) {
		const found = harness(seam, name);
		if (found === undefined) continue;
		// a harness is found only when its directory is one (capstone SC-1): `exists` is true
		// for a regular file too
		if (
			choice === undefined &&
			!(await isDirectoryFollowing(seam, found.dir))
		) {
			continue;
		}
		picked.push(found);
	}
	return picked;
}
