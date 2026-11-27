#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { LOCKFILE_NAME, parseLockfile } from "./lockfile.ts";

const USAGE = `usage: wasmlock <command>

commands:
  validate [file]   check that a lockfile (default ${LOCKFILE_NAME}) is well formed

Further commands arrive in later releases.
`;

function main(argv: readonly string[]): number {
  const [command, file] = argv;
  if (command === "validate") {
    try {
      const lockfile = parseLockfile(readFileSync(file ?? LOCKFILE_NAME, "utf8"));
      process.stdout.write(`ok: ${String(lockfile.contracts.length)} contract(s) on ${lockfile.network}\n`);
      return 0;
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      return 4;
    }
  }
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return 0;
  }
  process.stderr.write(USAGE);
  return 4;
}

process.exitCode = main(process.argv.slice(2));
