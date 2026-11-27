#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { checkLockfile, formatReport } from "./check.ts";
import { ConfigError, parseHeaders, parseTimeout, resolveEndpoint } from "./config.ts";
import { diffContract } from "./diff.ts";
import { formatDiff, isDiffFormat } from "./diff-format.ts";
import { EXIT } from "./exit.ts";
import { FUNCTION_NAME, LOCKFILE_NAME, parseLockfile } from "./lockfile.ts";
import { isContractAddress } from "./strkey.ts";
import { isNetwork } from "./network.ts";
import { createRpcTransport, DEFAULT_TIMEOUT_MS } from "./rpc.ts";

const USAGE = `usage: wasmlock <command>

commands:
  validate [file]   check that a lockfile (default ${LOCKFILE_NAME}) is well formed
  check             read the live ledger and report whether each pin still holds
  diff <contract>   compare the pinned interface with the live code's interface

check options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME})
  --network <name>     fail unless the lockfile is for this network (mainnet or testnet)
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --json               print the report as JSON
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

exit codes: 0 all clean, 1 drift, 2 pending, 3 incomplete, 4 usage or lockfile error

diff options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME})
  --network <name>     fail unless the lockfile is for this network (mainnet or testnet)
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --format <format>    text (default), json or md (a pull request section)
  --uses <a,b,...>     the functions you call, replacing the lockfile's uses for this run
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

diff exit codes: 0 nothing breaking, 1 a breaking or potentially breaking change,
3 incomplete (nothing could be compared), 4 usage, lockfile or configuration error

Further commands arrive in later releases.
`;

function fail(message: string): number {
  process.stderr.write(`${message}\n`);
  return EXIT.usage;
}

async function check(args: readonly string[]): Promise<number> {
  let values;
  try {
    ({ values } = parseArgs({
      args: [...args],
      options: {
        lockfile: { type: "string" },
        network: { type: "string" },
        rpc: { type: "string" },
        json: { type: "boolean" },
        timeout: { type: "string" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  try {
    const lockfile = parseLockfile(readFileSync(values.lockfile ?? LOCKFILE_NAME, "utf8"));
    if (values.network !== undefined) {
      if (!isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
      if (values.network !== lockfile.network) {
        throw new ConfigError(`--network ${values.network} does not match the lockfile (${lockfile.network})`);
      }
    }
    const transport = createRpcTransport({
      url: resolveEndpoint(values.rpc, process.env, lockfile.network),
      headers: parseHeaders(process.env["WASMLOCK_RPC_HEADERS"]),
      timeoutMs: parseTimeout(values.timeout, DEFAULT_TIMEOUT_MS),
    });
    const report = await checkLockfile(lockfile, transport);
    process.stdout.write(values.json === true ? `${JSON.stringify(report, null, 2)}\n` : formatReport(report));
    return report.exitCode;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** The `--uses` value: a comma separated list of function names. */
function parseUses(text: string): string[] {
  const names = text.split(",").map((name) => name.trim());
  const bad = names.find((name) => !FUNCTION_NAME.test(name));
  if (bad !== undefined) throw new ConfigError(`--uses: "${bad}" is not a valid function name`);
  return names;
}

async function diff(args: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        lockfile: { type: "string" },
        network: { type: "string" },
        rpc: { type: "string" },
        format: { type: "string" },
        uses: { type: "string" },
        timeout: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  try {
    const [contractId, ...extra] = positionals;
    if (contractId === undefined || extra.length > 0) throw new ConfigError("diff takes exactly one contract address");
    if (!isContractAddress(contractId)) throw new ConfigError(`${contractId} is not a valid contract address`);
    const format = values.format ?? "text";
    if (!isDiffFormat(format)) throw new ConfigError('--format must be "text", "json" or "md"');
    const uses = values.uses === undefined ? undefined : parseUses(values.uses);
    const lockfile = parseLockfile(readFileSync(values.lockfile ?? LOCKFILE_NAME, "utf8"));
    if (values.network !== undefined) {
      if (!isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
      if (values.network !== lockfile.network) {
        throw new ConfigError(`--network ${values.network} does not match the lockfile (${lockfile.network})`);
      }
    }
    const transport = createRpcTransport({
      url: resolveEndpoint(values.rpc, process.env, lockfile.network),
      headers: parseHeaders(process.env["WASMLOCK_RPC_HEADERS"]),
      timeoutMs: parseTimeout(values.timeout, DEFAULT_TIMEOUT_MS),
    });
    const report = await diffContract(lockfile, contractId, transport, uses);
    process.stdout.write(formatDiff(report, format));
    return report.exitCode;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

function validate(file: string | undefined): number {
  try {
    const lockfile = parseLockfile(readFileSync(file ?? LOCKFILE_NAME, "utf8"));
    process.stdout.write(`ok: ${String(lockfile.contracts.length)} contract(s) on ${lockfile.network}\n`);
    return EXIT.clean;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "validate") return validate(rest[0]);
  if (command === "check") return check(rest);
  if (command === "diff") return diff(rest);
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return EXIT.clean;
  }
  process.stderr.write(USAGE);
  return EXIT.usage;
}

process.exitCode = await main(process.argv.slice(2));
