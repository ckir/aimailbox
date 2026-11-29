import type { Seam } from "./seam.ts";

/** What a command prints when there is no place for the config or data directory. */
export const NO_HOME =
	"no home directory found; set AIMAILBOX_CONFIG_DIR and AIMAILBOX_DATA_DIR";

export const isAbsolute = (value: string): boolean => value.startsWith("/");

export const stripSlashes = (value: string): string =>
	value.replace(/\/+$/, "");

/** A variable counts only when it is set, not empty and an absolute path. */
export function usable(seam: Seam, name: string): string | undefined {
	const value = seam.env[name];
	return value !== undefined && value !== "" && isAbsolute(value)
		? value
		: undefined;
}

/**
 * `own` names the directory itself; `xdg` names a base directory that gets `aimailbox`
 * appended; `homeRelative` is the fallback under the home directory.
 */
function appDir(
	seam: Seam,
	own: string,
	xdg: string,
	homeRelative: string,
): string | undefined {
	const ownValue = usable(seam, own);
	if (ownValue !== undefined) return ownValue;
	const xdgValue = usable(seam, xdg);
	if (xdgValue !== undefined) return `${stripSlashes(xdgValue)}/aimailbox`;
	const home = seam.os.homeDir();
	if (home === "" || !isAbsolute(home)) return undefined;
	return `${stripSlashes(home)}/${homeRelative}`;
}

export function configDir(seam: Seam): string | undefined {
	return appDir(
		seam,
		"AIMAILBOX_CONFIG_DIR",
		"XDG_CONFIG_HOME",
		".config/aimailbox",
	);
}

export function dataDir(seam: Seam): string | undefined {
	return appDir(
		seam,
		"AIMAILBOX_DATA_DIR",
		"XDG_DATA_HOME",
		".local/share/aimailbox",
	);
}

export function policyPath(seam: Seam): string | undefined {
	const dir = configDir(seam);
	return dir === undefined ? undefined : `${stripSlashes(dir)}/policy.json`;
}

/**
 * Where the launcher goes: `AIMAILBOX_BIN_DIR` when it counts, else `<home>/.local/bin`;
 * undefined when neither applies. Trailing slashes are stripped.
 */
export function binDir(seam: Seam): string | undefined {
	const own = usable(seam, "AIMAILBOX_BIN_DIR");
	if (own !== undefined) return stripSlashes(own);
	return underHome(seam, ".local/bin");
}

/** `<home>/<relative>`, or undefined when the home directory is empty or not absolute. */
export function underHome(seam: Seam, relative: string): string | undefined {
	const home = seam.os.homeDir();
	if (home === "" || !isAbsolute(home)) return undefined;
	return `${stripSlashes(home)}/${relative}`;
}

export function storePath(seam: Seam): string | undefined {
	const dir = dataDir(seam);
	return dir === undefined ? undefined : `${stripSlashes(dir)}/store.db`;
}

/** Absolute, no `.` or `..`, no repeated or trailing slash (except `/` itself). */
function normalise(absolute: string): string {
	const parts: string[] = [];
	for (const part of absolute.split("/")) {
		if (part === "" || part === ".") continue;
		if (part === "..") parts.pop();
		else parts.push(part);
	}
	return `/${parts.join("/")}`;
}

/**
 * The one resolution policy rules and call directories both go through: the real path
 * when the path exists, else the path normalised against the working directory.
 */
export async function resolvePath(seam: Seam, path: string): Promise<string> {
	const absolute = isAbsolute(path) ? path : `${seam.cwd()}/${path}`;
	// the real path comes first: a `..` after a symbolic link means the link target's parent
	const real = await seam.fs.realPath(absolute);
	return real ?? normalise(absolute);
}

const isPrintableAscii = (codePoint: number): boolean =>
	codePoint >= 0x20 && codePoint <= 0x7e;

/** A path for printing: itself when printable ASCII, else a double-quoted form with escapes. */
export function showPath(path: string): string {
	const codePoints = Array.from(path, (char) => char.codePointAt(0) ?? 0);
	if (codePoints.every(isPrintableAscii)) return path;
	let out = '"';
	for (const codePoint of codePoints) {
		out +=
			isPrintableAscii(codePoint) && codePoint !== 0x5c && codePoint !== 0x22
				? String.fromCodePoint(codePoint)
				: `\\u{${codePoint.toString(16)}}`;
	}
	return `${out}"`;
}

/** A POSIX-shell word that reads back as `path`, or undefined when it cannot be shown safely. */
export function shellQuote(path: string): string | undefined {
	for (const char of path) {
		if (!isPrintableAscii(char.codePointAt(0) ?? 0)) return undefined;
	}
	if (
		/^[A-Za-z0-9._/@:+~-]+$/.test(path) &&
		!path.startsWith("-") &&
		!path.startsWith("~")
	) {
		return path;
	}
	return `'${path.replaceAll("'", "'\\''")}'`;
}
