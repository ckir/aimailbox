// The launcher: the text of the `/bin/sh` script `setup` writes as `~/.local/bin/aimailbox`.
// It runs Bun on this checkout with flags that keep the working directory's `bunfig.toml` and
// `.env` out of the client. Pure: it builds text and reads no file (spec section 4.2).

import { shellQuote } from "./paths.ts";
import type { Runtime } from "./seam.ts";

/** The least Bun version the launcher flags work with. */
export const MIN_BUN_VERSION = "1.4.4";

/** The second line of the launcher: how a later run knows the file is ours. */
export const LAUNCHER_MARKER =
	"# aimailbox: managed by `aimailbox setup` (launcher format 1); edits are overwritten and `aimailbox uninstall` deletes this file";

const ENTRY_TAIL = "/src/client/main.ts";

const GUARD_LINE =
	"  echo 'aimailbox: the checkout or bun is gone; run setup again with bun run src/client/main.ts setup from the checkout' >&2";

/** True when the text starts with `major.minor.patch` digits and is not older than MIN_BUN_VERSION. */
export function bunVersionOk(version: string): boolean {
	const parse = (text: string): number[] | undefined => {
		const match = /^(\d+)\.(\d+)\.(\d+)/.exec(text);
		return match === null ? undefined : match.slice(1).map(Number);
	};
	const have = parse(version);
	const least = parse(MIN_BUN_VERSION);
	if (have === undefined || least === undefined) return false;
	for (let index = 0; index < least.length; index += 1) {
		const a = have[index] ?? 0;
		const b = least[index] ?? 0;
		if (a !== b) return a > b;
	}
	return true;
}

/** The launcher text, or undefined when a path cannot be quoted or the entry is not a checkout's main.ts. */
export function launcherText(runtime: Runtime): string | undefined {
	if (!runtime.entryPath.endsWith(ENTRY_TAIL)) return undefined;
	const checkout = runtime.entryPath.slice(0, -ENTRY_TAIL.length);
	const bun = shellQuote(runtime.bunPath);
	const main = shellQuote(runtime.entryPath);
	const tsconfig = shellQuote(`${checkout}/tsconfig.json`);
	if (bun === undefined || main === undefined || tsconfig === undefined) {
		return undefined;
	}
	return [
		"#!/bin/sh",
		LAUNCHER_MARKER,
		`if [ ! -f ${main} ] || [ ! -x ${bun} ]; then`,
		GUARD_LINE,
		"  exit 3",
		"fi",
		// --tsconfig-override is here because the design asks for it, but removing it fails no
		// behavioural test (only the tests that pin this text): MEASURED 2026-11-29 (Bun 1.4.4), a
		// tsconfig.json with a `paths` remap in the working directory does not change how a script
		// in another directory resolves imports.
		// --no-env-file and --config=/dev/null are the flags the hostile-directory test proves.
		`exec ${bun} --no-env-file --config=/dev/null --tsconfig-override=${tsconfig} run ${main} "$@"`,
		"",
	].join("\n");
}

/** True when the second line is the marker, so a file of someone else's is never taken for ours. */
export function isOwnLauncher(text: string): boolean {
	return text.split("\n")[1] === LAUNCHER_MARKER;
}
