import { readFileSync, writeFileSync } from "node:fs";
import { startFakeGitHub } from "./github-fake.ts";

/**
 * Serves the fake GitHub API on a loopback port until it is killed:
 *   node test/support/github-serve.ts <url-file> <token> <head-sha> <lockfile-path>
 * The default branch holds the lockfile at that path (relative to the working directory) at the
 * given commit. Writes the URL to <url-file> once it listens. `GET /__fake/writes` lists every
 * request that was not a read. Used by the self test of the action.
 */
const [urlFile, token, headSha, lockfile] = process.argv.slice(2);
if (urlFile === undefined || token === undefined || headSha === undefined || lockfile === undefined) {
  console.error("usage: github-serve.ts <url-file> <token> <head-sha> <lockfile-path>");
  process.exit(2);
}
const fake = await startFakeGitHub({ token, headSha, files: { [lockfile]: readFileSync(lockfile, "utf8") } });
writeFileSync(urlFile, `${fake.url}\n`);
