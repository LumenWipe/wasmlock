import { readFileSync } from "node:fs";
import { releaseNotes } from "./check-release.ts";

/**
 * Prints the notes of a release, which are the body of its section in `CHANGELOG.md`:
 *
 *   bun scripts/release-notes.ts <version> [changelog]
 *
 * The version is written without the `v` (for example `0.1.0`). Exits 1 when the changelog has no
 * such section and 2 for a usage error.
 */
if (import.meta.main) {
  const [version, path = "CHANGELOG.md", ...rest] = process.argv.slice(2);
  if (version === undefined || rest.length > 0) {
    console.error("usage: bun scripts/release-notes.ts <version> [changelog]");
    process.exit(2);
  }
  const notes = releaseNotes(readFileSync(path, "utf8"), version);
  if (notes === undefined || notes === "") {
    console.error(`release-notes: ${path} has no notes for ${version}`);
    process.exit(1);
  }
  process.stdout.write(`${notes}\n`);
}
