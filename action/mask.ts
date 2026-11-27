import { maskCommands } from "./glue.ts";

for (const command of maskCommands(process.env["WASMLOCK_RPC_HEADERS"] ?? "")) process.stdout.write(`${command}\n`);
