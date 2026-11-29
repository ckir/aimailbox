// The command line: arguments are parsed by hand into one command, then the command is run
// against the seam. Everything the client needs from the world comes through the `Seam`; the
// process entry (main.ts) only passes the arguments in and prints what comes back.
//
// Exit codes: 0 done; 1 blocked or refused; 2 bad arguments or input; 3 the client's own
// failure. A usage error never echoes the offending token: it is untrusted text.

import { workspaceFacts } from "./context.ts";
import { BAD_KIND, runDraft } from "./draft.ts";
import {
	BAD_GROUP,
	BAD_NOTE_NUMBER,
	NOTE_ID,
	runLookup,
	runRead,
} from "./lookup.ts";
import { NO_HOME, showPath, storePath } from "./paths.ts";
import { allowDirectory, showPolicy } from "./policy-file.ts";
import { COMMAND_NAME } from "./rule.ts";
import type { CommandResult, Seam } from "./seam.ts";
import { BAD_ID, DRAFT_ID, runSend } from "./send.ts";
import { runSetup } from "./setup.ts";
import { runStatus } from "./status.ts";
import { openStore, type Store } from "./store.ts";
import { runUninstall } from "./uninstall.ts";

// no message of the error: it could hold a path or a piece of a note
const CLIENT_FAILED = "the client failed unexpectedly; nothing was changed.";

/**
 * The command forms of the Surface table, as the usage text lists them. `setup` and `uninstall`
 * are the human's commands (each checks for a terminal itself); they manage the state directory,
 * the policy and the store themselves, so neither goes through `withStore`.
 */
const FORMS: readonly string[] = [
	`${COMMAND_NAME} lookup <box-or-name> [--installed <version>] [--group <n>]`,
	`${COMMAND_NAME} read <L-number>`,
	`${COMMAND_NAME} draft <box> <kind> [--file <path>] [--redact]`,
	`${COMMAND_NAME} send <draft-id>`,
	`${COMMAND_NAME} policy show`,
	`${COMMAND_NAME} policy allow <directory>`,
	`${COMMAND_NAME} status`,
	`${COMMAND_NAME} setup [--harness claude|agy|all] [--dry-run]`,
	`${COMMAND_NAME} uninstall [--harness claude|agy|all|none] [--policy] [--store] [--dry-run]`,
];

export const USAGE_TEXT = [
	`usage: ${COMMAND_NAME} <command> [arguments]`,
	"commands:",
	...FORMS.map((form) => `  ${form}`),
].join("\n");

const usage = (): CommandResult => ({ text: USAGE_TEXT, exit: 2 });

type Command =
	| { name: "lookup"; target: string; installed?: string; group: number }
	| { name: "read"; id: string }
	| {
			name: "draft";
			box: string;
			kind: string;
			file?: string;
			redact: boolean;
	  }
	| { name: "send"; id: string }
	| { name: "policy-show" }
	| { name: "policy-allow"; directory: string }
	| { name: "status" }
	| { name: "setup"; harness?: "claude" | "agy" | "all"; dryRun: boolean }
	| {
			name: "uninstall";
			harness?: "claude" | "agy" | "all" | "none";
			policy: boolean;
			store: boolean;
			dryRun: boolean;
	  };

/** `refused` is a command's own refusal of an argument (a ready result); without it, the usage text. */
type Parsed =
	| { ok: true; command: Command }
	| { ok: false; refused?: CommandResult };

/**
 * A command's own argument check, settled here so that a refused command opens no store: it
 * creates no store file, and a damaged store cannot turn the refusal into an exit 3. The texts
 * and exit codes are the commands' own, which still check for a direct call: exit 2 for a bad
 * argument, exit 1 for a malformed note number (Ruling R17: the unknown-note family).
 */
const refuse = (text: string, exit: 1 | 2 = 2): Parsed => ({
	ok: false,
	refused: { text, exit },
});

type Spec = {
	positionals: number;
	/** Flags that take one value. */
	values: readonly string[];
	/** Flags that take none. */
	switches: readonly string[];
};

type Arguments = {
	positionals: string[];
	values: Map<string, string>;
	switches: Set<string>;
};

/** A flag starts with `-`; a lone `-` is a value (standard input for `--file`). */
const isFlag = (token: string): boolean =>
	token.startsWith("-") && token !== "-";

/**
 * The tokens after the command word, by the grammar in `spec`. A value never starts a flag; a
 * flag given twice, an unknown flag, a flag with no value and a wrong number of positional
 * arguments each fail.
 */
function parseArguments(
	tokens: readonly string[],
	spec: Spec,
): Arguments | undefined {
	const out: Arguments = {
		positionals: [],
		values: new Map(),
		switches: new Set(),
	};
	for (let at = 0; at < tokens.length; at += 1) {
		const token = tokens[at] as string;
		if (!isFlag(token)) {
			out.positionals.push(token);
			continue;
		}
		if (spec.values.includes(token)) {
			const value = tokens[at + 1];
			if (value === undefined || isFlag(value)) return undefined;
			if (out.values.has(token)) return undefined;
			out.values.set(token, value);
			at += 1;
		} else if (spec.switches.includes(token)) {
			if (out.switches.has(token)) return undefined;
			out.switches.add(token);
		} else {
			return undefined;
		}
	}
	return out.positionals.length === spec.positionals ? out : undefined;
}

const SETUP_HARNESSES = ["claude", "agy", "all"] as const;
const UNINSTALL_HARNESSES = ["claude", "agy", "all", "none"] as const;

/** `value` if it is one of `allowed`, otherwise undefined (the caller tells absent from bad). */
function oneOf<T extends string>(
	value: string,
	allowed: readonly T[],
): T | undefined {
	return allowed.find((candidate) => candidate === value);
}

/** `--group` as a number; anything but plain digits becomes NaN, which `parse` refuses. */
const groupNumber = (text: string | undefined): number =>
	text === undefined
		? 1
		: /^[0-9]{1,15}$/.test(text)
			? Number(text)
			: Number.NaN;

function parse(argv: readonly string[]): Parsed {
	const [word, ...rest] = argv;
	switch (word) {
		case "lookup": {
			const args = parseArguments(rest, {
				positionals: 1,
				values: ["--installed", "--group"],
				switches: [],
			});
			if (args === undefined) return { ok: false };
			const group = groupNumber(args.values.get("--group"));
			if (!Number.isSafeInteger(group) || group < 1) return refuse(BAD_GROUP);
			const command: Command = {
				name: "lookup",
				target: args.positionals[0] as string,
				group,
			};
			const installed = args.values.get("--installed");
			if (installed !== undefined) command.installed = installed;
			return { ok: true, command };
		}
		case "read": {
			const args = parseArguments(rest, {
				positionals: 1,
				values: [],
				switches: [],
			});
			if (args === undefined) return { ok: false };
			const id = args.positionals[0] as string;
			if (!NOTE_ID.test(id)) return refuse(BAD_NOTE_NUMBER, 1);
			return { ok: true, command: { name: "read", id } };
		}
		case "draft": {
			const args = parseArguments(rest, {
				positionals: 2,
				values: ["--file"],
				switches: ["--redact"],
			});
			if (args === undefined) return { ok: false };
			const kind = args.positionals[1] as string;
			if (kind !== "problem" && kind !== "question") return refuse(BAD_KIND);
			const command: Command = {
				name: "draft",
				box: args.positionals[0] as string,
				kind,
				redact: args.switches.has("--redact"),
			};
			// `--file -` and no `--file` both mean standard input
			const file = args.values.get("--file");
			if (file !== undefined && file !== "-") command.file = file;
			return { ok: true, command };
		}
		case "send": {
			const args = parseArguments(rest, {
				positionals: 1,
				values: [],
				switches: [],
			});
			if (args === undefined) return { ok: false };
			const id = args.positionals[0] as string;
			if (!DRAFT_ID.test(id)) return refuse(BAD_ID);
			return { ok: true, command: { name: "send", id } };
		}
		case "policy": {
			const [sub, ...more] = rest;
			if (sub === "show") {
				const args = parseArguments(more, {
					positionals: 0,
					values: [],
					switches: [],
				});
				return args === undefined
					? { ok: false }
					: { ok: true, command: { name: "policy-show" } };
			}
			if (sub === "allow") {
				const args = parseArguments(more, {
					positionals: 1,
					values: [],
					switches: [],
				});
				return args === undefined
					? { ok: false }
					: {
							ok: true,
							command: {
								name: "policy-allow",
								directory: args.positionals[0] as string,
							},
						};
			}
			return { ok: false };
		}
		case "status": {
			const args = parseArguments(rest, {
				positionals: 0,
				values: [],
				switches: [],
			});
			return args === undefined
				? { ok: false }
				: { ok: true, command: { name: "status" } };
		}
		case "setup": {
			const args = parseArguments(rest, {
				positionals: 0,
				values: ["--harness"],
				switches: ["--dry-run"],
			});
			if (args === undefined) return { ok: false };
			const command: Command = {
				name: "setup",
				dryRun: args.switches.has("--dry-run"),
			};
			const given = args.values.get("--harness");
			if (given !== undefined) {
				// a value outside the set is a usage error, and the token is not echoed
				const harness = oneOf(given, SETUP_HARNESSES);
				if (harness === undefined) return { ok: false };
				command.harness = harness;
			}
			return { ok: true, command };
		}
		case "uninstall": {
			const args = parseArguments(rest, {
				positionals: 0,
				values: ["--harness"],
				switches: ["--policy", "--store", "--dry-run"],
			});
			if (args === undefined) return { ok: false };
			const command: Command = {
				name: "uninstall",
				policy: args.switches.has("--policy"),
				store: args.switches.has("--store"),
				dryRun: args.switches.has("--dry-run"),
			};
			const given = args.values.get("--harness");
			if (given !== undefined) {
				const harness = oneOf(given, UNINSTALL_HARNESSES);
				if (harness === undefined) return { ok: false };
				command.harness = harness;
			}
			// `--harness none` removes no harness file: with neither --policy nor --store nothing is left to do
			if (command.harness === "none" && !command.policy && !command.store) {
				return { ok: false };
			}
			return { ok: true, command };
		}
		default:
			return { ok: false };
	}
}

/** Opens the store once for a command that needs it; a failure is the client's own (exit 3). */
async function open(
	seam: Seam,
): Promise<{ ok: true; store: Store } | { ok: false; result: CommandResult }> {
	const path = storePath(seam);
	if (path === undefined) {
		return { ok: false, result: { text: NO_HOME, exit: 3 } };
	}
	const opened = await openStore(path, seam);
	if (opened.ok) return { ok: true, store: opened.value };
	const text =
		opened.error === "newer-format"
			? `the store ${showPath(path)} was written by a newer version of this client; nothing was changed.`
			: `the store ${showPath(path)} cannot be read; nothing was changed.`;
	return { ok: false, result: { text, exit: 3 } };
}

async function withStore(
	seam: Seam,
	run: (store: Store) => Promise<CommandResult>,
): Promise<CommandResult> {
	const opened = await open(seam);
	return opened.ok ? run(opened.store) : opened.result;
}

async function dispatch(
	seam: Seam,
	argv: readonly string[],
): Promise<CommandResult> {
	const parsed = parse(argv);
	// a usage error is settled before anything is opened: it creates no store
	if (!parsed.ok) return parsed.refused ?? usage();
	const command = parsed.command;
	switch (command.name) {
		case "lookup":
			return withStore(seam, (store) =>
				runLookup(seam, store, {
					target: command.target,
					group: command.group,
					...(command.installed === undefined
						? {}
						: { installed: command.installed }),
				}),
			);
		case "read":
			return withStore(seam, (store) => runRead(seam, store, command.id));
		case "draft":
			return withStore(seam, (store) =>
				runDraft(seam, store, {
					box: command.box,
					kind: command.kind,
					redact: command.redact,
					...(command.file === undefined ? {} : { file: command.file }),
				}),
			);
		case "send":
			return withStore(seam, (store) => runSend(seam, store, command.id));
		case "status":
			return withStore(seam, (store) => runStatus(seam, store));
		case "policy-show":
			return showPolicy(seam, await workspaceFacts(seam));
		case "policy-allow":
			// human only: the terminal check lives in allowDirectory
			return allowDirectory(seam, command.directory);
		case "setup":
			// not `withStore`: setup creates the state directory itself
			return runSetup(seam, {
				dryRun: command.dryRun,
				...(command.harness === undefined ? {} : { harness: command.harness }),
			});
		case "uninstall":
			// not `withStore`: uninstall counts the store read-only and removes it itself
			return runUninstall(seam, {
				policy: command.policy,
				store: command.store,
				dryRun: command.dryRun,
				...(command.harness === undefined ? {} : { harness: command.harness }),
			});
	}
}

/** Runs one command line (`argv` without the program and script names). Never throws. */
export async function runCli(
	seam: Seam,
	argv: readonly string[],
): Promise<CommandResult> {
	try {
		return await dispatch(seam, argv);
	} catch {
		return { text: CLIENT_FAILED, exit: 3 };
	}
}
