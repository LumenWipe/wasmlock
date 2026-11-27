import { maskCommands } from "./glue.ts";

// The headers of the RPC provider and the token of the GitHub API are secrets: mask both, whole and in parts, before any other step runs.
for (const secret of [process.env["WASMLOCK_RPC_HEADERS"] ?? "", process.env["WASMLOCK_ACTION_TOKEN"] ?? ""]) {
  for (const command of maskCommands(secret)) process.stdout.write(`${command}\n`);
}
