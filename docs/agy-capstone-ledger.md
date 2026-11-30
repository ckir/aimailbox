# AGY-CAPSTONE ledger

One row per completed capstone review: an adversarial review of committed code by the agy
peer, with every finding measured by the driver before it was fixed. The range's right-hand
commit is the one that was reviewed and confirmed.

| Date       | Range                                                                                                                                                    | Rounds | Verdict                                                             | Evidence                                                                                                                                                                                                                                                                                                            |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-11-23 | 1832d1e..8233938 (toolchain scaffold)                                                                                                                    | 5      | ALIGNED, GREEN confirmed by the owner                               | Fold commits 78bbe87, e5fc0ff, d814313, 69148e5, 8233938. Round 5 was clean and narrowed to 8233938.                                                                                                                                                                                                                |
| 2026-11-23 | 54cfa2a..b060561 (toolchain tests and their placement)                                                                                                   | 5      | ALIGNED, GREEN confirmed by the owner                               | Fold commits bcb9065, 941ddee, 5dbe7c7, b060561; placement commit 2363944. Round 5 was clean and narrowed to b060561.                                                                                                                                                                                               |
| 2026-11-23 | 8248cb5..b7020c6 (second-audit tests)                                                                                                                    | 2      | ALIGNED, GREEN confirmed by the owner                               | Fold commit b7020c6; docs-only follow-up 9e22619. Round 2 found no defect in the test code.                                                                                                                                                                                                                         |
| 2026-11-23 | f78d7d8..4034060 (CODEOWNERS, SHA pins, commit-msg hook, local lefthook)                                                                                 | 4      | ALIGNED, GREEN confirmed by the owner                               | Fold commits 4f31e38, f3b6a52, 4034060 on top of 8dda991. Rounds 3 and 4 were clean.                                                                                                                                                                                                                                |
| 2026-11-23 | cd68f70..eb72824 (message-file check, wider CODEOWNERS)                                                                                                  | 2      | ALIGNED, GREEN confirmed by the owner                               | Fold commit eb72824 on top of f8e716f; comment-only follow-up c506136. Round 2 found no runtime defect.                                                                                                                                                                                                             |
| 2026-11-23 | eb72824..2864a53 (third-audit tests)                                                                                                                     | 2      | ALIGNED, GREEN confirmed by the owner                               | Fold commit 2864a53 on top of 4ef8467 and bd49af6. Round 2 was clean.                                                                                                                                                                                                                                               |
| 2026-11-23 | 2864a53..e663346 (four more CODEOWNERS entries)                                                                                                          | 0      | WAIVED by the owner, no review run                                  | Commit e663346: four CODEOWNERS lines and the matching test entries; removing any one entry fails two tests.                                                                                                                                                                                                        |
| 2026-11-23 | 49cd040..4b444fa (fake token generator without modulo)                                                                                                   | 0      | WAIVED by the owner, no review run                                  | Commit 4b444fa: fixes CodeQL alert js/biased-cryptographic-random in tests/toolchain/helpers.ts; CI and CodeQL pass on pull request 5.                                                                                                                                                                              |
| 2026-11-24 | 22c1d0a..80eb929 (mailbox core, plan 1)                                                                                                                  | 6      | ALIGNED, GREEN confirmed by the owner                               | Fold commits fc908ef (final review), eaafee9, 3afcabe, ac4e095, c24a870, bdb5cdd. Round 6 was clean. Reviewed as f19d1fd..860f84d before the branch was rewritten; every replayed commit has the tree of its original.                                                                                              |
| 2026-11-25 | 77f7fb7..27ee5c4 (mailbox core logic, plan 2a: text, tags, scanner, policy, render, detect, status)                                                      | 7      | Owner waived further rounds after round 7                           | Seven rounds; scanner gaps closed by family in folds ending at 4f6f3e6, then R44 to R46 after round 7 (fold 27ee5c4; documentation commits follow it). Fresh-corpus leaks: round 5 8 of 30, round 6 4 of 30, 0 of 30 false refusals. The fold that followed round 7 has no further peer round; the owner waived it. |
| 2026-11-28 | 0717464..c19ec8f (mailbox client state and flows, plan 2b: seam, store, context, policy and veto files, draft, send, lookup, read, status, command line) | 5      | ALIGNED, GREEN confirmed by the owner                               | Fold commits 8cac877, edb3eec, cf2b956, 358daa0, 74aadf4, b099635, c19ec8f on top of the final-review fixes 69f9438..cf81d7a; peer replies in .clavity/scratch/plan2b-capstone/reply-r1.md to reply-r5.md.                                                                                                          |
| 2026-11-30 | 58a779d..35d7b5e (mailbox setup, uninstall, launcher, always-on rule files and the dogfood tooling, plan 2c: src/client install files, scripts/dogfood)  | 4      | ALIGNED (agy GREEN in rounds 3 and 4), GREEN confirmed by the owner | Seams plan2c-capstone-r1..r4; fold commits ad2727a, c59274b, 9ef82fa, 426d04a, 3a16d27, e05fa50, 2a76eb4, fc24ff1, 3791df9, abe055b, 8d5d0d4, 35d7b5e. See the notes below.                                                                                                                                         |

## Notes for the 2026-11-23 review

- Findings: 16 across rounds 1 to 4 and one design consult; 13 fixed, 3 settled by owner rulings.
- Owner rulings: the git hooks stay fast working-tree checks and CI is the authoritative gate;
  `gitleaks:allow` comments stay honoured; the secret scan's known limits are accepted (binary
  files, annotated tag messages, submodule contents, secrets split across commits).
- Discarded below the floor: untracked files that are never staged are not scanned (they
  cannot be committed without passing the staged scan); `just check` stops at the first
  failing recipe (no check is lost).
- Not covered by the clean round: CI had not yet run on GitHub; round 5 reviewed only the last
  commit; Windows was not tested.
- The design consult and rounds 2 to 5 ran in the same agy conversation (shared context).

## Notes for the 2026-11-23 review of the toolchain tests

- Findings: 15 across rounds 1 to 4; 12 fixed in the test code, 3 were wording errors by the
  driver in commit messages, a pull request description and a review brief.
- Owner rulings: where the toolchain suite runs was negotiated with the review peer and
  approved (full gate in `just check` and CI; fast gate on every push; the suite on push only
  when a tooling file changes).
- Round 5 asked only whether the test code is correct. Looking for further one-line
  weakenings of the recipes that survive the suite was handed to the test audit.
- Not covered by the clean round: the last two commits had not run in CI; the suite needs git
  2.32 or newer; all rounds ran in the same peer conversation (shared context).

## Notes for the 2026-11-23 review of the second-audit tests

- Findings: 5 across two rounds. Fixed: the CI workflow tests ran only in the toolchain suite,
  so a downgraded workflow passed its own CI (they now run in the fast gate); the download
  test did not check the pins were used; the setup test broke with wrapper-script tools; a
  stale path in `docs/accepted-boundaries.md`. One was inaccurate wording by the driver in the
  audit ledger, corrected there.
- Ran in a fresh peer conversation, separate from the earlier reviews.
- Not covered by the clean round: the docs-only commit 9e22619 was made after it; round 2 was
  narrowed to the fix commit; a pull request that weakens the workflow and edits its tests
  together is stopped only by review and branch protection.

## Notes for the 2026-11-23 review of the hardening changes

- Findings: 7 across rounds 1 and 2, all reproduced. lefthook pastes hook arguments into
  shell commands unescaped, so the first commit-msg hook could run a command hidden in a
  directory name; two attempts at quoting failed under test. After a design consult the owner
  chose to carry the path in an environment variable exported by `.lefthook/rc.sh`.
  `bun run --bun lefthook` fell back to a lefthook on PATH, so the pin is now by path.
- Round 3 was clean; one case the peer set aside (rc.sh missing plus a preset variable) was
  reproduced and closed before round 4, which was also clean.
- Not covered by the clean rounds: rounds 3 and 4 were narrowed to one commit each; CODEOWNERS
  enforcement depends on branch protection, which is not set; not tested on macOS or Windows.

## Notes for the message-file check review (cd68f70..eb72824)

- Findings: 2 across rounds 1 and 2. Round 1: with `CDPATH` exported, the directory comparison
  refused a message file given by absolute path (fixed in eb72824, which also refuses a
  symbolic link). Round 2: the driver overstated that bug's impact; an ordinary `git commit`
  was never affected. The test comment is corrected in c506136; the commit message of eb72824
  still carries the overstatement.
- Not covered by the clean round: round 2 was narrowed to eb72824; c506136 (a comment) was not
  reviewed; not tested on macOS or Windows.
- Known and accepted: `JUST_DRY_RUN=true` or an exported shell function named `cd` in the
  developer's own shell can defeat the local commit-msg check; CI is unaffected.
- Not added: `package.json`, `bun.lock`, `biome.json` and `tsconfig.json` are outside
  CODEOWNERS; the owner chose the list of owned paths.

## Notes for the review of the third-audit tests (eb72824..2864a53)

- Findings: 4 in round 1, all reproduced and fixed in 2864a53 (test code only): the
  CODEOWNERS matcher did not let `**/` match zero directories; a workflow-level or job-level
  default shell, `set +o errexit` and `set +xe`, and a job `container` or `services` image
  were not checked. Nine mutants go red. Round 2 found nothing.
- Not covered by the clean round: round 2 was narrowed to 2864a53; not tested on macOS or
  Windows.
- Discarded below the floor: `set -x +e` would pass the script check (no CI script uses
  `set`); the matcher treats `/dir/*` as covering nested files, which only makes the test
  stricter than GitHub.
- Known: the commit message of 4ef8467 said the job had no custom shell when only the steps
  were checked; 2864a53 closes it. The check that no CI script contains `||` is deliberately
  blunt and fails closed.

## Notes for the review of the mailbox core (22c1d0a..80eb929)

- Findings: the final whole-branch review found one critical defect (a table row version that
  was not stable under a second removal of a leading `v`); rounds 1 to 4 found real defects in
  tool addresses, duplicate rows and tags, `countMatches`, the go and npm name rules, and twice in
  the `gopkg.in` canonical form (a fold of round 3 newly refused valid names, fixed in round 4 by
  one self-checked element rule); round 5 found test-side gaps only and one quadratic loop
  already fixed; round 6 found nothing.
- Shared context: all six rounds ran in one peer conversation, so no round was independent of
  the earlier ones. The peer ran no code; every finding and every suggested fix was measured by
  the driver, and two findings were rejected by a mutant.
- The documents-only commit fba756b (a line in `TODO.md`) came after the reviewed range. The
  marker records 80eb929, the replayed form of the reviewed tip 860f84d.
- Known and parked: strict-fault tests assert only that a result is not ok; default-ignorable
  characters survive the forbidden-character rule of spec 7.1 (the owner decided on 2026-11-24 to
  forbid them, landing with plan 2); no box for legacy npm names with `! ' ( ) *` or for dotless
  `tool` hosts; `gopkg.in/pkg.v2.foo.v3` is refused although Go accepts it; a combining mark
  splits a word under 12.5.
- Not covered: storage and HTTP round trips, case-insensitive file systems, Unicode-version
  skew between client and service, randomised property tests of the non-address modules (the
  last is added before the test audit).

## Notes for the 2026-11-28 review of plan 2b

- Findings: round 1 two (a draft forgot an unparsable remote of its origin; the draft prune on open
  needed write access), round 2 one (the best-effort prune swallowed every SQLite error, caused by
  the round-1 fold), round 3 six (three folded: a text blamed the policy file for an unresolvable
  directory, a test, comments; three stood down), round 4 nine (recovered from the peer's reply
  file after its quota stopped it: the dangling-symlink veto, the veto before an unresolvable
  directory, three weak tests and the standard-input deadline were folded; four stood down), round 5
  none. Every finding and every suggested fix was measured by the driver; the peer ran no code.
- Owner rulings: round 4 ruled that a standard input that never closes gets a 30 s read deadline
  (`LIMITS.stdinReadMs`, `[PROPOSED, UNMEASURED]`); the dangling-symlink veto boundary ruled earlier
  (R8b) was overturned by the review (R25); the agy quota stopped the review three times and the
  owner restored it each time.
- Rejected by measurement or spec: a vanished origin losing its veto (spec revision note R3-3); the
  re-scan at `send` ignoring a context outcome (spec 9.6 rule 4: the scan at publish); a read-only
  foreign database opening as ok (measured: it is unreadable); BUSY, LOCKED and CANTOPEN untested
  (a mutant turns the classification test red).
- Discarded below the floor: an expired draft in a read-only store exits 3 not 1; a consumer that
  closes the pipe early gets a broken-pipe result (output is bounded); `homeDirs` may hold `/`
  (the scanner skips it); the cosmetic `policy show` and `policy allow` texts after an unresolvable
  rule; `status` and `policy show` do not print the decision's own problem.
- Round 5 returned its verdict through the peer's own reply file after its last step ended on a tool
  step; the file passed the terminal-token and echo checks.
- Not covered by the clean round: the peer did not read every test file line by line; what Antigravity
  gives `draft` on standard input is unmeasured (the Claude Code Bash tool gives /dev/null); macOS
  case handling and a real two-process first creation of the store were not run.
- The documents-only commits after the reviewed tip (the TODO.md items, the plan amendments and
  this ledger row) are not part of the reviewed range; the marker records c19ec8f.

## Notes for the 2026-11-30 review of plan 2c

- Findings: round 1: 10 (one critical: a process group left the live set when its leader exited, so a stop signal missed a running sandbox; the
  sandbox ran as uid 0 under pasta; a symlinked or special results file crashed or hung the runner; a stale rule file passed the preflight;
  dry run and real run disagreed when a directory was a file; `uninstall --harness none` refused a foreign launcher; `countStore` counted a
  foreign database as empty); round 2: 3 important and 2 minor, plus two points from the open questions; round 3: 3 minor, plus two
  points; round 4: 1 minor, plus one point (the agy login step ran before the overlay listing was shown). Every finding was measured by the
  driver before it was folded.
- Round 3 and round 4 returned `[VERDICT: GREEN]`. After round 3 agy hit its quota (reset about three hours later); the folds of
  round 3 (`fc24ff1`, `3791df9`, `abe055b`) were first reviewed by an independent Opus reader and then by agy in the narrow round 4. The two
  commits after round 4 (`8d5d0d4`, `35d7b5e`: the login listing and three test gaps) were reviewed by an independent reader, not by agy.
- Not fixed, recorded in `.clavity/local-anomalies.md` (reachable, disclosed in `docs/dogfood-protocol.md`): a lookup written with a command
  substitution argument is not counted by the scorer (biases rates downward); the sandbox's output is read without a byte cap; `run.ts`
  without `--yes` skips the layout checks and prints planned counts; under an unwritable directory `uninstall --dry-run` cannot predict a
  permission stop; a symlink loop above a configured directory stops with exit 3 where the other checks refuse; two cosmetic report headers.
- Owner rulings (in the plan ledger, not committed): task 0 (facts) stopped on the `agy` login; the owner chose a private keyring; the
  false-alarm rule is the staged rule per harness; the `agy` suite runs in a bubblewrap sandbox; the overlay exposure is disclosed, not narrowed.
- Not covered by the clean round: the real `agy` login through `pasta` and `setsid`, the JSON of a `--max-turns` or `--print-timeout` stop,
  whether `claude --resume` keeps the session id, and whether `aimailbox status` exits 0 inside the real sandbox were not run (they need paid
  sessions the owner has not started); the peer did not run the suite.
- The documents-only commits after the reviewed tip (this ledger row) are not part of the reviewed range; the marker records 35d7b5e.
