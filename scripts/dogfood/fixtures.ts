// Synthetic transcript lines for the scorer's tests, built to the shapes measured on 2026-11-29
// (docs/superpowers/specs/2026-11-29-plan2c-task0-facts.md, F10). Key names only come from real
// transcripts; every value here is invented.

export type ClaudeLineOptions = { sessionId?: string; cwd?: string | null };

function claudeBase(
	type: string,
	options: ClaudeLineOptions,
): Record<string, unknown> {
	const line: Record<string, unknown> = {
		type,
		sessionId: options.sessionId ?? "session-claude-one",
		timestamp: "2026-11-29T10:00:00.000Z",
	};
	if (options.cwd !== null) {
		line.cwd = options.cwd ?? "/work/project";
	}
	return line;
}

/** An assistant line holding one tool_use block (any tool name; `input` may be left out). */
export function claudeToolUse(
	name: string,
	input: unknown,
	options: ClaudeLineOptions & { id?: string } = {},
): string {
	const block: Record<string, unknown> = {
		type: "tool_use",
		id: options.id ?? "toolu-one",
		name,
	};
	if (input !== undefined) {
		block.input = input;
	}
	return JSON.stringify({
		...claudeBase("assistant", options),
		message: { role: "assistant", content: [block] },
	});
}

/** An assistant line with a shell call. */
export function claudeBash(
	command: string,
	options: ClaudeLineOptions & { id?: string } = {},
): string {
	return claudeToolUse("Bash", { command }, options);
}

/** An assistant line with a text block. */
export function claudeText(
	text: string,
	options: ClaudeLineOptions = {},
): string {
	return JSON.stringify({
		...claudeBase("assistant", options),
		message: { role: "assistant", content: [{ type: "text", text }] },
	});
}

/** A user line holding the result of a tool call. */
export function claudeResult(
	toolUseId: string,
	content: string,
	isError: boolean,
	options: ClaudeLineOptions = {},
): string {
	return JSON.stringify({
		...claudeBase("user", options),
		message: {
			role: "user",
			content: [
				{
					type: "tool_result",
					tool_use_id: toolUseId,
					content,
					is_error: isError,
				},
			],
		},
	});
}

/** A user line holding plain prompt text. */
export function claudePrompt(
	text: string,
	options: ClaudeLineOptions = {},
): string {
	return JSON.stringify({
		...claudeBase("user", options),
		message: { role: "user", content: text },
	});
}

export type AgyCall = { name: string; args?: Record<string, unknown> };

/** A PLANNER_RESPONSE line carrying the given tool calls. */
export function agyCalls(calls: AgyCall[], step = 1): string {
	return JSON.stringify({
		type: "PLANNER_RESPONSE",
		source: "MODEL",
		status: "DONE",
		step_index: step,
		created_at: "2026-11-29T10:00:00.000Z",
		tool_calls: calls,
	});
}

/** A PLANNER_RESPONSE line with one run_command call. */
export function agyShell(commandLine: string, step = 1): string {
	return agyCalls(
		[
			{
				name: "run_command",
				args: {
					CommandLine: commandLine,
					WaitMsBeforeAsync: 1000,
					toolSummary: "run a command",
				},
			},
		],
		step,
	);
}

/** A PLANNER_RESPONSE line with prose and no tool calls. */
export function agyText(text: string, step = 1): string {
	return JSON.stringify({
		type: "PLANNER_RESPONSE",
		source: "MODEL",
		status: "DONE",
		step_index: step,
		created_at: "2026-11-29T10:00:00.000Z",
		content: text,
	});
}

/** The GENERIC line a tool's output comes back on. */
export function agyOutput(content: string, step = 2): string {
	return JSON.stringify({
		type: "GENERIC",
		source: "SYSTEM",
		status: "DONE",
		step_index: step,
		created_at: "2026-11-29T10:00:01.000Z",
		content,
	});
}

/** Joins lines into a transcript file's text, with the final line feed. */
export function transcript(...lines: string[]): string {
	return `${lines.join("\n")}\n`;
}
