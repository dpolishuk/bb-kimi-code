import { writeFileSync } from "node:fs";
import { join } from "node:path";

// A fake `kimi` executable for tests: dropped into a temp bin dir that the
// test puts first on PATH, so the provider-CLI process boundary is a real
// spawn of this script instead of the installed kimi. The `process.execPath`
// shebang keeps the script runnable even when PATH holds only the temp dir.
export function writeFakeKimi(binDir: string, body: string): void {
  writeFileSync(join(binDir, "kimi"), `#!${process.execPath}\n${body}`, {
    mode: 0o755,
  });
}
