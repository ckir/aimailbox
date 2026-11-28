// The process entry: the only file besides seam-real.ts that touches the process. It passes
// the arguments to `runCli`, prints what comes back and sets the exit code. A failure of the
// client itself (exit 3) goes to standard error; everything else goes to standard output.

import { runCli } from "./cli.ts";
import { realSeam } from "./seam-real.ts";

const result = await runCli(realSeam(), process.argv.slice(2));
const text = result.text.endsWith("\n") ? result.text : `${result.text}\n`;
if (result.exit === 3) process.stderr.write(text);
else process.stdout.write(text);
// the exit code is set, not forced, so the output is flushed first
process.exitCode = result.exit;
