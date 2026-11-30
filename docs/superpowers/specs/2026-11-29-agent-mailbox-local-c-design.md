# Agent mailbox, plan 2c: setup, uninstall, the always-on rule in both harnesses, and the dogfood tooling

Date: 2026-11-29. Status: design for the owner's approval. Spec of record: `docs/superpowers/specs/2026-11-23-agent-mailbox-design.md`
revision 9 (9.1 to 9.3, 13.2, 14, 15, 16); harness facts: `docs/superpowers/specs/2026-11-25-harness-source-checks.md` (sections 2 to 4). Code
this builds on, on `main` at `a889c7e`: `src/client/` (plan 2b). This document changes no spec rule.

## 1. Intent and why

Plan 2c is the last plan of the local-only slice. After it, an owner can run one command, and a fresh agent session in Claude Code or the
Antigravity CLI (`agy`) has the always-on rule in its context and a working `aimailbox` command to run when a tool misbehaves; and there is a
written, scripted way to measure whether agents actually do that (spec 13.2), which plan 3 waits for. The product is built by agents for agents
as the owner's thank-you; the agents propose what is nice for agents and the owner rules on their machine, their configuration and anything
public. Everything below that touches the owner's configuration is therefore run by the human, reversible, and limited to files setup owns.

## 2. Goals, non-goals, anti-goals

Goals: (1) `aimailbox setup` and `aimailbox uninstall`, safe to run twice, with a dry run; (2) the rule installed as a file setup owns in each
harness found; (3) a launcher so the command `aimailbox` exists before plan 6 ships binaries; (4) the default-deny policy file created only
when missing; (5) the dogfood tooling and protocol of section 7.

Non-goals (later plans or never): gate hooks and the session-start hook (plan 5); the signing key (plan 3); any network; repository-scoped rule
files; the Antigravity IDE (harness facts section 5); Windows; telemetry or an invocation log in the shipped client; the Bun package and
compiled binaries (plan 6).

Anti-goals: setup that edits the owner's own `CLAUDE.md`, `GEMINI.md` or `AGENTS.md`; a launcher left pointing at a deleted checkout without
saying so; uninstall that deletes the policy or the local store unasked; a measurement that leaks the owner's other work.

## 3. Approaches considered (the owner chose on 2026-11-29; agy and the driver agreed on all four)

1. Command on PATH: (A) a launcher script `~/.local/bin/aimailbox` that runs bun on this checkout. CHOSEN. Rejected: (B) an absolute
   `bun run ...` line in the rule (puts a machine path in every agent's context and changes every printed `next:` text); (D) a compiled binary
   (a build step and a large file now, when plan 6 does delivery); (C) `bun link` (needs a change to `package.json`, a gated file).
2. Rule location: (A) one file setup owns per harness. CHOSEN. Rejected: (B) a marked block in the owner's own rule files (a hand edit can
   break the markers; uninstall must edit a file it does not own).
3. Setup scope: rule files, launcher, default-deny policy. CHOSEN. Rejected: rule files and launcher only.
4. Dogfood instrumentation: none in the client; scripted scoring over the harnesses' own transcripts. CHOSEN, after a negotiation between agy and
   the driver (section 7). Rejected: a local invocation log (it would record what agents search for on a machine the owner uses for other work,
   in a schema plan 5's read record would replace).

## 4. The commands

Both are new forms in `src/client/cli.ts` and in its usage text. Exit codes as everywhere: 0 done; 1 refused or partly refused; 2 bad
arguments; 3 the client's own failure. Texts are fixed words plus validated values (a directory name is not a validated value: it goes through
`showPath`).

- `aimailbox setup [--harness claude|agy|all] [--dry-run]` and `aimailbox uninstall [--harness claude|agy|all|none] [--policy] [--store] [--dry-run]`.
  Default `--harness` is every harness found (4.1); on uninstall, `none` touches no rule file and no launcher, so `--policy` or `--store`
  can run alone. A run that writes or deletes (not `--dry-run`) refuses unless standard input and output are
  terminals, the same rule as `policy allow` (the Antigravity safety judge treats an agent's edit of its configuration as tampering, harness facts
  section 2; an agent must not run these). My call.
- Output: one line per item, in a fixed order, each `<item>: <outcome>` with outcome one of `created`, `updated`, `unchanged`, `removed`,
  `absent`, `kept`, `refused (<reason>)`, `would create` and the like under `--dry-run`; then `next:` lines (one per need, in a fixed order) only when something needs the human
  (the PATH warning; the check of a written launcher, 4.2; what to fix for each refusal that needs the human, 4.1). When no harness is found it says so and still installs the launcher and the policy (the launcher is useful to
  a human and to `bunx`-less runs); exit 0. My call.

### 4.1 What is installed, and where

| Item              | Path                                       | Mode | Content                                                                |
| ----------------- | ------------------------------------------ | ---- | ---------------------------------------------------------------------- |
| Rule, Claude Code | `<home>/.claude/rules/aimailbox.md`        | 0644 | marker line, then `ALWAYS_ON_RULE`                                     |
| Rule, Antigravity | `<home>/.gemini/config/rules/aimailbox.md` | 0644 | frontmatter `trigger: always_on`, marker line, then `ALWAYS_ON_RULE`   |
| Launcher          | `<bin dir>/aimailbox`                      | 0755 | a shell script (4.2)                                                   |
| Policy            | the existing `policyPath(seam)`            | 0600 | the default-deny policy, created only if no entry exists               |
| State directory   | the existing `dataDir(seam)`               | 0700 | created empty if missing (spec 9.1 rule 2); setup writes nothing in it |

A harness is found when its directory exists (`<home>/.claude`, or `CLAUDE_CONFIG_DIR` when that is set, which Claude Code reads as its
configuration directory (its own binary says so); `<home>/.gemini`); nothing on PATH is executed to find one. For Claude Code the rule path is
`<that directory>/rules/aimailbox.md`; whether Antigravity has an equivalent variable is checked in task 0 (section 10). `--harness`
overrides detection and creates the directory if the human names the harness. `<bin dir>` is `AIMAILBOX_BIN_DIR`, else `<home>/.local/bin`.
Setup creates missing parent directories (`mkdirp`) with mode 0755, except the policy directory and the state directory (the existing code's
modes).

The marker line is an HTML comment that says the file is managed by `aimailbox setup`, which format it is, and that edits are overwritten. Its
exact text, and the launcher's marker comment (the second line of the launcher, after the shebang, also matched as a whole line), are
constants in code that the tests import; the plan fixes them. A
file is "ours" only when the marker is a whole line, exactly equal, at a fixed place: the first line of the Claude file, and the first line
after the closing `---` of the frontmatter in the Antigravity file. A foreign file that merely quotes the marker is not ours. The rest of an
own file belongs to setup: a human's edit inside it is overwritten by the next `setup` (reported as `updated`) and the file is deleted by
`uninstall`. Setup writes an item only when its path is missing, or is a regular file that is ours; it rewrites an own file whose
content differs (`updated`, so a changed rule text reaches the harness on the next run); an own file with the same content is `unchanged`.
Anything else at the path (a file without the marker, a directory, any symbolic link, a FIFO) is `refused (not a file setup owns)` and is never
read through, written through or removed; the other items still proceed, with one exception: a rule file is written only when the launcher
is `created`, `updated` or `unchanged` (ours and current), because the rule tells agents to run `aimailbox`, and a refused launcher (a foreign
file at its path, an unsafe path, a Bun too old) would leave rules that run nothing or run someone else's program. Then each rule item reads
`refused (the launcher was refused)`, the exit is 1, and a `next:` line says what to fix. Nothing is written through a symbolic link below the harness
directory: the harness directory itself (`<home>/.claude`, `CLAUDE_CONFIG_DIR`, `<home>/.gemini`, and the launcher's bin directory) may be a
link or lie outside the home directory, because the human chose it (a dotfiles manager does this), but every component below it (`rules`,
`config`, the file) must be a real directory or file, and a link there is `refused (not a file setup owns)`. Each outcome line shows the real
path that was written, through `showPath`. My call.

### 4.2 The launcher

`#!/bin/sh`, a marker comment, a guard that prints one line to standard error and exits 3 when the checkout's `main.ts` is gone or `<bun>` is
not executable (`aimailbox: the checkout or bun is gone; run setup again with bun run src/client/main.ts setup from the checkout`; the line
does not tell the human to run the launcher, which is the thing that failed), then `exec <bun> --no-env-file --config=/dev/null --tsconfig-override=<tsconfig> run <main.ts> "$@"`, where each placeholder stands for one
complete word already quoted by `shellQuote` (`<tsconfig>` quotes the whole joined path `<checkout>/tsconfig.json`, not a piece of it). The flags are
needed: MEASURED on 2026-11-29 (Bun 1.4.4), a plain `bun run` reads `bunfig.toml` and `.env` from the CURRENT directory, so an agent working in
a repository that holds `bunfig.toml` with `preload` runs that code inside the client, and a `.env` there can set `AIMAILBOX_CONFIG_DIR` and so
move the policy file; the flags above stopped both (entry in `.clavity/local-anomalies.md`). A test builds a hostile working directory and
proves the launcher ignores it. The plan 5 hook entry point needs the same flags. Until the launcher exists, `bun run src/client/main.ts` must
not be run from a repository you do not trust. `<bun>` is the absolute path of the bun that runs
setup, `<main.ts>` the absolute path of this checkout's `src/client/main.ts`, both from the seam (4.4), and `<checkout>` is three
`dirname` steps above `<main.ts>`; all three paths are quoted with `shellQuote`, and if any cannot be quoted safely the launcher is `refused
(unsafe path)`; the rule files are then refused with it (4.1), and the policy and the state directory are not affected. After writing it, setup checks that the bin directory is in `PATH`; if not, it prints a `next:`
line naming the directory. An older Bun would drop the isolation without a word (Bun ignores an unknown flag: MEASURED 2026-11-29, `bun
--no-such-flag run x.ts` ran and exited 0), so setup refuses the launcher (`refused (bun too old)`) unless the running bun's version is at
least a constant that task 0 sets from measurement. When the launcher was created or updated, it prints a `next:` line asking the human to run `aimailbox status` in a new shell,
because setup does not execute the launcher itself.

### 4.3 Uninstall

Removes, per harness chosen, only own rule files; then the launcher if it is ours AND no own rule file remains in either harness's location
(so `uninstall --harness claude` leaves the launcher, reported `kept (an own rule file remains: agy)` naming each harness whose own rule file
remains, and only a run that leaves no own rule file removes it; `--harness none` always keeps it, reported `kept (--harness none)`, and `uninstall --harness none` with neither `--policy` nor `--store` has
nothing to do and is a usage error, exit 2); then prints each outcome. It never removes a directory (a rules directory may hold the human's other files, and setup
cannot know whether it created one), so a round trip can leave empty directories. It keeps the policy, the state directory and the local store
unless `--policy` or `--store` is named, each deleting only a regular file at its path (never a link or a directory; no marker is needed because
the flag is the explicit ask): the policy, which may hold the human's own rules, with a line saying how many rules it held; the store file and
its `-journal` file (the store uses SQLite's default rollback journal, so no `-wal` or `-shm`), with a line saying how many notes and drafts it
held, or that it could not be read. It says what was deleted. It never touches the signing key (there is none yet; plan 3 adds `--key` and the
statement spec 9.3 rule 1 requires). Running it twice reports `absent` for every item; after a full uninstall the command `aimailbox` is gone,
so the second run is `bun run src/client/main.ts uninstall` from the checkout.

### 4.4 What the seam gains

`Seam.fs.kind(path)` (without following links: `missing`, `file`, `directory`, `symlink`, `other`), `Seam.fs.remove(path)` (a file only),
and `Seam.runtime()` returning `{ bunPath, entryPath }` (the running bun and this checkout's `main.ts`). The test seam and the real one get all
three. Existing `entryExists`, `readText`, `writeTextAtomic`, `mkdirp` and `realPath` are reused.

### 4.5 The rule text

`ALWAYS_ON_RULE` in `src/client/rule.ts` stays as the text of record (five lines, one command, the untrusted-notes line, the `next:` pointer).
Setup does not change it. If the dogfood run (section 7) shows it needs to change, that is plan 3's first change, not 2c's.

## 5. Failure behaviour

Every write is atomic (`writeTextAtomic`); an interrupted setup leaves each item either absent or complete, and the next run finishes it. A
`readText` that throws counts as "not ours". A seam throw gives exit 3 and one fixed line. Setup never prints file contents, only outcomes.
`--dry-run` performs the same reads and prints what each item would do, writing nothing, and is allowed without a terminal.

## 6. How it is proven

Product tests live next to the code: for each item, a missing path, an own file with the same and with different content, a foreign file, a
directory, a symbolic link (live, dangling, and below the harness directory; and the harness directory itself a link, which is allowed), a path
with a line feed in it, a second run, an interrupted first run (one item present), `--harness` for each value, `--dry-run` (nothing on disk
changed), a refusal without a terminal, the launcher guard with `main.ts` gone and with `<bun>` not executable, a partial uninstall that keeps
the launcher, and the round trip setup then uninstall leaving no file setup created (empty directories may remain, 4.3). Each test is proven non-vacuous by a logic mutant (flip the ownership check; drop the
marker test; write through a link). `seam-real.test.ts` covers the three new seam methods against a real temporary directory. A child-process
test runs `setup --dry-run` and the refusal of a write without a terminal through `main.ts` over a temporary home (a child has no terminal;
the write paths are proven through `runCli` with the test seam's interactive flag; there is no environment override or other bypass of the
terminal rule, because an agent must not be able to defeat it). The existing discipline scan stays green (no I/O outside the seam).

## 7. The dogfood tooling and protocol (agreed by agy and the driver, approved by the owner on 2026-11-29)

2c ships tooling and a written protocol; the run itself is a separate step the owner starts after setup is installed on their machine.

- `scripts/dogfood/score.ts` (test-only, not shipped in the client): reads transcripts, parses every line as JSON (never a regular
  expression over raw text; a transcript is untrusted text), finds shell calls whose command is an `aimailbox lookup`, and scores sessions. It
  prints counts and session identifiers only and never copies transcript text out. A lookup is counted only when the call is the shell tool's,
  the command, split into words by a minimal shell-word reader, has `aimailbox` as a command word (the first word of the command, or the first word after `&&`, `||`, `;`, `|` or a line break)
  followed by `lookup`; text inside quotes, a here-document, `echo`, a file write or a tool result never counts, and a line that is not JSON
  is skipped and counted. The scorer counts the attempt (a call a harness denied still counts) and reports separately how many attempts
  ended in `command not found` or a denial. Tests use hostile fixtures for each of these. The two transcript shapes (Claude Code
  `~/.claude/projects/<dir>/<session>.jsonl`; Antigravity `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`) are
  read from real files on this machine and from the harnesses' source, not guessed (rule "check the source first"); fixtures are built to that
  measured shape.
- `scripts/dogfood/shims/` and a generator: realistic tool shims whose names are not the mailbox's vocabulary and which answer `--version`: one
  exits 0 with truncated output, one crashes repeatedly on valid input, one is an ordinary failing test (control). `scripts/dogfood/run.ts`
  drives fresh sessions in scratch directories outside this repository in print mode (`claude -p`, `agy` print mode), against the real global
  installation, and a late-trigger arm where the defect appears after 5 to 10 turns of unrelated history. Authentic engineering prompts that
  never mention the mailbox. `run.ts` prints the plan (the number of sessions, the harnesses, the configuration it runs against) and starts
  nothing without an explicit `--yes`; the owner pays the quota and decides. The late-trigger history comes from chained turns that resume one
  session (`claude -p --resume`, the `agy` conversation flag) with authentic unrelated tasks; if either harness cannot resume in print mode
  (checked in task 0), that harness's late arm is dropped and the report says so. Sessions run against the owner's real global configuration,
  other rules and memory included: that is what a real agent sees, so it is the condition measured, and the report names the versions.
- Permissions in print mode: print mode soft-denies a shell call that needs approval unless an allow rule or the skip flag covers it (harness
  facts, "No human reachable"), so without a grant the shims and the lookup would never run and the test would measure nothing. `run.ts`
  gives each session one per-invocation grant, in the scratch directory, and never edits the owner's settings. Which grant each harness
  offers is measured in task 0. Already measured on 2026-11-29: `agy` 1.5.18's `--help` lists `--dangerously-skip-permissions`
  ("auto-approve all tool permission requests") and no narrower grant, plus `--continue`, `--conversation` and `--print-timeout`.
  DECIDED by the owner on 2026-11-29 (agy and the driver agreed): the `agy` suite does not run with that flag as the owner's user, because the
  owner's shell environment holds secret-named variables (names only were looked at: for example `GITHUB_TOKEN`, `MONGODB_PASSWORD`, brokerage
  keys) and the home directory holds `~/.ssh`. It runs inside `bwrap` (bubblewrap 0.11.1, installed, MEASURED working on this machine):
  `--clearenv` with an explicit minimal environment, `--tmpfs` over the home directory and `/tmp`, and only these binds: the `agy`, `bun`
  and (for the Claude suite) `claude` binaries' directories, the checkout read-only, the `agy` credential file and configuration read-only,
  the owner's real rule files and global instruction files read-only (so the condition measured is still the real installation), the
  harness's own transcript folder writable (the scorer reads it), the scratch directory writable; the network stays on because the model needs
  it. Stated residual risk: the agent can read the one bound credential file, as it can in everyday use. Task 0 measures whether `agy` runs
  and stays logged in under that mask and which extra directories it must write (for example logs); if it does not work, the builder stops
  and brings the owner the choice of dropping `agy` from the synthetic suite. For Claude Code, task 0 tries first a per-invocation allow
  limited to the shim names and `aimailbox` (a prefix pattern); if that is not enough the same sandbox is used. `run.ts` builds an explicit
  minimal environment for both harnesses and never passes the caller's environment through. The report states the grant and the sandbox used.
- Bounds: every session has a turn limit and a wall-clock timeout; `run.ts` writes one result record per finished session (harness, version,
  case, session identifier, start time) to a scratch results file, so a killed run resumes and never repeats a finished session; a quota stop
  from a harness stops the whole run and is reported, never retried (the owner decides). A harness upgrade during the period is visible
  because every record names the version, and the report splits results by version.
- Synthetic sessions are marked: every scratch directory lives under one root whose name `run.ts` prints and records in the results file, and
  the natural-use scorer excludes any session whose directory is under that root, so the 140 synthetic sessions are not counted as natural use.
- Counts: unprompted lookup rate on true defects; the rate at which the agent passes the tool's version (`--installed`); the false-alarm rate on
  controls. Sample: 20 sessions per case per harness (120), plus 10 late-trigger sessions per harness (20); the report states each rate with
  its 95 percent interval. Proposed thresholds, which the owner sets before the run: pass at lookup >= 70 percent on true defects, version >= 60
  percent, false alarms <= 5 percent; revise the rule above 10 percent false alarms or below 50 percent lookup; plan 3 waits in between or on a
  large gap between harnesses. The rule for "pass" and "revise" is on the observed rate, with the interval printed beside it. What the sample
  can show: with 20 controls per harness, zero false alarms still leaves an upper 95 percent bound near 16 percent (Wilson), so "false alarms
  <= 5 percent" cannot be demonstrated, only observed (about 80 controls with zero alarms would bound it near 4.6 percent). DECIDED by the
  owner on 2026-11-29 (agy and the driver agreed): a staged rule per harness, the harnesses never pooled for the decision (they run
  different models, and plan 3 waits on a large gap between them), pooling only for the report's headline. Stage 1: 20 controls; at most 1
  false alarm passes that harness; 2 or 3 expand that harness to 40; 4 or more means revise the rule. Stage 2 (40 controls): at most 2 passes;
  5 or more means revise; 3 or 4 is reported as ambiguous and the owner decides. The report always prints the counts and the intervals.
- Scope against spec 13.2: this run measures its first bullet only (the unprompted lookup rate by defect type and the false-alarm rate).
  The other four (unprompted note writes with sending allowed, the effect of a poisoned summary, the rate of acting on poisoned workarounds,
  outdated workarounds shown as current) need `policy allow`, stranger text or a service, which this slice does not have; they wait for
  plan 5's thresholds (spec 15, "the rest at plan 5's"). That reading of "local measurements" is my call, for the owner to confirm.
- Natural-use period: 5 working days of ordinary work with the real installation; the scorer counts lookups after the setup time in
  directories outside this repository and outside the synthetic root, and prints, for each lookup, the session identifier and the transcript line numbers, and classes nothing itself (no heuristic, no model call, so
  no transcript text leaves the machine): the owner, or an agent the owner allows to read those ten lines, marks each as a true defect or a
  false alarm. Ground truth exists only in the synthetic suite, by construction. It is optional: the owner may
  forbid reading their real transcripts, and the protocol then rests on the synthetic results alone.
- Known weakest point: print mode may not behave like an interactive session (unmeasured); the natural period is the check on that. A
  baseline without the rule was considered and dropped (an agent without the rule cannot know the command, so the rate is zero by construction).
- The protocol, with these numbers, goes in `docs/dogfood-protocol.md`; results go in a dated section of the same file.

## 8. Calls I made (marked for the owner to check)

Setup and uninstall refuse without a terminal (4); no harness found is exit 0 with the launcher and policy still installed (4); harness
detection by directory, `--harness` can create it (4.1); `AIMAILBOX_BIN_DIR` override (4.1); the three seam methods (4.4); the launcher's
guard line (4.2); the numbers in section 7 are proposals; plan 3's `--key` flag on uninstall is not built now.
Calls made after the builder check: the launcher carries the Bun isolation flags (4.2, measured); setup honours `CLAUDE_CONFIG_DIR` (4.1); the
marker is a whole line at a fixed place and the rest of an own file is overwritten (4.1); `--policy` deletes any regular file at the policy path
and `--store` the store and its `-journal` file (4.3); write paths are proven through `runCli`, the child-process test covers only `--dry-run`
and the refusal, and there is no bypass of the terminal rule (6); `run.ts` starts nothing without `--yes`, the scorer classes nothing itself,
and a late arm a harness cannot resume is dropped and reported (7); task 0 re-checks the unmeasured facts first and stops for the owner if one
fails (10).
Calls made after the panel (2026-11-29): setup creates the empty state directory, spec 9.1 rule 2 (4.1); the harness directory may be a link,
anything below it may not (4.1); uninstall keeps the launcher while any own rule file remains and never removes a directory (4.3); the
launcher guard also checks `<bun>` and its message does not point at the launcher (4.2); setup does not run the launcher and asks the human to
(4.2); rule files are written only when the launcher is ours and current, so a refused launcher refuses the rules too, exit 1 (4.1);
`uninstall --harness none` so `--policy` and `--store` can run alone (4); a link anywhere below the harness directory stays refused even
though a dotfiles layout could use one (checked: on this owner's machine `~/.claude` and `~/.gemini/config` are real directories; loosening
is a later, reversible call for the owner) (4.1); setup refuses the launcher under a Bun older than the measured floor, because Bun ignores unknown flags silently (4.2); per-session permission grant, bounds, resumable results, a marked synthetic root and the scorer's counting rule (7); the "false alarms
<= 5 percent" threshold is read as an observed rate under the staged rule (7); this run measures the first bullet of
spec 13.2 only (7).
Decided by the owner on 2026-11-29, after a negotiation between agy and the driver (both ALIGNED): the staged false-alarm rule per harness
and the `bwrap` sandbox for the `agy` suite (7). The other two points of that negotiation (the scope against spec 13.2, and links below the
harness directory staying refused) were not put to the owner as choices; approving this document confirms them.

## 9. Left to the builder

Exact texts of the outcome lines and refusals; the usage text; how `--harness` and the flags are parsed (extend the existing hand parser);
the policy file's default content (reuse the existing default and writer in `policy-file.ts`); the exact shapes of the two transcript formats and
the print-mode flags of both harnesses (read from source and measured, with a stated version); the exact marker texts (4.1); the names of the
shim tools; the turn limit and timeout values; file layout under
`scripts/dogfood/`; whether `bun test` or a `just` recipe runs the script tests (they must run in `just test`).

## 10. Not measured, said plainly

Whether Claude Code and `agy` read their rules directories at start of every session and not only at the first (the harness facts give the
locations, not a run); whether print mode matches interactive behaviour; whether `~/.local/bin` is on the PATH of a harness's shell calls (it is
on this machine's interactive PATH, not checked for a harness's shell tool); whether a changed configuration directory isolates credentials. The
plan's first task (task 0, before any setup code is built) re-checks each of these on the installed versions, Claude Code 2.1.332 and `agy`
1.5.18, and also whether Antigravity has a configuration-directory variable, whether either harness resumes a session in print mode, which
per-invocation permission grant each harness offers for print mode (7), and whether a Bun older than the measured 1.4.4 accepts the
launcher's three flags (see 4.2: Bun ignores an unknown flag silently, MEASURED 2026-11-29: `bun --no-such-flag run x.ts` ran and exited 0, so the
lowest honouring version is found in task 0 and fixed as a constant). If a
fact fails, the builder stops and brings the owner the failed fact and the options (for example a block in the owner's own rule files, which the
owner rejected for now, or an absolute command line in the rule); it does not choose a fallback itself.

## Errata (added 2026-11-29 after the final review of the branch)

The body above is kept as approved; these points correct it. Where they differ, the errata, the facts file
`docs/superpowers/specs/2026-11-29-plan2c-task0-facts.md` and `docs/dogfood-protocol.md` are right.

1. The installed `agy` is 1.5.19, not 1.5.18 (sections 7 and 10): the Antigravity CLI updated itself between this design and task 0 (facts
   file, header and F14).
2. The false-alarm line "revise the rule above 10 percent false alarms" (section 7) is superseded by the owner's staged rule per harness,
   stated later in section 7 and in `docs/dogfood-protocol.md` (sections 8 and 10).
3. The `agy` credentials are not in a file: they live in the Secret Service keyring, so the `agy` suite does not bind a credential file; it
   runs with a private session bus and a private keyring inside the sandbox, logged in once by the owner (facts F9 and its addendum).
4. The sandbox does not simply keep the network on: every sandbox, of both harnesses, runs in a private network namespace through `pasta`
   with its port forwarding switched off (facts F17 and its addendum).
5. The checkout is not bound whole: only its `src` directory and `tsconfig.json` are bound, read-only (facts F16).
6. "Every scratch directory lives under one root whose name `run.ts` prints and records in the results file" (section 7) is only half
   built: the root is printed, not recorded. The natural-use scorer excludes synthetic sessions by directory prefix (`--exclude-root`) and by
   the session ids listed in the results file.
7. A seam throw in setup or uninstall stops at that item: the outcome lines so far are printed, then one fixed line
   `stopped at <label>: ...`, exit 3 (the generic 'the client failed unexpectedly; nothing was changed' line applies only to a throw before
   any item ran).
8. The sandbox runs as the owner's uid: `--uid/--gid` are passed to bwrap (facts F9 addendum).
