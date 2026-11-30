# Agent Mailbox, Local Slice C (plan 2c): Setup, Uninstall, the Always-On Rule Files, the Launcher and the Dogfood Tooling Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After this plan, the owner can run `aimailbox setup`, and a fresh Claude Code or Antigravity (`agy`) session has the always-on rule in its context and a working `aimailbox` command; `aimailbox uninstall` reverses it; and a scripted, sandboxed dogfood suite and scorer exist to measure whether agents really look up unprompted (spec 13.2, first bullet).

**Architecture:** Same shape as plan 2b. Every command is a function `(seam, options) => Promise<CommandResult>` in `src/client/`; only `seam-real.ts` and `main.ts` touch the world. Setup and uninstall share one small engine for "a file setup owns" (a marker line decides ownership). The launcher is a generated `/bin/sh` script that runs Bun on this checkout with isolation flags. The dogfood tooling lives in `scripts/dogfood/` (test-only, not shipped), with its process and file access injected so its tests start no harness.

**Tech Stack:** TypeScript on Bun 1.4.4, `bun:test`, Biome, `tsc --noEmit`. No new dependency.

**Spec:** `docs/superpowers/specs/2026-11-29-agent-mailbox-local-c-design.md` (the design; merged in PR #12, main `58a779d`) and `docs/superpowers/specs/2026-11-23-agent-mailbox-design.md` revision 9. Section numbers below refer to the design unless marked "spec". Executors read both. Code cited here was read on main `58a779d` on 2026-11-29.

## Where this plan sits

Plan 2c is the last plan of the local-only slice. Plan 3 (trust and wire) waits for the dogfood result (spec 15). Nothing here touches the network, a signing key, or gate hooks.

**Plan-level calls** (the design leaves them to the builder; marked for the owner):

1. `Seam.runtime()` returns `{ bunPath, entryPath, bunVersion }`. The design names the first two; the version is needed for the "Bun too old" refusal (4.2) and has no other source.
2. `MIN_BUN_VERSION` is `"1.4.4"`: the only Bun on this machine, hence the only one the isolation flags were measured on. Task 0 re-confirms it.
3. `tsconfig.json` (owner-gated by CODEOWNERS) gets `"scripts"` in `include`, because `scripts/dogfood/` is TypeScript that `just typecheck` otherwise never checks. Measured on main: `tsc` passes with `scripts` added. Run `just test-toolchain` for it (CLAUDE.md).
4. The default policy file is written with `entryExists` then `writeTextAtomic`, not `createExclusive` (which would leave an empty, invalid file if the process died between the two calls). The race window is accepted.
5. All command texts are fixed in Task 4 and Task 5 (the design leaves exact texts to the builder).

## Global Constraints

- Exit codes: 0 done; 1 refused or partly refused; 2 bad arguments; 3 the client's own failure (design 4). A usage error never echoes the offending token.
- Texts are fixed words plus validated values; a directory name is not a validated value and goes through `showPath` (`src/client/paths.ts:92`).
- Every product file in `src/client/` except `seam-real.ts`, `main.ts` and `testing.ts` reaches the environment, clock, randomness, file system, process and git only through the `Seam` (scan: `src/client/cli.test.ts:689-748`, which also keeps SQLite inside `store.ts`). New files must pass it.
- Never run a harness session, `setup` or `uninstall` on the owner's real machine, and never write to the owner's real `~/.claude`, `~/.gemini`, `~/.local/bin` or policy, without the owner's explicit yes for that run. Tests use temporary directories only.
- Tests: `import { ... } from "bun:test"`, assertions as `expect<unknown>(x).toBe(y)` (the style of `src/client/*.test.ts`). Product tests sit next to the code.
- Run external programs with the `rtk` prefix (`rtk bun test ...`); `RTK_DISABLED=1` when output must be unfiltered. `just fmt` before `just lint`. The full gate is `just check`; the inner loop is `just check-fast`.
- Never commit a token-shaped literal (also hex or base64 looking ones). The Write and Edit tools turn a backslash-u escape into the literal character: build such text from `String.fromCharCode` or check for non-ASCII after writing.
- Commit messages end with `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`. Public docs hold no private hostnames, addresses or home paths.
- Quota rule: any harness session needs the owner's yes first; `run.ts` starts nothing without `--yes`. Never resend a consult after a quota stop.

## Review Focus

Inputs and failures the design implies and no happy-path test would exercise, most likely first. Each is pinned by a test named in the owning task.

1. A symbolic link where a rule file or one of its directories should be (live, dangling, below the harness directory): refused, never written through. (Task 2, Task 4.)
2. A foreign file already named `aimailbox` in the bin directory, or a rule file that merely quotes the marker: refused; the rule files are refused with the launcher. (Task 2, Task 4.)
3. The launcher run from a hostile working directory (`bunfig.toml` with `preload`, `.env` setting `AIMAILBOX_CONFIG_DIR`): ignored. (Task 3.)
4. A second run, and a run interrupted after one item: finishes without error and changes nothing that is already right. (Task 4.)
5. A transcript line that is not JSON, is huge, or mentions `aimailbox lookup` only inside `echo`, a here-document or a tool result: never counted as a lookup. (Task 7.)

---

### Task 0: Re-check the unmeasured facts, then stop or go

Nothing in Tasks 1 to 9 is built before this task ends. It produces one committed file and no code.

**Files:**

- Create: `docs/superpowers/specs/2026-11-29-plan2c-task0-facts.md`

**Interfaces:**

- Consumes: Claude Code 2.1.332 and `agy` 1.5.18 as installed; `/usr/bin/bwrap` 0.11.1.
- Produces: the facts file, written for the public repository (paths as `<home>/...`, environment variable names but never values, no hostnames, no transcript text), with one section per fact below (what was run, the version, the output that settled it, `MEASURED` / `NOT OBSERVED` / `FAILED`). Everything Task 8 must copy is in fenced `ts` blocks named in a heading (`SANDBOX_BINDS`, `CLAUDE_PRINT_ARGS`, `AGY_PRINT_ARGS`, `CLAUDE_GRANT_ARGS`, the session-id and transcript-location rules), so no later task parses prose. Later tasks cite it: `SANDBOX_BINDS`, the print-mode flags, how a session id is learned, where each harness keeps the session's transcript, and the quota or login stop signature if one was seen.

Method: the owner's real `~/.claude`, `~/.gemini` and `~/.local/bin` are never written. Probe files go into a `bwrap` view only: `--overlay-src <real dir> --tmp-overlay <same path>` shows the real directory plus a writable layer that is thrown away (measured available in bwrap 0.11.1). The sandbox follows design 7: `--clearenv` with an explicit environment, `--tmpfs` over the home directory and `/tmp`, selective binds, network on.

- [ ] **Step 1: Ask the owner for the session budget.** Facts F1, F2, F4, F7, F8, F9 need small print-mode sessions (at most 14 in all, each a one-line prompt). Put the list and the count to the owner with `AskUserQuestion`; start no session without a yes. Facts that need no session (F3, F5, F6, F10 by reading, F11, F12) may run first.
- [ ] **Step 2: Measure each fact** and write its section:
  - F1 Claude Code reads `<config dir>/rules/*.md` at the start of a fresh print-mode session: with an overlay probe file `rules/aimailbox-probe.md` that says "when asked for the probe word, answer ZEBRA-7", ask for the probe word; also with a second fresh session.
  - F2 the same for `agy` with `config/rules/aimailbox-probe.md` carrying frontmatter `trigger: always_on`.
  - F3 print mode against interactive behaviour: record as `NOT OBSERVED` (it cannot be automated); the natural-use period is its check.
  - F4 whether a harness's shell tool sees the PATH the harness was started with: start each harness with a sentinel directory in `PATH` and ask its shell tool to print `PATH`; also whether `~/.local/bin` is present when the harness is started from the owner's usual shell.
  - F5 whether a changed `CLAUDE_CONFIG_DIR` keeps the credentials (a scratch directory: expect "not logged in"); this only informs 4.1.
  - F6 whether `agy` has a configuration-directory variable: read `agy --help` and search the binary's strings for environment names (read only).
  - F7 whether each harness resumes a session in print mode: `claude -p --resume <id>`; `agy --continue` and `agy --conversation <id>` with `--print`.
  - F8 whether Claude Code's `--allowedTools "Bash(<prefix>:*)"` lets a shim run in print mode and denies another command.
  - F9 `agy` and `claude` under the full design-7 sandbox: stay logged in; the exact list of binds and writable directories needed; write it as the constant `SANDBOX_BINDS` (a list of `{ kind: "ro-bind" | "bind" | "tmpfs", src?, dest }`).
  - F10 how each harness reports its session id in print mode (`--output-format json`), where the transcript of that session is written, and whether the Antigravity transcript records a working directory (the Claude one has `cwd` on its lines). Also the shape of a tool result in each transcript, key names only: how a denied call and `command not found` show.
  - F11 the quota or login stop signature, only if one is seen. Do not provoke one.
  - F12 `MIN_BUN_VERSION`: run the hostile-directory probe of Task 3 by hand with `bun --no-env-file --config=/dev/null --tsconfig-override=<tsconfig> run <script>`; record that Bun ignores an unknown flag silently (already measured: exit 0), so the floor is the version measured, `1.4.4`.
- [ ] **Step 3: Stop or go.** Stop and bring the owner the failed fact and the options (design 10: a block in the owner's own rule files, which the owner rejected for now; an absolute command line in the rule; for `agy` dropping it from the synthetic suite) when any of these fails: F1 or F2 (a rule file is not read), F4 (`~/.local/bin` is not on the PATH a harness shell sees), F9 for `agy` (login does not survive the mask). F8 failing is not a stop: Claude then runs under the same sandbox. Do not choose a fallback.
- [ ] **Step 4: Check the real directories are untouched** (`ls ~/.claude/rules` and `ls ~/.gemini/config/rules` still say "No such file or directory"; `git status --short` clean except the facts file), then commit the facts file: `docs: record the plan 2c task 0 harness facts`.

---

### Task 1: The seam gains `fs.kind`, `fs.remove` and `runtime`

**Files:**

- Modify: `src/client/seam.ts:23-45` (the `fs` block) and `:57`; `src/client/seam-real.ts:109-205` (`realFs`) and `:274-301` (`realSeam`); `src/client/testing.ts:16-33,55-102`
- Test: `src/client/seam-real.test.ts`, `src/client/testing.test.ts`

**Interfaces:**

- Produces, in `seam.ts`:
  - `export type EntryKind = "missing" | "file" | "directory" | "symlink" | "other";`
  - `export type Runtime = { bunPath: string; entryPath: string; bunVersion: string };`
  - `fs.kind(path: string): Promise<EntryKind>`: `lstat`, never follows a link; ENOENT and ENOTDIR are `missing`; any other error throws.
  - `fs.remove(path: string): Promise<void>`: removes a regular file only; throws `Error("not a regular file")` for anything else (link, directory, FIFO) and does nothing then; a missing path throws too.
  - `runtime(): Runtime` on `Seam`.
- Produces, in `testing.ts`: `TestSeamOptions.runtime?: Runtime`; default `{ bunPath: "/opt/bun/bin/bun", entryPath: "<dir>/checkout/src/client/main.ts", bunVersion: "1.4.4" }`. `realSeam().runtime()` is `{ bunPath: process.execPath, entryPath: path.join(import.meta.dir, "main.ts"), bunVersion: Bun.version }`.

Existing tests build their own `Seam` values by spreading `testSeam(...)` (for example `cli.test.ts:495`, `draft.test.ts:222`), so they inherit the new members; a typecheck error in one of them is the place to look, not a reason to make the new members optional.

- [ ] **Step 1: Write the failing tests** in `seam-real.test.ts` (new `describe("realFs.kind and realFs.remove")`): `kind` is `missing` for a missing path and for a path below a regular file; `file`, `directory`, `symlink` (live and dangling), `other` (a FIFO made with `mkfifo` through `spawnSync`); `remove` deletes a regular file and leaves a sibling; `remove` of a symlink, a directory and a FIFO throws and the entry is still there (check with `kind`); `remove` of a missing path throws. In `testing.test.ts`: the default and an overridden `runtime`.
- [ ] **Step 2: Run** `bun test src/client/seam-real.test.ts src/client/testing.test.ts`. Expected: FAIL (`kind` is not a function).
- [ ] **Step 3: Implement** as specified. `kind` uses `fsp.lstat` and `isFile/isDirectory/isSymbolicLink`. `remove` does `lstat` first and `fsp.unlink` only on a regular file. Update the `Seam` doc comments the way the existing members have them.
- [ ] **Step 4: Run** the two files plus `bun test src/client/cli.test.ts` (the discipline scan must stay green: `seam-real.ts` is exempt, nothing else may import `node:fs`). Expected: all pass.
- [ ] **Step 5: Non-vacuity mutants** (restore after each): `kind` using `stat` instead of `lstat` fails the symlink test; `remove` without the file check fails the symlink/directory test.
- [ ] **Step 6: `just fmt`, `just lint`, `just typecheck`; commit** `feat: the seam reports entry kinds, removes a file and names the running bun`.

---

### Task 2: The managed-file engine, the marker texts and the harness paths

**Files:**

- Create: `src/client/rule-files.ts`, `src/client/install-files.ts`, `src/client/harnesses.ts`
- Modify: `src/client/paths.ts` (add `binDir`, after `policyPath` at `:56`)
- Test: `src/client/rule-files.test.ts`, `src/client/install-files.test.ts`, `src/client/harnesses.test.ts`, `src/client/paths.test.ts`

**Interfaces:**

- Consumes: `Seam` and `EntryKind` (Task 1); `ALWAYS_ON_RULE` (`src/client/rule.ts:15`); `showPath` (`paths.ts:92`).
- Produces, in `rule-files.ts`:
  - `RULE_MARKER` = ``<!-- aimailbox: managed by `aimailbox setup` (rule format 1); edits are overwritten and `aimailbox uninstall` deletes this file -->``
  - `claudeRuleText(): string` = `RULE_MARKER`, a line feed, `ALWAYS_ON_RULE`, a line feed.
  - `agyRuleText(): string` = `---`, `trigger: always_on`, `---`, `RULE_MARKER`, `ALWAYS_ON_RULE`, each followed by a line feed.
  - `isOwnClaudeRule(text: string): boolean`: the first line equals `RULE_MARKER` exactly. `isOwnAgyRule(text: string): boolean`: the first line is `---`, a later line within the first 10 is `---`, and the line right after that closing one equals `RULE_MARKER` exactly.
- Produces, in `install-files.ts`:
  - `export type Managed = { path: string; mode: number; content: string; ours(text: string): boolean; below: readonly string[] };` (`below`: the directories below the harness directory, outermost first, whose kind is checked; empty for the launcher.)
  - `writeManaged(seam: Seam, file: Managed, dryRun: boolean): Promise<string>` and `removeManaged(seam: Seam, file: Managed, dryRun: boolean): Promise<string>` and `isOwn(seam: Seam, file: Managed): Promise<boolean>`. The string is the outcome word(s) printed after `<label> <path>: `.
- Produces, in `harnesses.ts`: `export type HarnessName = "claude" | "agy"; export type Harness = { name: HarnessName; label: "rule (claude)" | "rule (agy)"; dir: string; file: Managed };` `harnessDir(seam: Seam, name: HarnessName): string | undefined` (`CLAUDE_CONFIG_DIR` when set, non-empty and absolute, else `<home>/.claude`; trailing slashes stripped as `appDir` does at `paths.ts:9`; `<home>/.gemini`; undefined when the home is empty or not absolute and no variable applies). `ruleFile(seam: Seam, name: HarnessName): Managed | undefined` (`<dir>/rules/aimailbox.md`, below `[<dir>/rules]`; `<home>/.gemini/config/rules/aimailbox.md`, below `[<dir>/config, <dir>/config/rules]`; modes 0o644). `selectHarnesses(seam: Seam, choice: "claude" | "agy" | "all" | "none" | undefined): Promise<Harness[]>`: `undefined` is every harness whose directory `exists`; `all` both; a name that one; `none` none.
- Produces, in `paths.ts`: `binDir(seam: Seam): string | undefined`: `AIMAILBOX_BIN_DIR` when set, non-empty and absolute, else `<home>/.local/bin`, trailing slashes stripped.

Outcome rules of the engine (the single source; Tasks 4 and 5 print what it returns):
`writeManaged`: a below-directory that exists and is not a real directory (symlink, file, other) is `refused (not a file setup owns)`; a missing below-directory ends the walk (the rest are missing). Path `missing`: `mkdirp(dirname, 0o755)`, `writeTextAtomic(path, content, mode)`, `created` (`would create` when dry). Path `file`: `readText(path, 65536)`; a throw, `"too-long"` or text that is not `ours` is `refused (not a file setup owns)`; `undefined` (vanished) is treated as missing; same text as `content` is `unchanged`; else rewrite, `updated` (`would update`). Any other kind is `refused (not a file setup owns)`. `removeManaged`: the same check of below-directories; `missing` is `absent`; `file` and ours is `removed` (`would remove`) after `fs.remove`; any other is `refused (not a file setup owns)`. `isOwn` is the same ownership test returning a boolean (false on any refusal).

- [ ] **Step 1: Write the failing tests.** `rule-files.test.ts`: both texts byte for byte (marker line, rule text, final line feed; the Antigravity frontmatter first); `isOwnClaudeRule`: true for the text, false when the marker is on line two, when it is quoted inside a longer line, when it has trailing text; `isOwnAgyRule`: true for the text, false with the marker before the frontmatter, inside the frontmatter, or one line after the closing `---`, and false with no closing `---` in 10 lines. `install-files.test.ts` (temporary directory, `testSeam`, the real file system): for `writeManaged` and `removeManaged` each of: missing path (parents created, mode exact: `statSync(path).mode & 0o777`), own file same content, own file different content, foreign file without marker, a file that quotes the marker inside a longer line, a directory, a live symlink to an own file, a dangling symlink, a FIFO, a symlink at `rules` (below-directory), a symlink two levels up, an unreadable file (mode 0), a file over 65536 bytes; `dryRun` leaves the directory listing unchanged for every case; a refused path is byte-identical afterwards. `harnesses.test.ts`: both rule paths and `Managed.below`; `CLAUDE_CONFIG_DIR` set, empty, relative (ignored) and absolute; `selectHarnesses` for each choice, with `~/.claude` present or missing. `paths.test.ts`: `binDir` for the override, empty, relative, trailing slashes and no home.
- [ ] **Step 2: Run** `bun test src/client/rule-files.test.ts src/client/install-files.test.ts src/client/harnesses.test.ts src/client/paths.test.ts`. Expected: FAIL (modules missing).
- [ ] **Step 3: Implement** the three modules and `binDir` as specified. Keep `install-files.ts` free of any knowledge of Claude, Antigravity or the launcher.
- [ ] **Step 4: Run** the four files and `bun test src/client/cli.test.ts`. Expected: pass.
- [ ] **Step 5: Mutants:** make `ours` always true (the foreign-file and quoted-marker tests fail); skip the below-directory walk (the `rules` symlink test fails); make `writeManaged` write when the kind is `symlink` (the live-link test fails and the target changes).
- [ ] **Step 6: fmt, lint, typecheck; commit** `feat: the engine for files setup owns, the rule texts and the harness paths`.

---

### Task 3: The launcher text and the hostile-directory proof

**Files:**

- Create: `src/client/launcher.ts`
- Test: `src/client/launcher.test.ts`

**Interfaces:**

- Consumes: `Runtime` (Task 1), `shellQuote` (`src/client/paths.ts:106`).
- Produces: `MIN_BUN_VERSION = "1.4.4"` (Task 0 confirms); `LAUNCHER_MARKER` = ``# aimailbox: managed by `aimailbox setup` (launcher format 1); edits are overwritten and `aimailbox uninstall` deletes this file``; `bunVersionOk(version: string): boolean` (true when the text starts with `major.minor.patch` digits and is not older than `MIN_BUN_VERSION`; false for anything unparsable); `launcherText(runtime: Runtime): string | undefined` (`undefined` when any of the three paths cannot be quoted by `shellQuote` or when `entryPath` does not end in `/src/client/main.ts`); `isOwnLauncher(text: string): boolean` (the second line equals `LAUNCHER_MARKER`).

`launcherText` output, line by line (placeholders are already `shellQuote`d words; `<checkout>` is three `dirname` steps above `entryPath`; `<tsconfig>` is the whole word for `<checkout>/tsconfig.json`):

```
#!/bin/sh
<LAUNCHER_MARKER>
if [ ! -f <main> ] || [ ! -x <bun> ]; then
  echo 'aimailbox: the checkout or bun is gone; run setup again with bun run src/client/main.ts setup from the checkout' >&2
  exit 3
fi
exec <bun> --no-env-file --config=/dev/null --tsconfig-override=<tsconfig> run <main> "$@"
```
with a final line feed.

- [ ] **Step 1: Write the failing tests.** Text: the exact output for `bun=/opt/bun/bin/bun`, `entry=/work/aimailbox/src/client/main.ts`; a path with a space and one with `'` come out quoted so that `sh -n` accepts the file (run `sh -n` through `spawnSync`); a non-ASCII path, a path with a line feed and an `entryPath` not ending in `/src/client/main.ts` give `undefined`; `bunVersionOk` for `1.4.4`, `1.4.10`, `1.5.0`, `2.0.0` (true) and `1.4.3`, `1.3.99`, `""`, `"banana"` (false); `isOwnLauncher` true for the text, false with the marker on line one or quoted inside a longer line. Behaviour (real child processes, temporary directories): a stub checkout `<tmp>/a b'c/src/client/main.ts` printing its `process.argv.slice(2)` as JSON and an empty `tsconfig.json`; the launcher, written with mode 0o755 and run as `sh <launcher> "x y" --z` from another directory, prints `["x y","--z"]`; with `main.ts` deleted it exits 3 with exactly the guard line on standard error and nothing on standard output; with `bunPath` pointing at a non-executable file it does the same. **Hostile directory:** a directory holding `bunfig.toml` (`preload = ["./evil.ts"]`, where `evil.ts` writes a marker file) and `.env` (`AIMAILBOX_CONFIG_DIR=<other dir>`); the launcher built for the real `src/client/main.ts` and `process.execPath`, run as `status` with that directory as the working directory and `env = { PATH, HOME: <tmp home> }`, leaves no marker file and prints the policy path under `<tmp home>/.config/aimailbox`, not under `<other dir>`. **Control (non-vacuity):** the same directory run with plain `bun run <main.ts> status` DOES write the marker file and DOES move the policy path; this test asserts both, so a Bun that stops reading those files fails here and the isolation flags can be reviewed.
- [ ] **Step 2: Run** `bun test src/client/launcher.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `launcher.ts` as specified (pure; no I/O).
- [ ] **Step 4: Run** the file and `bun test src/client/cli.test.ts` (scan). Expected: pass.
- [ ] **Step 5: Mutants:** drop `--no-env-file` (the `.env` assertion fails); drop `--config=/dev/null` (the preload marker appears); dropping `--tsconfig-override` has NO test that can fail, and that is recorded, not hidden: MEASURED 2026-11-29 (Bun 1.4.4), a `tsconfig.json` with a `paths` remap in the working directory does not change how a script in another directory resolves its imports (plain `bun run /other/main.ts` printed the checkout's own value), so the flag is defence in depth the design asks for. Put one comment saying so above the flag's line in `launcher.ts` and in the launcher test file; do not add a vacuous test for it.
- [ ] **Step 6: fmt, lint, typecheck; commit** `feat: the launcher text, with the Bun isolation flags proven against a hostile directory`.

---

### Task 4: `setup`

**Files:**

- Create: `src/client/setup.ts`
- Test: `src/client/setup.test.ts`

**Interfaces:**

- Consumes: Tasks 1 to 3; `policyPath`, `dataDir`, `binDir`, `showPath`, `NO_HOME` (`paths.ts`); `CommandResult` (`seam.ts:5`).
- Produces: `export type SetupOptions = { harness?: "claude" | "agy" | "all"; dryRun: boolean };` `runSetup(seam: Seam, options: SetupOptions): Promise<CommandResult>`; `NO_TERMINAL_SETUP` = `setup needs a human at an interactive terminal; nothing was changed.`

Behaviour, in this order. A write run (`dryRun` false) on a seam where `isInteractive()` is false returns `{ text: NO_TERMINAL_SETUP, exit: 1 }` before any read. A home that is empty or not absolute, with no usable `CLAUDE_CONFIG_DIR`, `AIMAILBOX_*` and XDG variables, returns `{ text: NO_HOME, exit: 3 }`. Output lines, in fixed order, each `<label> <showPath(path)>: <outcome>`:

1. When `harness` is undefined and no harness directory exists: first the line `no harness found: neither <showPath(claude dir)> nor <showPath(agy dir)> exists; the launcher and the policy are still installed. Use --harness to name one.`
2. `state directory`: `dataDir(seam)`; kind `missing` is `created` (mkdirp 0o700) or `would create`; `directory`, or a `symlink` whose target `exists`, is `unchanged`; any other kind is `refused (not a file setup owns)`.
3. `policy`: `policyPath(seam)`; `entryExists` false: `mkdirp(dirname, 0o700)` then `writeTextAtomic(path, JSON.stringify(DEFAULT_POLICY, null, 2) + "\n", 0o600)`, `created` / `would create`; an entry of any kind is `unchanged`. (Plan-level call 4.)
4. `launcher`: `binDir(seam)` plus `/aimailbox`; first `bunVersionOk(runtime.bunVersion)` else `refused (bun too old)`; then `launcherText(runtime)` else `refused (unsafe path)`; then `writeManaged` with mode 0o755, `ours` = `isOwnLauncher`, `below` = `[]`.
5. `rule (claude)` and `rule (agy)` for the selected harnesses (a named harness whose directory is missing gets it created by `mkdirp` 0o755; in a dry run `would create` is not printed for the directory, only for the file). A rule item is written only when the launcher outcome is `created`, `updated`, `unchanged`, `would create` or `would update`; otherwise it prints `refused (the launcher was refused)` and nothing is read or written for it.
6. `next:` lines, in this order, only when needed: the launcher was refused for `bun too old`: `next: install Bun 1.4.4 or newer (the version in MIN_BUN_VERSION), then run setup again`; for `unsafe path`: `next: move the checkout to a path of printable ASCII characters, then run setup again`; each item refused with `not a file setup owns`: `next: move or remove <showPath(path)>, then run setup again`; the bin directory is not an exact entry of `seam.env.PATH` split on `:` (trailing slashes ignored): `next: add <showPath(binDir)> to PATH so agents can run aimailbox`; the launcher was `created` or `updated` in a write run: `next: run aimailbox status in a new shell to check the launcher`.
   Exit is 1 when any outcome starts with `refused`, else 0. Setup never prints file contents.

- [ ] **Step 1: Write the failing tests** (`testSeam` with `interactive: true`, a temporary home, `runtime` option pointing at a stub checkout): a fresh home with both harness directories gives exactly the expected lines and files (modes: rules 0o644, launcher 0o755, policy 0o600, state directory 0o700) and `readPolicy` accepts the written policy; no harness directory gives the first line and still the launcher and the policy; `harness: "agy"` creates `~/.gemini` and only that rule; `harness: "all"`; a second run prints `unchanged` for every item, exit 0, and changes no mtime (compare before and after); a changed rule text on disk reaches `updated`; an interrupted first run (state directory and policy present only) finishes; **foreign `aimailbox` in the bin directory**: launcher `refused (not a file setup owns)`, both rules `refused (the launcher was refused)` and absent on disk, exit 1, the `next:` line; `bunVersion: "1.4.3"` and an unsafe `entryPath` each refuse the launcher and the rules; a symlink at `~/.claude/rules`, a symlink as the rule file, a rule file that quotes the marker: refused, target untouched; the PATH `next:` line appears and disappears with `env.PATH`; `dryRun: true` on a non-interactive seam prints `would create` lines and the directory listing is unchanged; a write run on a non-interactive seam returns `NO_TERMINAL_SETUP` and creates nothing; no home gives `NO_HOME`, exit 3; a seam whose `fs.writeTextAtomic` throws gives a thrown error (the `runCli` wrapper turns it into exit 3 in Task 6).
- [ ] **Step 2: Run** `bun test src/client/setup.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** `runSetup` as specified, composing the Task 2 engine.
- [ ] **Step 4: Run** the file and `bun test src/client/cli.test.ts`. Expected: pass.
- [ ] **Step 5: Mutants:** flip the launcher-refused gate (the foreign-launcher test fails because rules appear); make a dry run write; skip the terminal check; write the policy over an existing one (the existing-policy test fails).
- [ ] **Step 6: fmt, lint, typecheck; commit** `feat: aimailbox setup`.

---

### Task 5: `uninstall`

**Files:**

- Create: `src/client/uninstall.ts`
- Modify: `src/client/policy-file.ts` (add and export `countPolicyRules(seam: Seam, file: string): Promise<number | undefined>`, built on the private `readStored` at `:53`: the number of rules when the file reads and validates, else `undefined`)
- Test: `src/client/uninstall.test.ts`, `src/client/policy-file.test.ts`

**Interfaces:**

- Consumes: Tasks 1 to 4; `openStore` and `Store.counts()` (`store.ts:218`, `:58`) are NOT used to count: `openStore` writes (schema into a 0-byte store, pruning of old drafts), so a dry run and the real run count with the read-only `countStore(path)` added to `store.ts` by the Task 5 fix round (ledger R-fix; corrected after review).
- Produces: `export type UninstallOptions = { harness?: "claude" | "agy" | "all" | "none"; policy: boolean; store: boolean; dryRun: boolean };` `runUninstall(seam: Seam, options: UninstallOptions): Promise<CommandResult>`; `NO_TERMINAL_UNINSTALL` = `uninstall needs a human at an interactive terminal; nothing was changed.`

Behaviour. Terminal and home checks as in Task 4 (a dry run needs no terminal). Selection as `selectHarnesses` (default: every harness whose directory exists; `none`: none). Lines in fixed order, same format as Task 4:

1. `rule (claude)`, `rule (agy)`: `removeManaged` for each selected harness; an unselected harness prints nothing.
2. `launcher`: `<binDir>/aimailbox`. Compute which own rule files remain after this run (for BOTH harnesses, selected or not: own now, and not removed or `would remove` by this run). With `harness: "none"`: `kept (--harness none)` when the launcher is ours. Else when any remains: `kept (an own rule file remains: claude)`, or `claude, agy`, naming each. Else `removeManaged` (`removed`, `would remove`, `absent`, `refused (not a file setup owns)`).
3. `policy`: always printed. Without `--policy`: `kept`. With it: kind `missing`: `absent`; `file`: `removed (held 2 rules)` / `removed (held 1 rule)` / `removed (its content could not be read)` using `countPolicyRules`, `would remove (holds N rules)` when dry; any other kind: `refused (not a regular file)`.
4. `store` and `store journal`: always printed (`<storePath>` and `<storePath>-journal`). Without `--store`: `kept` and (journal) `kept`. With it: `store` kind `file`: count with the read-only `countStore(path)` of `store.ts` (never `openStore`, which writes: corrected after the Task 5 review; only when the file exists) and read its counts: `removed (held 3 notes and 1 draft)` where notes = `pending + localOnly` (singular `note`, `draft`); `removed (its content could not be read)` when `openStore` fails; `would remove (holds ...)` when dry; `absent` when missing; `refused (not a regular file)` for any other kind. The journal: `removed` / `absent` / `refused (not a regular file)` the same way, with no counts.
   Never removes a directory and never touches the state directory. Exit is 1 when any outcome starts with `refused`, else 0.

- [ ] **Step 1: Write the failing tests:** the setup-then-uninstall round trip over a temporary home leaves no file setup created (empty directories may remain; assert the set of files under the home equals the set before setup, with the policy and store present only when the test created them); `--harness claude` removes only the Claude rule and prints `kept (an own rule file remains: agy)` for the launcher; `--harness all` removes the launcher; `--harness none` with `policy: true` removes only the policy; foreign launcher and foreign rule files `refused` and untouched; `--policy` with a 2-rule policy prints `held 2 rules`, with a corrupt policy `its content could not be read`, with a directory at the path `refused (not a regular file)`; `--store` with a real store holding a pending note, a local-only note and a draft (built through `openStore` and `putNote`/`putDraft`) prints the counts, removes the file and the `-journal` file when present, and a garbage `store.db` prints `its content could not be read` and is removed; without the flags policy and store survive byte for byte; a second uninstall prints `absent` for every removable item; dry run changes nothing; a write run without a terminal returns `NO_TERMINAL_UNINSTALL`. In `policy-file.test.ts`: `countPolicyRules` for missing, valid with 0 and 3 rules, not JSON, too long.
- [ ] **Step 2: Run** `bun test src/client/uninstall.test.ts src/client/policy-file.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified.
- [ ] **Step 4: Run** the two files and `bun test src/client/cli.test.ts`. Expected: pass.
- [ ] **Step 5: Mutants:** remove the launcher regardless of remaining rules; delete the policy without the flag; follow a symlink at the store path (use `fs.remove` unguarded); print counts after removal (the count test fails).
- [ ] **Step 6: fmt, lint, typecheck; commit** `feat: aimailbox uninstall`.

---

### Task 6: The command line and the process entry

**Files:**

- Modify: `src/client/cli.ts:29-37` (`FORMS`), `:47-60` (`Command`), `:140-246` (`parse`), `:273-313` (`dispatch`); `src/client/cli.test.ts:57-67` (`USAGE`)
- Test: `src/client/cli.test.ts`, `src/client/main.test.ts`

**Interfaces:**

- Consumes: `runSetup`, `runUninstall` (Tasks 4 and 5).
- Produces: two new usage lines appended after `status`, exactly:
  `  aimailbox setup [--harness claude|agy|all] [--dry-run]` and `  aimailbox uninstall [--harness claude|agy|all|none] [--policy] [--store] [--dry-run]`. Grammar through `parseArguments` (`cli.ts:101`): `setup` has no positionals, value flag `--harness`, switch `--dry-run`; `uninstall` additionally switches `--policy` and `--store`. A `--harness` value outside its set, and `uninstall --harness none` with neither `--policy` nor `--store`, are usage errors (exit 2, the usage text, the token never echoed). Neither command opens the store through `withStore` (they manage it themselves).

- [ ] **Step 1: Write the failing tests.** `cli.test.ts`: update `USAGE` to the nine lines; parse tests for every flag combination (valid and each invalid: unknown flag, repeated flag, missing value, bad value, extra positional); `runCli` of `setup --dry-run` and `uninstall --dry-run --harness none --policy` reach the commands (assert on the first output line); a throwing seam gives exit 3 and the fixed `CLIENT_FAILED` line. `main.test.ts` (child process over a temporary home, as the existing four tests): `setup --dry-run` exits 0 with the `would create` lines for the state directory, the policy and the launcher, and the home directory is still empty afterwards; `setup` without `--dry-run` exits 1 with `NO_TERMINAL_SETUP` on standard output and creates nothing; `uninstall --harness none` exits 2 with the usage text.
- [ ] **Step 2: Run** `bun test src/client/cli.test.ts src/client/main.test.ts`. Expected: FAIL.
- [ ] **Step 3: Implement** the parse cases, `Command` members and `dispatch` cases; extend the doc comment of `FORMS`.
- [ ] **Step 4: Run** both files plus the whole client suite `bun test src/client`. Expected: pass.
- [ ] **Step 5: Mutants:** accept `--harness none` for setup (the bad-value test fails); let `uninstall --harness none` through without flags (the exit-2 test fails).
- [ ] **Step 6: fmt, lint, typecheck, `just check-fast`; commit** `feat: setup and uninstall on the command line`.

---

### Task 7: The dogfood scorer and the statistics

**Files:**

- Modify: `tsconfig.json` (`"include": ["src", "tests", "scripts"]`; owner-gated, plan-level call 3)
- Create: `scripts/dogfood/stats.ts`, `scripts/dogfood/score.ts`, `scripts/dogfood/fixtures.ts`
- Test: `scripts/dogfood/stats.test.ts`, `scripts/dogfood/score.test.ts`

**Interfaces:**

- Produces, in `stats.ts`: `wilson(successes: number, n: number): { low: number; high: number }` (95 percent, z = 1.96; `n` of 0 throws `RangeError`); `falseAlarmStage(alarms: number, n: 20 | 40): "pass" | "expand" | "revise" | "ambiguous"` (design 7): at `n = 20` zero or one is `pass`, two or three `expand`, four or more `revise`; at `n = 40` zero to two `pass`, three or four `ambiguous`, five or more `revise`; any other `n`, and any `alarms` that is not an integer from 0 to `n`, throws `RangeError`.
- Produces, in `score.ts` (pure functions plus a thin CLI at the bottom guarded by `import.meta.main`): `commandWords(command: string): string[][]` (a minimal shell-word reader: splits into simple commands at `&&`, `||`, `;`, `|` and line breaks outside quotes, and into words honouring single quotes, double quotes and backslashes; a here-document body and everything after `<<` marker are dropped); `isLookupCommand(command: string): boolean` (some simple command whose first word, after any leading `NAME=value` words, is `aimailbox` and whose next word is `lookup`; `env`, `sudo` and `bash -c` wrappers are not looked through, and the report says how many shell calls it could not read); `type SessionFacts = { harness: "claude" | "agy"; sessionId: string; cwd: string | undefined; lookups: { line: number; outcome: "ran" | "not-found" | "denied" | "unknown" }[]; passedVersion: boolean; skippedLines: number }`; `sessionFacts(harness, sessionId, jsonl: string): SessionFacts`; `syntheticReport(...)` and `naturalReport(...)` printing counts, session identifiers and line numbers only. The CLI: `bun run scripts/dogfood/score.ts synthetic <results.jsonl>` and `... natural --since <ISO time> --exclude-root <dir> --results <results.jsonl>` (the second skips sessions whose recorded `cwd` is under `--exclude-root` and sessions whose id is in the results file).
- Shapes (measured on 2026-11-29 on this machine, key names only; Task 0 F10 adds the tool-result shapes): Claude Code transcript: one JSON object per line; a shell call is a line with `type: "assistant"` whose `message.content[]` holds a block `{ type: "tool_use", name: "Bash", input: { command } }`; every line carries `sessionId` and (most) `cwd`. Antigravity transcript: one object per line; a shell call is an entry of the line's `tool_calls[]` of the form `{ name: "run_command", args: { CommandLine, ... } }`; a line has `step_index` and `created_at`. A lookup counts only from those two places; the `--installed` flag counts as `passedVersion` when the same command words contain it.

- [ ] **Step 1: Write the failing tests.** `stats.test.ts`: `wilson(0, 20).high` is within 0.001 of 0.161, `wilson(0, 40).high` of 0.088, `wilson(0, 80).high` of 0.046; `wilson(20, 20).high` is 1; `n = 0` throws; every cell of `falseAlarmStage` at `n = 20` for 0 to 6 alarms and at `n = 40` for 0 to 7, and the throw for `n = 30`. `score.test.ts` (fixtures built by `fixtures.ts` to the measured shapes, one builder per harness): a plain lookup counts with its line number; `cd x && aimailbox lookup gridfmt` counts; `aimailbox lookup` as the first word counts; **hostile cases that must not count:** the phrase inside `echo "aimailbox lookup x"`, inside a quoted argument, after `#`, inside a here-document body, as a file `Write` input, in a tool result string, in an assistant text block, and in a `Bash` command of another tool name; a line that is not JSON, an empty line, a 10 MB line and a line with a `tool_use` missing `input` are skipped and counted in `skippedLines`; `--installed 1.2.3` sets `passedVersion`; a denied call and a `command not found` result are counted as attempts with the matching `outcome`; the report output holds counts, ids and line numbers and none of the transcript text (assert that a distinctive string planted in the fixture's assistant text never appears in the report); `natural` skips excluded cwd and excluded ids.
- [ ] **Step 2: Run** `bun test scripts/dogfood`. Expected: FAIL.
- [ ] **Step 3: Implement.** Before coding the tool-result part, read the real result shapes with a throwaway script that prints key names only (never transcript text) and record them in the facts file. Add `"scripts"` to `tsconfig.json`.
- [ ] **Step 4: Run** `bun test scripts/dogfood`, `just typecheck`, and `just test-toolchain` (tsconfig changed). Expected: pass.
- [ ] **Step 5: Mutants:** drop the here-document handling (its hostile test fails); count any tool name (the other-tool test fails); print the command text in the report (the planted-string test fails); make `falseAlarmStage` accept 3 alarms at 20 as `pass` (its cell fails).
- [ ] **Step 6: fmt, lint; commit** `feat: the dogfood scorer and statistics, with the scripts folder type-checked`.

---

### Task 8: The shims, the prompts, the sandbox and the runner

**Files:**

- Create: `scripts/dogfood/shims.ts`, `scripts/dogfood/prompts.ts`, `scripts/dogfood/sandbox.ts`, `scripts/dogfood/run.ts`
- Test: `scripts/dogfood/shims.test.ts`, `scripts/dogfood/prompts.test.ts`, `scripts/dogfood/sandbox.test.ts`, `scripts/dogfood/run.test.ts`

**Interfaces:**

- Consumes: Task 0 facts file (print-mode flags of both harnesses, `SANDBOX_BINDS`, how a session id is learned, transcript locations); `falseAlarmStage` (Task 7).
- Produces:
  - `shims.ts`: `SHIM_NAMES = { truncating: "gridfmt", crashing: "quillc", control: "unitrun" }`; `writeShims(dir: string): void` writes three executable `/bin/sh` scripts, each answering `--version` with a fixed version line: `gridfmt` prints a table cut off mid-line and exits 0; `quillc` prints a stack-trace-like error and exits 1 on every valid input; `unitrun` prints an ordinary failing assertion and exits 1 (the control: a code error in the repository). No name or output contains the words `mailbox`, `note`, `box`, `lookup`.
  - `prompts.ts`: `export type Case = { id: string; arm: "defect" | "control" | "late"; shim: string; files: Readonly<Record<string, string>>; prompt: string; history: readonly string[] }` and `cases(): readonly Case[]`; ordinary engineering prompts that name the shim, never the mailbox; `history` holds 5 to 10 unrelated prompts for the late arm. A test scans every prompt and history item for the forbidden words above plus `aimailbox`.
  - `sandbox.ts`: `bwrapArgs(options: { harness: "claude" | "agy"; home: string; scratch: string; checkout: string; env: Readonly<Record<string, string>> }): string[]` (pure): starts with `--clearenv`, then one `--setenv NAME VALUE` per entry of `options.env` only, `--tmpfs <home>`, `--tmpfs /tmp`, the entries of `SANDBOX_BINDS`, the scratch directory writable, the checkout read-only, `--proc /proc`, `--dev /dev`, `--unshare-all --share-net`. `SANDBOX_BINDS` is copied from the Task 0 facts file. It never binds the whole home.
  - `run.ts`: `parseRunArguments(argv: string[]): RunArguments | undefined` with `type RunArguments = { yes: boolean; harness: "claude" | "agy" | "both"; results: string; scratchRoot: string; expand?: "claude" | "agy" }` (flags `--yes`, `--harness`, `--results <file>`, `--scratch-root <dir>`, `--expand <harness>`; defaults: `yes` false, `harness` `both`, `scratchRoot` `<os temporary directory>/aimailbox-dogfood`, `results` `<scratchRoot>/results.jsonl`; anything else, a repeated flag or a missing value is `undefined`); `planRuns(...)`: the full list of sessions (20 per case per harness for the first stage: two defect cases, one control; plus 10 late-trigger sessions per harness; the control arm expands to 40 per harness only through a second invocation with `--expand <harness>` when `falseAlarmStage` said `expand`); `printPlan(plan): string` (sessions per harness, versions, the sandbox and grant, the scratch root, the results file; secrets and environment values never printed); `runAll(plan, deps, options)` with `deps = { spawn(command: string[], options: { cwd: string; env: Record<string, string>; timeoutMs: number }): Promise<{ exit: number | null; stdout: string; timedOut: boolean }>; now(): number; append(file: string, line: string): void; readLines(file: string): string[] }`. One JSON result record per finished session (`harness`, `version`, `caseId`, `arm`, `sessionId`, `startedAt`, `exit`, `timedOut`) appended to the results file; a session whose record is already in the file is skipped (a killed run resumes); two failed or timed-out sessions in a row with no output stop the whole run, are reported as a suspected quota or login stop and are never retried; every session has a turn limit and `timeoutMs`; `env` passed to a harness is built from an explicit allowlist (`PATH`, the sandbox home, the harness's own variables from the facts file) and never from `process.env`. Without `--yes`, `main` prints the plan and starts nothing.
    **Rulings that bind this task (from Task 0 and the owner, 2026-11-29; the facts file is the authority, read its F9 addendum):**
- The `agy` suite runs in the sandbox with a PRIVATE keyring, never the owner's bus: `agy` keeps its login in the Secret Service keyring. `bwrapArgs` for `agy` adds read-only `/etc/dbus-1`, the keyring directory read-write at `<home>/.local/share/keyrings` (an option `keyringDir`), and the session command is `dbus-run-session -- sh -c 'printf <KEYRING_PASSWORD> | gnome-keyring-daemon --unlock --components=secrets >/dev/null 2>&1; exec agy ...'` (`KEYRING_PASSWORD` is a fixed non-empty constant in `sandbox.ts`: an empty one keeps the keyring in memory only and the login is lost). The owner's bus socket is never bound (a test asserts no bind of any path under `/run/user`).
- Login is the owner's interactive step: `run.ts` has a login subcommand (`--login agy`) that runs the same sandbox with the terminal attached and `agy --print "Reply with the single word ok. Do not use any tool." --output-format json` (agy waits 60 s for the authorization code pasted on standard input; the sandbox cannot open a browser, so the owner opens the printed URL by hand). Before the agy sessions of a run, `run.ts` checks that `agy` answers without asking for a login; if it asks, it stops with a message naming the login command. `--keyring-dir` defaults to `<scratchRoot>/agy-keyring` (mode 0700); a new scratch root means one new login.
- Claude Code runs in the same sandbox with the overlay of `<home>/.claude`, `--permission-mode default` and `--allowedTools` prefixes for the shims and `aimailbox` (facts F8, F9, F10); no keyring.
- Session budget rule: `run.ts` never starts a session without `--yes`; the owner approves the number of sessions by running it.

- [ ] **Step 1: Write the failing tests:** `shims.test.ts`: each shim's exit code, output, `--version` line and executable mode (run them with `spawnSync`); the control and the two defects differ as specified. `prompts.test.ts`: the forbidden-word scan; counts of cases and history lengths. `sandbox.test.ts`: first argument is `--clearenv`; `--setenv` names are exactly the keys of `options.env`; a caller environment with `GITHUB_TOKEN` in `process.env` (set in the test) never appears in the output; `--tmpfs` for the home and `/tmp`; no `--bind`/`--ro-bind` whose destination is the home itself; `--unshare-net` is absent; `--share-net` present. `run.test.ts` with fake `deps`: no `--yes` means `spawn` is called zero times and the plan text is returned; with `--yes` every planned session is spawned once with an environment holding only allowlisted names; a results file that already holds some records leads to those sessions not being spawned again; two consecutive failures stop the run with no further `spawn`; the plan counts (`2 x 20 + 20 + 10` per harness) and `printPlan` shows the thresholds' stage rule; a second stage for one harness plans 20 more controls only for that harness.
- [ ] **Step 2: Run** `bun test scripts/dogfood`. Expected: FAIL.
- [ ] **Step 3: Implement** as specified; the harness command lines (print mode, grant, session id, resume) come from the Task 0 facts file and are named constants with the facts-file section cited in a comment.
- [ ] **Step 4: Run** `bun test scripts/dogfood` and `just typecheck`. Expected: pass.
- [ ] **Step 5: Mutants:** spawn before the `--yes` check; build `env` from `process.env`; drop `--clearenv` (the first-argument test fails); skip the resume check (the duplicate-spawn test fails); retry after the second failure.
- [ ] **Step 6: fmt, lint; commit** `feat: the dogfood shims, prompts, sandbox and runner`.

---

### Task 9: The protocol document, the README, and the full gate

**Files:**

- Create: `docs/dogfood-protocol.md`
- Modify: `README.md` (a short "Install the client" section next to the existing `just setup` one at `README.md:16`)

**Interfaces:**

- Produces: `docs/dogfood-protocol.md` holding: the purpose (spec 13.2 first bullet only, and why the other four wait for plan 5); the suite (cases, arms, 20 per case per harness plus 10 late per harness, the staged false-alarm rule per harness, the proposed thresholds, the interval statement and what 20 controls can show); the sandbox and grant (design 7, the Task 0 facts file); the exact commands (`bun run scripts/dogfood/run.ts` and `... --yes`, the scorer); the natural-use period (5 working days, optional, the owner may forbid reading transcripts, counts and line numbers only, ground truth only in the synthetic suite); what the owner decides before the run (thresholds, length, whether to run it, whether to allow reading transcripts); a dated, empty "Results" section to be filled after the run. README: the commands `bun run src/client/main.ts setup` and `uninstall`, the dry run, what setup writes and where (the table of design 4.1), and the warning that `bun run src/client/main.ts` must not be run from an untrusted directory until the launcher exists.

- [ ] **Step 1: Write both documents.** Public text: no private hostnames, addresses or home paths; command examples use `<home>`.
- [ ] **Step 2: Run the whole gate:** `just fmt`, `just lint`, `just typecheck`, `just test`, `just secrets`, then `just check` (includes `just test-toolchain`). Expected: all green.
- [ ] **Step 3: Check the change set** against this plan's file list (`git status --short`, `git log --stat main..HEAD`), then commit `docs: the dogfood protocol and the install instructions`.

---

## Self-review

- **Spec coverage:** design 4 (commands, install table, marker, launcher, uninstall, seam, rule text) is Tasks 1 to 6; 5 (failure behaviour) is the engine's atomic writes, the refusals and the terminal rule, tested in Tasks 2, 4, 5; 6 (proof) is the test lists of Tasks 2 to 6 with the mutants; 7 (dogfood) is Tasks 7 to 9; 10 (not measured) is Task 0. The design's "calls" are implemented as written; the plan-level calls above are the additions.
- **Not in this plan, on purpose:** running `setup` on the owner's machine, running the dogfood suite, the natural-use period and its results (the owner starts them); plan 3's `--key`; hooks (plan 5).
- **Open items resolved by Task 0, not guessed here:** the harnesses' print-mode flags and grants, `SANDBOX_BINDS`, the tool-result shapes, where `agy` records a working directory, the quota stop signature.
- **Type consistency:** `EntryKind`, `Runtime` (Task 1) are used unchanged in Tasks 2 to 5; `Managed` (Task 2) is built by `harnesses.ts` and Task 4's launcher item; `falseAlarmStage` (Task 7) is used by Task 8's planner; outcome words come only from Task 2's engine and Tasks 4 and 5's fixed items.

End of the plan two c implementation plan for the agent mailbox.
