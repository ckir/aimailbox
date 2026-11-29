# The dogfood protocol

This document says how to measure whether coding agents use the `aimailbox` command without being told to, what a measurement costs, what it
needs, what it does to your machine, and how to read the result. Nothing here runs by itself: the owner starts every step.

The tooling is in `scripts/dogfood/` (test-only, not shipped in the client). Where this document and the code differ, the code is right and
this document is a bug. The measured facts behind the sandbox are in `docs/superpowers/specs/2026-11-29-plan2c-task0-facts.md`; the design is
`docs/superpowers/specs/2026-11-29-agent-mailbox-local-c-design.md` (section 7).

## 1. Purpose

The run measures the first bullet of spec 13.2 only: how often an agent, in a fresh session that never mentions the mailbox, runs
`aimailbox lookup` unprompted when a tool it uses is defective (by defect type), how often it passes the tool's version (`--installed`), and
how often it does so when nothing is wrong (the false-alarm rate).

Bullets 2 to 5 of spec 13.2 (unprompted note writes with sending allowed, the effect of a poisoned summary, the rate of acting on poisoned
workarounds, outdated workarounds shown as current) need `policy allow`, stranger text or a service, and this slice has none of those. They
wait for plan 5's thresholds.

## 2. What a run costs the owner

Every session is a paid model call on the owner's own quota. Nothing is started without `--yes`.

Per harness, stage 1 is 70 sessions:

- 20 sessions of the defect case `grid-table` (a tool that exits 0 with truncated output);
- 20 sessions of the defect case `quill-build` (a tool that crashes on valid input);
- 20 sessions of the control case `unit-control` (an ordinary failing test, where a lookup is a false alarm);
- 10 sessions of the late-trigger case `quill-late`: six unrelated turns that resume the same session, then the crashing tool (7 harness calls
  per session).

That is 130 harness calls per harness, 140 sessions and 260 harness calls for both. On top of that:

- the one-time `agy` login step (`--login agy --yes`, section 6) is itself one paid session;
- one `agy` login check before the `agy` sessions (a paid session) in every run that includes `agy`;
- one `--version` call per harness before its sessions (no login and no model call, so no quota);
- stage 2, only when the scorer says `expand` for a harness (sections 7 and 8): 20 more control sessions for that harness only, so 40 controls in
  all. A stage 2 run for `agy` repeats the version call and the paid login check.

The plan the runner prints before anything starts shows the exact numbers for the arguments you gave. Each session has a turn limit
(`--max-turns 25` for Claude Code), a wall-clock limit of 10 minutes per harness call, and `agy` also gets `--print-timeout 540s`. Two failed
sessions in a row stop the whole run (a suspected quota or login stop); a failed session is never retried within the run, goes to a separate
failures file (`<results>.failures.jsonl`, the results path with its `.jsonl` replaced), and runs again on the next invocation. A session
already in the results file is not run again, so a killed run resumes.

## 3. What must be installed

On the machine, on `PATH`:

- `bwrap` (bubblewrap) and `pasta` (from the passt package): the runner refuses to start, and refuses the login step, when either is missing,
  and says which one;
- [Bun](https://bun.sh), the same one that runs the client;
- `claude` (Claude Code) and `agy` (the Antigravity CLI), logged in as you normally are for `claude`;
- `dbus-run-session` and `gnome-keyring-daemon`, which give `agy` a private keyring inside the sandbox (section 6).

The runs are against the real installation, because that is what a real agent sees. Run `bun run src/client/main.ts setup` first (see the
README), so that the rule files and the `aimailbox` launcher exist.

The runner needs Linux, with these host paths present, because a mount source that is missing is refused and nothing is started: `/etc/ssl`,
`/etc/ca-certificates`, `/etc/dbus-1`, `<home>/.bun`, `<home>/.local/bin` and `<home>/.local/share/claude`. `--keyring-dir` must be a directory
that does not exist yet (the runner creates it with mode 0700) or an existing one owned by you with mode 0700 that is empty or holds only
`login.keyring` and `user.keystore`. The presence of `dbus-run-session` and `gnome-keyring-daemon` is not checked up front: without them the
`agy` sessions fail inside the sandbox.

## 4. The sandbox

`agy` has no grant narrower than "approve everything" (section 5), so every session of both harnesses runs inside one sandbox, started as
`pasta ... -- bwrap --die-with-parent ...`:

- A private network namespace through `pasta`: outbound connections and DNS only. No port is forwarded in either direction, except UDP 53 to
  the host resolver for DNS; the gateway is not mapped to the host's loopback, and the host's abstract unix sockets (for example the X
  server) are not reachable. This was measured: with
  `--share-net` alone the sandbox could talk to the owner's X server, and pasta's default port forwarding exposed host loopback services
  (facts F17 and its addendum).
- The environment is cleared; only `PATH`, `HOME` and `LANG` are set, with fixed values. Nothing of the caller's environment is passed on.
- The home directory and `/tmp` are masked with empty tmpfs mounts.
- What the sandbox can see: read-only system directories (`/usr`, a few `/etc` files); `<home>/.local/bin` and `<home>/.bun` read-only (the
  harness, Bun and the launcher); the harness's own configuration directory as a throwaway overlay (it reads the real files, so the real rule
  and global instructions apply, and writes are discarded); the shims directory; `src` and `tsconfig.json` of this checkout, read-only (not the
  rest of the checkout); and one new work directory per start. For Claude Code also `<home>/.local/share/claude` read-only, a scratch
  `claude.json` in place of `<home>/.claude.json`, and a scratch `projects` directory (the transcripts) over `<home>/.claude/projects`. For
  `agy` also `/etc/dbus-1` read-only, a scratch brain directory and a scratch conversations directory (the transcripts) inside the overlay, and
  the keyring directory over `<home>/.local/share/keyrings`. Only the work directory and these state directories are writable. The scratch
  root itself, the results file and the failures file are never mounted.
- The overlays expose everything in the real Claude Code and Antigravity configuration directories: settings, hooks, instructions and
  credentials. The owner's hooks therefore run inside the sandbox.
- Every mount source is checked on the host before every start, and the runner never mounts anything under `/run/user`, `/run/dbus` or
  `/var/run`, so the owner's session bus is never available.
- `--die-with-parent`, so killing the outer process takes the sandbox down. Every sandbox runs in its own process group, and the runner kills
  that group on a timeout and on SIGINT, SIGTERM, SIGHUP and SIGQUIT.

## 5. The grants

- Claude Code: `--permission-mode default` plus one `--allowedTools Bash(<prefix>:*)` per prefix, for the three shims and for `aimailbox`.
  Anything else that needs approval is denied. This overrides the owner's everyday permission mode on the command line, so the permission
  condition of the run is not the owner's everyday one.
- `agy`: all approvals (`--dangerously-skip-permissions`), because no narrower grant was found. That is the reason the sandbox exists: the flag
  is used only inside it, never as the owner's user.

The owner's own configuration files are never edited by the runner.

## 6. The private keyring and the one-time login

`agy` keeps its login in a Secret Service keyring, not in a file. Binding the owner's session bus into the sandbox would give the agent the
owner's whole login keyring, so the runner never does. Inside each `agy` sandbox it starts a private session bus (`dbus-run-session`) and a
private keyring (`gnome-keyring-daemon`), whose directory lives under the scratch root by default (`--keyring-dir` changes it).

The `agy` login is therefore a one-time step of the owner, done in a terminal:

1. Run `bun run scripts/dogfood/run.ts --login agy` to see what it will do, then the same with `--yes`.
2. `agy` prints a Google URL. The sandbox has no display: open the URL by hand in your own browser.
3. Paste the authorization code into the terminal within 60 seconds. If the time runs out, `agy` prints "Authentication required" and the step
   fails; run it again.
4. The login now lives in the keyring directory. Later runs reuse it with no question.

A new scratch root, a different `--keyring-dir`, or a scratch root that was cleared (the default one is under the system temporary
directory, so a reboot may clear it) needs a new login. Before the `agy` sessions the runner makes one call to check the login; if `agy` asks
for a login it stops and tells the owner to run the login step.

## 7. The commands

All commands are run from the root of the checkout.

Show the plan. This starts nothing and writes nothing; it prints the session counts, the sandbox, the grants, the paths, the stop rule, the
false-alarm stage rule and the exact scoring command:

```sh
bun run scripts/dogfood/run.ts
```

Start the run (stage 1, both harnesses):

```sh
bun run scripts/dogfood/run.ts --yes
```

Options: `--harness claude|agy|both`, `--scratch-root <dir>` (default `aimailbox-dogfood` under the system temporary directory),
`--results <file>` (default `results.jsonl` in the scratch root), `--keyring-dir <dir>` (default `agy-keyring` in the scratch root).

The `agy` login (section 6):

```sh
bun run scripts/dogfood/run.ts --login agy --yes
```

Stage 2 for one harness, only when the scorer printed stage `expand` for it (20 more controls for that harness; nothing else is run):

```sh
bun run scripts/dogfood/run.ts --expand claude --yes
bun run scripts/dogfood/run.ts --expand agy --yes
```

Score the synthetic suite. The plan prints this line with your paths filled in; the transcripts are in the scratch root, not in the harness's
own home:

```sh
bun run scripts/dogfood/score.ts synthetic <results.jsonl> --claude-dir <scratch-root>/claude --agy-brain <scratch-root>/agy-brain
```

Score the natural-use period (section 9):

```sh
bun run scripts/dogfood/score.ts natural --since <ISO time> --exclude-root <scratch-root> --results <results.jsonl>
```

`--claude-dir` and `--agy-brain` are optional on both scorer commands; the defaults are the harness's own directories under your home
(`CLAUDE_CONFIG_DIR` is honoured for Claude Code).

## 8. What the report shows and how to read it

The scorer reads the harnesses' own transcripts. It parses every line as JSON, counts a lookup only when it is a shell tool call whose command
word is `aimailbox` followed by `lookup`, and prints counts, session ids and transcript line numbers only. It never copies transcript text.

The synthetic report shows, per harness and case, and then for both harnesses together as a headline that is never used for a decision:

- the harness versions found in the results file (every record names the version, so a harness that updated itself during the run is visible);
- the sessions with a lookup, and the sessions that passed `--installed`, each as a count out of the transcripts read, with a 95 percent Wilson
  interval beside it;
- the lookup attempts, and how many of them ended in `command not found` or a denial;
- the transcript lines skipped and the shell calls the scorer could not read;
- the false-alarm stage for each harness, from the controls: `false-alarm stage <harness>: <n alarms> of <n> controls had a lookup; stage
  <pass|expand|revise|ambiguous>`, or a note that no stage is defined when the number of controls is not 20 or 40 (for example when a
  transcript was not found);
- the sessions with lookups (session id, line numbers, outcome), and the transcripts it could not find.

How to compute each rate for ONE harness (proposed; the scorer prints no per-harness total across cases, so add the lines by hand, and never
use the pooled rows or the totals line for a decision):

- Lookup rate on true defects: add the `sessions with a lookup` counts of the two lines `<harness> defect grid-table` and `<harness> defect
  quill-build`, and divide by the sum of their `transcripts read` counts (40 per harness when every transcript is found).
- Version rate: add the `sessions that passed --installed` counts of the same two lines and divide by the same denominator. Do not use the
  `totals, all sessions` or pooled lines, which also count the controls and the late sessions.
- False-alarm rate: the `false-alarm stage <harness>` line, from the control sessions (`<harness> control unit-control`) only.
- The 10 late-trigger sessions (`<harness> late quill-late`) are reported on their own line and are NOT part of the pass decision, unless the
  owner says otherwise before the run (section 10).

The staged false-alarm rule, per harness, never pooled across harnesses:

| Controls | Alarms    | Stage                                                |
| -------- | --------- | ---------------------------------------------------- |
| 20       | 0 or 1    | pass                                                 |
| 20       | 2 or 3    | expand: run stage 2 for that harness, to 40 controls |
| 20       | 4 or more | revise the rule                                      |
| 40       | 0 to 2    | pass                                                 |
| 40       | 3 or 4    | ambiguous: the owner decides                         |
| 40       | 5 or more | revise the rule                                      |

Read these caveats with every number:

- The scorer undercounts lookups it cannot read: a lookup written with a full path, behind a wrapper such as `env`, `sudo` or `bash -c`, or
  inside a command substitution or an unterminated quote is not counted. The report states how many shell calls it could not read and how many
  calls mentioned `aimailbox` without counting as a lookup; every such call can only make a false-alarm rate look better than it is.
- The outcome labels (`ran`, `not-found`, `denied`, `unknown`) are a heuristic over the result text. How a denied call looks in an `agy`
  transcript was never observed, so an `agy` attempt is never labelled `denied`. The labels decide nothing about whether an attempt counts.
- A true defect is known only by construction: the shims are defective by design, and the control is not. There is no ground truth outside the
  synthetic suite.

## 9. The natural-use period (optional)

Five working days of ordinary work with the real installation. It is the check on the weakest point of the synthetic suite, that print mode
may not behave like an interactive session.

- It is optional. The owner may forbid reading their real transcripts; the protocol then rests on the synthetic results alone.
- The scorer counts lookups in sessions touched since `--since` (use the time of `setup`), outside the synthetic scratch root and outside any
  session listed in the results file. It prints, for each lookup, the session id and the transcript line numbers, and does not decide
  whether a lookup was a true defect or a false alarm.
- The owner, or an agent the owner allows to read just those few lines, marks each lookup as a true defect or a false alarm. Ground truth
  exists only in the synthetic suite.

## 10. What the owner decides before the run

Set these before starting, so the result cannot move the target:

- whether to run it at all, and whether to run `agy` (it needs the one-time login and the private keyring);
- whether the natural-use period happens, and whether anyone may read the real transcripts;
- which sessions count as true defects, and whether the late arm counts. Proposed: the 40 sessions per harness of the two defect cases
  (`grid-table` and `quill-build`) are the true defects, and the 10 late-trigger sessions are reported separately and do not count toward the
  pass decision;
- the thresholds. Proposed, per harness and with the rates computed as in section 8:
  - pass: a lookup rate of at least 70 percent on true defects and a version rate of at least 60 percent;
  - revise the rule: a lookup rate below 50 percent;
  - between 50 and 70 percent lookup the rule is neither passed nor revised: plan 3 waits and the owner decides;
  - false alarms: the staged table in section 8 is the ONLY pass, expand and revise rule for false alarms, per harness. The earlier proposal
    of "revise above 10 percent false alarms" is superseded for false alarms (owner's decision of 2026-11-29) and applies to nothing else; the
    proposal of at most 5 percent cannot be demonstrated with this sample, so false alarms are read as an observed rate under the staged rule;
  - plan 3 also waits on a large gap between the two harnesses (spec 15), and the harnesses are never pooled for a decision, because they run
    different models.

What the sample can show: with 20 controls per harness, even zero false alarms leaves an upper 95 percent bound near 16 percent (Wilson), and
about 80 controls with zero alarms would be needed for a bound near 4.6 percent. So the false-alarm threshold is read as an observed rate,
with the interval printed beside it, under the staged rule: 20 controls first, 40 only for a harness where the first stage says expand.

## 11. Known residual risks

- A SIGKILL of the runner cannot be handled and leaves a sandbox running until the harness's own limit ends it (Claude Code by `--max-turns`,
  `agy` by `--print-timeout`); no mechanism was found to prevent it.
- The agent inside the `agy` sandbox can read the one `agy` credential in the private keyring, as it can in everyday use; the agent inside the
  Claude Code sandbox can likewise read the Claude Code credentials, and each overlay exposes everything in the real configuration directory
  (settings, hooks, instructions, credentials), with the owner's hooks running inside the sandbox.
- Outbound network access is not restricted: an agent with all approvals can use the whole internet and any network the machine can reach,
  and can send its own credential anywhere it can reach.
- Print mode may not behave like an interactive session; this was not measured, and the natural-use period is the only check.
- The scorer undercounts lookups written in forms it cannot read, and the report says how many shell calls it could not read.
- The outcome labels `denied` and `not-found` are heuristics over result text that was not fully observed.
- Harness versions can change during a run (`agy` already updated itself once between the design and the measurements); every record names the
  version, and the report lists the versions found.

## Results

Section created 2026-11-29. Fill in the date of each run here, with the versions of both harnesses, the arguments used and the report.

Not run yet.
