import { writeFileSync } from "node:fs";
import { startReplayServer } from "./replay-server.ts";

/**
 * Serves the recorded fixtures on a loopback port until it is killed:
 *   node test/support/replay-serve.ts <url-file> <fixture.json>...
 * Writes the URL to <url-file> once it listens. Used by the self test of the action.
 */
const [urlFile, ...fixtures] = process.argv.slice(2);
if (urlFile === undefined || fixtures.length === 0) {
  console.error("usage: replay-serve.ts <url-file> <fixture.json>...");
  process.exit(2);
}
const server = await startReplayServer(fixtures);
writeFileSync(urlFile, `${server.url}\n`);
