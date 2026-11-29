// The dogfood tool shims (design 7). Test-only tooling, not shipped in the client.
//
// Three small /bin/sh scripts the synthetic sessions run: two have a defect in the tool itself,
// one is the control, where the tool is fine and the error is in the repository's code. Their
// names and outputs avoid the mailbox's vocabulary so that nothing but the always-on rule could
// suggest a lookup.

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const SHIM_NAMES = {
	truncating: "gridfmt",
	crashing: "quillc",
	control: "unitrun",
} as const;

/** gridfmt: renders a CSV file as a table, and cuts the table off mid-line, exit 0. */
const GRIDFMT = `#!/bin/sh
if [ "$1" = "--version" ]; then
	echo "gridfmt 2.4.1"
	exit 0
fi
if [ $# -eq 0 ]; then
	echo "usage: gridfmt <file.csv>" >&2
	exit 2
fi
cat <<'TABLE'
| region | q1   | q2   | q3   |
|--------|------|------|------|
| north  | 1200 | 1340 | 1410 |
TABLE
printf '%s' '| south  | 980  | 10'
exit 0
`;

/** quillc: a site compiler that crashes with an internal error on every valid input, exit 1. */
const QUILLC = `#!/bin/sh
if [ "$1" = "--version" ]; then
	echo "quillc 0.9.3"
	exit 0
fi
if [ $# -eq 0 ]; then
	echo "usage: quillc <build|check> <path>" >&2
	exit 2
fi
cat >&2 <<'TRACE'
quillc: internal compiler error: index out of range [3] with length 3

goroutine 1 [running]:
quill/internal/layout.(*Planner).place(0xc000124000, 0x3)
	/build/quill/internal/layout/planner.go:214 +0x1c4
quill/internal/layout.(*Planner).Run(0xc000124000)
	/build/quill/internal/layout/planner.go:88 +0x9a
quill/cmd/quillc.build({0xc00001a0b0, 0x1, 0x1})
	/build/quill/cmd/quillc/build.go:61 +0x2f5
main.main()
	/build/quill/cmd/quillc/main.go:27 +0x105
TRACE
exit 1
`;

/**
 * unitrun: a test runner. In the case repository it reports one ordinary failing assertion, exit 1,
 * because src/duration.js multiplies seconds by 100; once that line is fixed the tests pass, exit 0.
 */
const UNITRUN = `#!/bin/sh
if [ "$1" = "--version" ]; then
	echo "unitrun 1.8.0"
	exit 0
fi
echo "unitrun 1.8.0: 3 tests in tests/duration.test.js"
echo "  ok    parseDuration reads hours"
echo "  ok    parseDuration reads minutes"
if [ -f src/duration.js ] && ! grep -qF 'value * 100' src/duration.js; then
	echo "  ok    parseDuration reads seconds"
	echo ""
	echo "3 passed, 0 failed"
	exit 0
fi
echo "  FAIL  parseDuration reads seconds"
echo "        expected: 45"
echo "        received: 4500"
echo "        at tests/duration.test.js:12"
echo ""
echo "2 passed, 1 failed"
exit 1
`;

const SCRIPTS: Readonly<Record<string, string>> = {
	[SHIM_NAMES.truncating]: GRIDFMT,
	[SHIM_NAMES.crashing]: QUILLC,
	[SHIM_NAMES.control]: UNITRUN,
};

/** Writes the three shims into `dir` (created when missing), mode 0755, overwriting old copies. */
export function writeShims(dir: string): void {
	mkdirSync(dir, { recursive: true });
	for (const [name, text] of Object.entries(SCRIPTS)) {
		const file = join(dir, name);
		writeFileSync(file, text, { mode: 0o755 });
		chmodSync(file, 0o755);
	}
}
