#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { addContract } from "./add.ts";
import { writeFileAtomic } from "./atomic.ts";
import { checkLockfile, formatReport } from "./check.ts";
import { ConfigError, parseHeaders, parseTimeout, resolveEndpoint } from "./config.ts";
import { diffContract } from "./diff.ts";
import { formatDiff, isDiffFormat } from "./diff-format.ts";
import { EXIT } from "./exit.ts";
import { canonicalJson } from "./json.ts";
import { emptyLockfile, FUNCTION_NAME, LOCKFILE_NAME, parseLockfile, serializeLockfile, type Lockfile } from "./lockfile.ts";
import { isContractAddress } from "./strkey.ts";
import { isNetwork } from "./network.ts";
import { createRpcTransport, DEFAULT_TIMEOUT_MS, type RpcTransport } from "./rpc.ts";
import { planUpdate } from "./update.ts";
import { formatUpdateJson, formatUpdateMarkdown, formatUpdateText, isUpdateFormat } from "./update-report.ts";

const DEFAULT_REPORT_DIR = "wasmlock-report/";

const USAGE = `usage: wasmlock <command>

commands:
  validate [file]   check that a lockfile (default ${LOCKFILE_NAME}) is well formed
  check             read the live ledger and report whether each pin still holds
  diff <contract>   compare the pinned interface with the live code's interface
  add <contract>    read a live contract and pin it in the lockfile
  update [contract...]  re-pin the contracts that drifted and write a report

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

add options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME}); created when it does not exist
  --network <name>     mainnet or testnet; required to create a lockfile, else it must match the file
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --label <text>       a name for the contract
  --uses <a,b,...>     the functions you call; each must be one the contract exports
  --no-snapshot        store the interface digest only (diff then cannot compare against this pin)
  --force              replace an existing entry
  --dry-run            print the entry and write nothing
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

add exit codes: 0 pinned, 3 the contract could not be read completely (nothing is written),
4 usage, lockfile or configuration error, or a Stellar Asset Contract (it has no Wasm to pin)

update options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME})
  --network <name>     fail unless the lockfile is for this network (mainnet or testnet)
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --report-dir <path>  where report.json and report.md go (default ${DEFAULT_REPORT_DIR})
  --dry-run            write nothing; print what would change
  --format <format>    console summary: text (default) or json
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

update exit codes: 0 every drifted contract was updated or nothing needed updating, 3 a contract
could not be read completely or cannot be pinned (nothing is written for it), 4 usage, lockfile or
configuration error. update never exits 1: whether the change is acceptable is the pull request's decision.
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

function resolveTransport(values: { readonly rpc?: string | undefined; readonly timeout?: string | undefined }, lockfile: Lockfile): RpcTransport {
  return createRpcTransport({
    url: resolveEndpoint(values.rpc, process.env, lockfile.network),
    headers: parseHeaders(process.env["WASMLOCK_RPC_HEADERS"]),
    timeoutMs: parseTimeout(values.timeout, DEFAULT_TIMEOUT_MS),
  });
}

async function add(args: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        lockfile: { type: "string" },
        network: { type: "string" },
        rpc: { type: "string" },
        timeout: { type: "string" },
        label: { type: "string" },
        uses: { type: "string" },
        "no-snapshot": { type: "boolean" },
        force: { type: "boolean" },
        "dry-run": { type: "boolean" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  try {
    const [contractId, ...extra] = positionals;
    if (contractId === undefined || extra.length > 0) throw new ConfigError("add takes exactly one contract address");
    if (!isContractAddress(contractId)) throw new ConfigError(`${contractId} is not a valid contract address`);
    if (values.network !== undefined && !isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
    if (values.label !== undefined && values.label.trim() === "") throw new ConfigError("--label must not be empty");
    const uses = values.uses === undefined ? undefined : parseUses(values.uses);
    const path = values.lockfile ?? LOCKFILE_NAME;
    let lockfile: Lockfile;
    if (existsSync(path)) {
      lockfile = parseLockfile(readFileSync(path, "utf8"));
      if (values.network !== undefined && values.network !== lockfile.network) {
        throw new ConfigError(`--network ${values.network} does not match the lockfile (${lockfile.network})`);
      }
    } else {
      if (values.network === undefined || !isNetwork(values.network)) throw new ConfigError(`${path} does not exist: pass --network mainnet or --network testnet to create it`);
      lockfile = emptyLockfile(values.network);
    }
    const result = await addContract(lockfile, resolveTransport(values, lockfile), {
      id: contractId,
      ...(values.label !== undefined && { label: values.label.trim() }),
      ...(uses !== undefined && { uses }),
      snapshot: values["no-snapshot"] !== true,
      force: values.force === true,
    });
    if (result.status === "stellar-asset") {
      return fail(`${contractId} is a Stellar Asset Contract: it has no Wasm code to pin, so wasmlock does not pin it`);
    }
    if (result.status === "incomplete") {
      process.stderr.write(`${contractId} could not be read completely; nothing was written:\n${result.reasons.map((reason) => `  ${reason}`).join("\n")}\n`);
      return EXIT.incomplete;
    }
    for (const note of result.notes) process.stderr.write(`note: ${note}\n`);
    const { entry } = result;
    if (values["dry-run"] === true) {
      process.stdout.write(canonicalJson(entry));
      return EXIT.clean;
    }
    writeFileAtomic(path, serializeLockfile(result.lockfile));
    const label = entry.label === undefined ? "" : ` (${entry.label})`;
    process.stdout.write(
      `${result.replaced ? "replaced" : "added"} ${entry.id}${label} in ${path}\n` +
        `  code hash ${entry.wasmHash}\n  pinned at ledger ${String(entry.pinnedAt)} (code last modified ${String(entry.codeLedgerHint)}, instance ${String(entry.instanceLedgerHint)})\n` +
        `  interface ${entry.interface.digest}${entry.interface.snapshot === undefined ? " (digest only)" : ` (${String(entry.interface.snapshot.functions.length)} functions)`}\n`,
    );
    return EXIT.clean;
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

async function update(args: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...args],
      options: {
        lockfile: { type: "string" },
        network: { type: "string" },
        rpc: { type: "string" },
        timeout: { type: "string" },
        "report-dir": { type: "string" },
        "dry-run": { type: "boolean" },
        format: { type: "string" },
      },
      allowPositionals: true,
    });
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  const { values, positionals } = parsed;
  try {
    for (const id of positionals) if (!isContractAddress(id)) throw new ConfigError(`${id} is not a valid contract address`);
    const format = values.format ?? "text";
    if (!isUpdateFormat(format)) throw new ConfigError('--format must be "text" or "json"');
    const path = values.lockfile ?? LOCKFILE_NAME;
    const lockfile = parseLockfile(readFileSync(path, "utf8"));
    if (values.network !== undefined) {
      if (!isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
      if (values.network !== lockfile.network) {
        throw new ConfigError(`--network ${values.network} does not match the lockfile (${lockfile.network})`);
      }
    }
    const reportDir = values["report-dir"] ?? DEFAULT_REPORT_DIR;
    if (existsSync(reportDir) && !statSync(reportDir).isDirectory()) throw new ConfigError(`--report-dir ${reportDir} exists and is not a directory`);
    const dryRun = values["dry-run"] === true;
    const { report, lockfile: next } = await planUpdate(lockfile, positionals.length === 0 ? undefined : positionals, resolveTransport(values, lockfile), dryRun);
    const written: string[] = [];
    if (!dryRun && report.summary.updated > 0) {
      mkdirSync(reportDir, { recursive: true });
      writeFileAtomic(join(reportDir, "report.json"), formatUpdateJson(report));
      writeFileAtomic(join(reportDir, "report.md"), formatUpdateMarkdown(report));
      written.push(join(reportDir, "report.json"), join(reportDir, "report.md"));
      try {
        writeFileAtomic(path, serializeLockfile(next));
      } catch (error) {
        throw new Error(`the report was written but ${path} was not: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      written.push(path);
    }
    if (format === "json") {
      process.stdout.write(formatUpdateJson(report));
    } else {
      process.stdout.write(formatUpdateText(report));
      process.stdout.write(dryRun ? "dry run: nothing was written\n" : written.length === 0 ? "nothing was written\n" : `wrote ${written.join(", ")}\n`);
    }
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
  if (command === "add") return add(rest);
  if (command === "update") return update(rest);
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return EXIT.clean;
  }
  process.stderr.write(USAGE);
  return EXIT.usage;
}

process.exitCode = await main(process.argv.slice(2));
