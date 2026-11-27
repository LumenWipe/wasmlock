import { spawn } from "node:child_process";
import { startReplayServer } from "./replay-server.ts";

/**
 * Runs the built CLI against the replay server, offline:
 *   node test/support/replay-run.ts <fixture.json>... -- <cli args>
 * The CLI is started as `node dist/cli.js <cli args> --rpc <replay url>`; its exit code is ours.
 */
const argv = process.argv.slice(2);
const split = argv.indexOf("--");
const fixtures = argv.slice(0, split);
const cliArgs = argv.slice(split + 1);

const server = await startReplayServer(fixtures);
const child = spawn(process.execPath, ["dist/cli.js", ...cliArgs, "--rpc", server.url], { stdio: "inherit" });
const code = await new Promise<number>((resolve) => child.on("exit", (exit) => {
    resolve(exit ?? 1);
  }));
await server.close();
process.exitCode = code;
