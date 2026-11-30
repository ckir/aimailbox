// The two rule texts setup writes and the tests that say a file is one of them. The marker
// is the first line of a Claude Code rule and the first line after the frontmatter of an
// Antigravity rule; a file without it exactly there is not ours.

import { ALWAYS_ON_RULE } from "./rule.ts";

export const RULE_MARKER =
	"<!-- aimailbox: managed by `aimailbox setup` (rule format 1); edits are overwritten and `aimailbox uninstall` deletes this file -->";

/** The Claude Code rule: the marker, the rule, a final line feed. */
export function claudeRuleText(): string {
	return `${RULE_MARKER}\n${ALWAYS_ON_RULE}\n`;
}

/** The Antigravity rule: always-on frontmatter first, then the marker and the rule. */
export function agyRuleText(): string {
	return `---\ntrigger: always_on\n---\n${RULE_MARKER}\n${ALWAYS_ON_RULE}\n`;
}

/** The first line equals the marker exactly. */
export function isOwnClaudeRule(text: string): boolean {
	return text.split("\n", 1)[0] === RULE_MARKER;
}

/**
 * The first line is `---`, the first later `---` within the first 10 lines closes the
 * frontmatter, and the line right after that closing one equals the marker exactly.
 */
export function isOwnAgyRule(text: string): boolean {
	const lines = text.split("\n", 12);
	if (lines[0] !== "---") return false;
	for (let index = 1; index < 10; index += 1) {
		if (lines[index] === "---") return lines[index + 1] === RULE_MARKER;
	}
	return false;
}
