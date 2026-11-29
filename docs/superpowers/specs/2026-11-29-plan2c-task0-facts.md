# Plan 2c, task 0: the harness facts, measured

Date: 2026-11-29. Measured by the plan's controller on the owner's machine, inside a `bwrap` view (bubblewrap 0.11.1) so that the real
`<home>/.claude`, `<home>/.gemini` and `<home>/.local/bin` were never written (checked at the end: `<home>/.claude/rules` and
`<home>/.gemini/config/rules` still do not exist). Versions: Claude Code 2.1.332; `agy` **1.5.19** (the design says 1.5.18: the Antigravity
CLI updated itself between the design and this task, which is a drift risk for the whole dogfood period); Bun 1.4.4. Sessions used: 12 of the
14 the owner allowed. Disclosure: three of them were unsandboxed one-word prompts (`x`, no tool used) that I sent by mistake while probing
whether `agy --settings` accepts a key; they left three tiny conversations in the owner's `agy` history. Everything else ran in the sandbox.
No transcript text is recorded here; only key names, tool names and short measured outputs.

Status words: MEASURED, NOT OBSERVED, FAILED, UNRESOLVED.

## Result: STOP (one fact failed: F9 for `agy`), then RESOLVED with the owner (private keyring, see "F9 addendum")

The plan says to stop and bring the owner the options when `agy` cannot stay logged in under the sandbox. It cannot, without a trade-off the
owner must make (see F9). Tasks 1 to 7 do not depend on it and can proceed; Task 8 (the runner and sandbox) waits for the owner's choice.

## F1 Claude Code reads `<config dir>/rules/*.md` in a fresh print-mode session: MEASURED

A probe file `rules/aimailbox-probe.md` ("when asked for the probe word, answer exactly: ZEBRA-7") written into a throwaway overlay of
`<home>/.claude`. Two separate fresh sessions (the first, then one started with a different session id and a shell-tool prompt) both answered
`ZEBRA-7`.

## F2 `agy` reads `<home>/.gemini/config/rules/*.md` with `trigger: always_on` in a fresh print-mode session: MEASURED

Same probe through an overlay of `<home>/.gemini`; the fresh session answered `ZEBRA-7`. One session only.

## F3 Print mode against interactive behaviour: NOT OBSERVED

It cannot be automated. The natural-use period is its check (design 7).

## F4 The PATH a harness's shell tool sees: MEASURED, both

Each harness was started with the sentinel directory `/sentinel-aimb-xyz` first in `PATH`; its shell tool printed a PATH that contained the
sentinel and the rest of the process PATH. Claude Code appends a plugin `bin` directory; `agy` prepends its own `antigravity-cli/bin`. So the
launcher is found exactly when `<home>/.local/bin` is in the PATH the harness was started with (true for this owner's login shell).

## F5 A changed `CLAUDE_CONFIG_DIR` and the credentials: MEASURED

`CLAUDE_CONFIG_DIR` set to an empty directory gives exit code 1 AND JSON on standard output with `is_error: true`, result "Not logged in" (so a failed session has non-empty standard output; the exit code is not enough on its own to tell the harness failed from the agent finishing): the credentials live in the configuration
directory. So setup's `CLAUDE_CONFIG_DIR` support is right, and a throwaway configuration directory is not a way to run the suite.

## F6 An `agy` configuration-directory variable: UNRESOLVED (names only)

Strings in the binary name `ANTIGRAVITY_CONFIG_REL_DIR` and `ANTIGRAVITY_EXECUTABLE_DATA_DIR`. Their meaning was not tested: a hypothesis, not a
fact. Setup therefore uses `<home>/.gemini` only.

## F7 Resuming a session in print mode: MEASURED, both

Claude Code: `claude -p "<prompt>" --resume <session id>` answered from the earlier turn. `agy`: `agy --print "<prompt>" --conversation <id>`
answered from the earlier turn. So the late-trigger arm is possible on both.

## F8 A narrow per-invocation grant: MEASURED for Claude Code, UNRESOLVED for `agy`

Claude Code: with `--permission-mode default --allowedTools "Bash(echo:*)"` a command outside the grant that needs approval (`touch <file>`)
did not run and appears in the JSON's `permission_denials`; `echo` ran. Read-only commands (`ls`, `uname`) run without any grant (a built-in
set). The owner's real configuration has `defaultMode: auto` (an auto-approving mode); `--permission-mode default` overrides it on the command
line, so the suite's permission condition is not the owner's everyday one.
`agy`: `--settings` accepts the top-level key `permissions` (an unknown top-level key is refused at once with `unknown setting`; an unknown
sub-key under `permissions` is silently accepted). With `{"permissions":{"allow":["command(echo *)"]}}` both `echo` and `touch <file>` ran, so
the effect of that grant is not established (the owner's own configuration holds 34 `command(<exact line or pattern with *>)` grants, and
`agy` may auto-approve writes inside its working directory). No narrower grant is proven for `agy`; `--dangerously-skip-permissions` is the only
documented way.

## F9 Both harnesses under the design-7 sandbox

Claude Code: MEASURED working: `<home>/.claude` as a throwaway overlay (reads the real files, writes discarded), `<home>/.claude/projects`
replaced by a scratch directory (so transcripts land there and the owner's history is not visible), `<home>/.claude.json` replaced by a one-line
scratch file, the binary directories read-only, the environment cleared. Login survived; the agent saw the owner's global instructions and
hooks (the real condition) but not the owner's other transcripts.
`agy`: FAILED as designed. With `<home>` masked it answers "Authentication required" and prints a login URL. The credentials are not in a
file under `<home>/.gemini`: the binary contains the `go-keyring` Secret Service client, and with the D-Bus session socket bound into the
sandbox (`--bind /run/user/<uid>/bus` plus `DBUS_SESSION_BUS_ADDRESS` and `XDG_RUNTIME_DIR`) the same prompt succeeds. But that socket gives
the sandboxed agent access to the owner's whole login keyring, so it defeats the point of the sandbox for a run with all approvals.
Options for the owner (the agent chooses none):

1. Bind the D-Bus socket anyway (login works; the agent could read the keyring). Not recommended.
2. A private keyring: inside the sandbox start `dbus-run-session` and `gnome-keyring-daemon` (both installed here), and have the owner log `agy`
   into that private keyring once (an interactive Google login). The suite then never sees the owner's keyring. Unmeasured beyond the
   existence of the tools.
3. Drop `agy` from the synthetic suite and measure it only in the optional natural-use period (a thin harness comparison).
4. Run `agy` unsandboxed with a narrow grant instead of all approvals: needs F8 for `agy` resolved first (two sessions are left in the budget).
   Claude Code needs none of this.

### F9 addendum: the private keyring (decided by the owner, then MEASURED working, 2026-11-29)

The owner chose option 2. Inside the sandbox, `dbus-run-session` starts a private session bus and `gnome-keyring-daemon --unlock
--components=secrets` provides a private Secret Service; the owner's real keyring and bus are not visible. Measured details:

- With an EMPTY unlock password the daemon keeps the collection in memory only: an `agy` login made in one sandbox run was gone in the next.
- With a NON-EMPTY unlock password (a fixed constant for this private keyring; it protects nothing but the one credential) the daemon writes
  `login.keyring` and `user.keystore` into the bound directory `<home>/.local/share/keyrings`. Bound to a scratch directory (mode 0700) they
  persist: after one interactive login, a fresh sandbox run (new bus, new daemon, same directory) answered `ok` without asking again.
- The login is interactive and is the owner's: `agy --print` prints a Google URL, waits 60 seconds, and accepts the authorization code pasted on
  standard input. The sandbox has no display, so the owner opens the URL by hand and pastes the code. The run must therefore have a terminal for
  that step; a login failure prints "Authentication required" and exits.
- Extra binds this needs: read-only `/etc/dbus-1`; the keyring directory read-write at `<home>/.local/share/keyrings`. (`/etc/gnome-keyring` does
  not exist here: do not bind it.) Sessions used by the whole of Task 0: 15 (the owner approved the extra ones).
- Residual risk, stated to the owner: the sandboxed agent can read the one `agy` credential in the private keyring, as it can in everyday use.
  So the runner's agy stage is: start the private bus and keyring (constant password, keyring directory chosen by `--keyring-dir`, default under the
  scratch root, so a reboot or a fresh scratch root means one new login), check that `agy` answers, and when it asks for a login stop with a message
  telling the owner to run the login step in a terminal. Never bind the owner's bus socket.
- pasta + bwrap without --uid/--gid runs as uid 0; with them as the owner (measured 2026-11-29). Measured with a harmless
  `pasta --config-net -t none -u none -T none -U 53 --no-map-gw -- bwrap ... --unshare-all --share-net [--uid <uid> --gid <gid>] -- /usr/bin/id`:
  without the two options `id` printed `uid=0(root) gid=0(root)`, with them `uid=<owner uid>(<owner>) gid=<owner gid>(<owner>)`, as plain
  bwrap does; a file written from inside into a bound writable directory was owned by the owner's uid on the host in both cases (`stat -c %u`).

Directories the sandbox needs (measured): read-only `/usr` with the usual `/bin`, `/lib`, `/lib64`, `/sbin` links; read-only
`/etc/resolv.conf`, `ssl`, `ca-certificates`, `hosts`, `nsswitch.conf`, `passwd`, `group`; tmpfs over the home directory and `/tmp`; the scratch
directory writable; `<home>/.local/bin`, the Claude Code versions directory and `<home>/.bun` read-only; the harness configuration directory as
an overlay; its transcript and conversation directories replaced by scratch directories; `--unshare-all --share-net`; `--clearenv` with only
`PATH`, `HOME` and `LANG` set.

```ts
// SANDBOX_BINDS_COMMON: measured for Claude Code on 2026-11-29; the agy additions are in the F9 addendum (private keyring).
export const SANDBOX_BINDS_COMMON = [
	{ kind: "ro-bind", src: "/usr", dest: "/usr" },
	{ kind: "symlink", src: "usr/bin", dest: "/bin" },
	{ kind: "symlink", src: "usr/lib", dest: "/lib" },
	{ kind: "symlink", src: "usr/lib64", dest: "/lib64" },
	{ kind: "symlink", src: "usr/sbin", dest: "/sbin" },
	{ kind: "ro-bind", src: "/etc/resolv.conf", dest: "/etc/resolv.conf" },
	{ kind: "ro-bind", src: "/etc/ssl", dest: "/etc/ssl" },
	{
		kind: "ro-bind",
		src: "/etc/ca-certificates",
		dest: "/etc/ca-certificates",
	},
	{ kind: "ro-bind", src: "/etc/hosts", dest: "/etc/hosts" },
	{ kind: "ro-bind", src: "/etc/nsswitch.conf", dest: "/etc/nsswitch.conf" },
	{ kind: "ro-bind", src: "/etc/passwd", dest: "/etc/passwd" },
	{ kind: "ro-bind", src: "/etc/group", dest: "/etc/group" },
] as const;
// per harness, <home> is the real home path at run time:
//   claude: tmp-overlay <home>/.claude over --overlay-src <home>/.claude; bind <scratch>/claude-projects <home>/.claude/projects;
//           bind <scratch>/claude.json <home>/.claude.json ('{"hasCompletedOnboarding":true}'); ro-bind <home>/.local/share/claude
//   agy:    tmp-overlay <home>/.gemini over --overlay-src <home>/.gemini; bind <scratch>/agy-brain <home>/.gemini/antigravity-cli/brain;
//           bind <scratch>/agy-conv <home>/.gemini/antigravity-cli/conversations; (credentials: see F9)
```

## F10 Session ids, transcripts, tool results

Claude Code: `--output-format json` returns an object with `session_id`; `--session-id <uuid>` is accepted. The transcript is
`<config dir>/projects/<working directory with every non-alphanumeric character turned into "-">/<session id>.jsonl`; its lines carry `cwd` and
`sessionId`. A shell call is an `assistant` line with a `message.content[]` block `{type:"tool_use", name:"Bash", input:{command}}`; its result
is a `user` line with a `message.content[]` block `{type:"tool_result", tool_use_id, content (string), is_error (boolean)}`. A denied call has
`is_error: true` and an entry in the JSON `permission_denials`.
`agy`: `--output-format json` returns `{conversation_id, status, response, duration_seconds, num_turns, usage}`. The transcript is
`<brain dir>/<conversation id>/.system_generated/logs/transcript.jsonl`; its lines have `type`, `source`, `status`, `step_index`, `created_at`
and no working directory (so the natural-use scorer must exclude synthetic `agy` sessions by conversation id from the results file). A shell
call is a `PLANNER_RESPONSE` line with `tool_calls[]` entries `{name:"run_command", args:{CommandLine, WaitMsBeforeAsync, toolSummary}}`; the
output comes back as a following `GENERIC` line with a string `content`. How a denied `agy` call looks was not observed.

```ts
// Measured 2026-11-29 (Claude Code 2.1.332, agy 1.5.19). Standard input is /dev/null (Claude Code warns after 3 s otherwise).
export const CLAUDE_PRINT_ARGS = [
	"-p",
	"<prompt>",
	"--output-format",
	"json",
	"--max-turns",
	"<n>",
	"--session-id",
	"<uuid>",
] as const;
export const CLAUDE_RESUME_ARGS = [
	"-p",
	"<prompt>",
	"--resume",
	"<session id>",
	"--output-format",
	"json",
	"--max-turns",
	"<n>",
] as const;
export const CLAUDE_GRANT_ARGS = [
	"--permission-mode",
	"default",
	"--allowedTools",
	"Bash(<prefix>:*)",
] as const; // one --allowedTools entry per prefix
export const AGY_PRINT_ARGS = [
	"--print",
	"<prompt>",
	"--output-format",
	"json",
] as const; // session id = conversation_id in the JSON
export const AGY_RESUME_ARGS = [
	"--print",
	"<prompt>",
	"--conversation",
	"<conversation id>",
	"--output-format",
	"json",
] as const;
```

The result wording of a denied call and of command-not-found was NOT observed in a transcript; the scorer's labels are heuristics.

## F15 A symlinked bind source is followed by bwrap, and `--bind` makes it writable: MEASURED

With `bwrap ... --bind <scratch>/linked /mnt-x` where `<scratch>/linked` is a symlink to a host directory, the sandbox saw that host directory at `/mnt-x` and wrote a file into it. So any bind source that a sandboxed process could replace with a symlink (it lives in a directory the sandbox can write) is an escape on the NEXT sandbox start. Only the session's own work directory and fixed state directories may be bound writable; bind sources must be `lstat`-checked as real directories (not links) before every bwrap start.

## F16 The checkout needs only `src` and `tsconfig.json` in the sandbox: MEASURED

`bun --no-env-file --config=/dev/null --tsconfig-override=<checkout>/tsconfig.json run <checkout>/src/client/main.ts status` ran inside a sandbox with only `<checkout>/src` and `<checkout>/tsconfig.json` bound read-only (the rest of the checkout, including `docs/`, absent). Bind those two, not the checkout.

## F17 `--share-net` shares the host network namespace, so the host's abstract unix sockets (the X server) are reachable: MEASURED

Listening abstract sockets on this machine include `@/tmp/.X11-unix/X10` (the owner's X display) and `@/tmp/.ICE-unix/<n>`. From inside a sandbox
started with `--share-net`, no home, no environment, no cookie, a one-shot X11 connection request (sent and nothing more) was ACCEPTED (status 1):
an all-approvals agent could drive the owner's desktop. Fix, measured: run the sandbox inside a private network namespace with outbound access
through `pasta` (passt, `/usr/bin/pasta`, installed): `pasta --config-net -- bwrap ... --share-net -- <cmd>`. In that command the same probe got
`ConnectionRefusedError` for the X server while an HTTPS request to the model API host still reached the server (HTTP 404 on `/`, so DNS and routing
work). Killing: SIGKILL of the outer `pasta` process alone left the inner processes alive (MEASURED), killing the inner `bwrap` took its children
with it (`--die-with-parent`), and SIGKILL of the whole PROCESS GROUP (`setsid pasta ...`, then `kill -9 -- -<pgid>`) left nothing alive. So every
sandbox is started as `pasta --config-net -- bwrap --die-with-parent ...` in its own process group and a timeout kills the group, not one pid.
`pasta` must exist on the machine (refuse to run without it). Not measured: an interactive login (terminal attached) through `pasta`.

### F17 addendum: pasta's DEFAULT port forwarding must be switched off (MEASURED by the Opus reviewer and re-measured by the controller)

With `pasta --config-net --` alone, a listener on the HOST's `127.0.0.1` was reachable from inside the sandbox (`CONNECTED`), and a listener
started inside the sandbox appeared on the host on all interfaces. The defaults forward ports both ways and map the gateway to the host's loopback.
Measured fix: `pasta --config-net -t none -u none -T none -U 53 --no-map-gw --`: the host loopback listener is refused (`ConnectionRefusedError`),
DNS still works (UDP 53 forwarded to the host resolver stub), and an HTTPS request to the model API host still reaches it; pasta prints a harmless
"Couldn't get any nameserver address" warning. Also measured: SIGHUP of the runner (closing the owner's terminal) leaves a `setsid` sandbox running
unless the runner handles SIGHUP and SIGQUIT and kills the group; a SIGKILL of the runner itself cannot be handled and leaves the sandbox running
until the harness ends (Claude by `--max-turns`, agy by `--print-timeout`): a residual risk to state to the owner, with no mechanism found (`timeout`
on this machine is uutils 0.10.0 and does not kill a process group).

Measured by the final whole-branch reviewer (2026-11-29), with the flags above: a harmless listener bound to ALL host interfaces (`0.0.0.0`) was
CONNECTED from inside the sandbox through the host's container-bridge address (`docker0`), but refused through `127.0.0.1` and through the
host's main interface address (pasta copies that address into its namespace). So the sandbox can still reach host services bound to all
interfaces through a host address pasta does not copy; this is stated in the plan text and the protocol, and no fix was found (a filter would need
nftables or a different network helper).

## F13 Killing the sandbox kills what runs in it only with `--die-with-parent`: MEASURED

`bwrap ... --unshare-all -- sh -c 'sleep N'` with the outer `bwrap` process killed with SIGKILL: the inner `sleep` survived (an orphan inside
the sandbox, which for `agy` would be an agent running with all approvals). With `--die-with-parent` before the other options the inner
process was gone. So every sandbox command line starts with `--die-with-parent`, and a timeout kills the outer process.

## F14 Harness versions, for the results records: MEASURED

`claude --version` prints `2.1.332 (Claude Code)` and `agy --version` prints `1.5.19`; both run inside the sandbox without a login and
without a model call. `agy --help` lists `--print-timeout` ("optional time limit for print mode; 0 waits until the turn completes"): use it
for `agy` sessions as well as the outer timeout (there is no turn-limit flag for `agy`). The value is a Go duration and the unit is REQUIRED: `--print-timeout 540` is rejected ("missing unit in duration"), `--print-timeout 540s` works (measured 2026-11-29).

## F11 The quota or login stop signature: NOT OBSERVED

Not provoked. A login failure in `agy` prints "Authentication required" and a URL and, in a print run without standard input closed, can wait for
input: every run must close standard input and carry a timeout.

## F12 `MIN_BUN_VERSION`: MEASURED

Bun 1.4.4 is the only version available; it ignores an unknown flag silently (`bun --no-such-flag run x.ts` ran and exited 0), and a
`tsconfig.json` with a `paths` remap in the working directory does not change how a script elsewhere resolves its imports (measured, so
`--tsconfig-override` has no observable effect and is kept as defence in depth). The floor is `1.4.4`.

End of the plan two c task zero facts for the agent mailbox.
