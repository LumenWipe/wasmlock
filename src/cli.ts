#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { addContract, addContracts, type ContractOutcome } from "./add.ts";
import { collectTargets, MAX_CONTRACTS, MAX_FILE_BYTES, readAddressFile } from "./add-targets.ts";
import { writeFileAtomic } from "./atomic.ts";
import { checkLockfile, formatReport } from "./check.ts";
import { ConfigError, parseHeaders, parseTimeout, resolveEndpoint } from "./config.ts";
import { diffContract } from "./diff.ts";
import { diffPending } from "./diff-pending.ts";
import { formatDiff, isDiffFormat } from "./diff-format.ts";
import { EXIT } from "./exit.ts";
import { canonicalJson } from "./json.ts";
import { emptyLockfile, FUNCTION_NAME, LOCKFILE_NAME, parseLockfile, serializeLockfile, type Lockfile } from "./lockfile.ts";
import { isContractAddress } from "./strkey.ts";
import { forTerminal, linesForTerminal, textForTerminal } from "./untrusted.ts";
import { isNetwork } from "./network.ts";
import { createRpcTransport, DEFAULT_TIMEOUT_MS, type RpcTransport } from "./rpc.ts";
import { loadRules, RULES_FILE_NAME, RULE_NAME } from "./rules.ts";
import { planUpdate } from "./update.ts";
import { VERSION } from "./version.ts";
import { formatUpdateJson, formatUpdateMarkdown, formatUpdateText, isUpdateFormat } from "./update-report.ts";

const DEFAULT_REPORT_DIR = "wasmlock-report/";

const USAGE = `usage: wasmlock <command>
       wasmlock --version | -V   print the version of wasmlock and exit

commands:
  validate [file]   check that a lockfile (default ${LOCKFILE_NAME}) is well formed
  check             read the live ledger and report whether each pin still holds
  diff <contract>   compare the pinned interface with the live code's interface
  diff --pending [contract]  compare it with the code of a pending upgrade (the candidate)
  add <contract>...  read live contracts and pin them in the lockfile
  update [contract...]  re-pin the contracts that drifted and write a report

check options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME})
  --network <name>     fail unless the lockfile is for this network (mainnet or testnet)
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --rules <path>       the pending-upgrade rules (default ${RULES_FILE_NAME} next to the lockfile, when it exists)
  --json               print the report as JSON
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

exit codes: 0 all clean, 1 drift, 2 pending (an upgrade is announced, not yet applied), 3 incomplete,
4 usage or lockfile error. When mixed, drift wins over pending over incomplete.

diff options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME})
  --network <name>     fail unless the lockfile is for this network (mainnet or testnet)
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --format <format>    text (default), json or md (a pull request section)
  --uses <a,b,...>     the functions you call, replacing the lockfile's uses for this run
  --pending            diff against the candidate code of a pending upgrade; the contract is optional
                       when exactly one contract of the lockfile is pending
  --rules <path>       the pending-upgrade rules (default ${RULES_FILE_NAME} next to the lockfile, when it exists)
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

diff exit codes: 0 nothing breaking, 1 a breaking or potentially breaking change,
3 incomplete (nothing could be compared), 4 usage, lockfile or configuration error

add takes one or more contract addresses, and --from <file> adds the addresses of a file.

add options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME}); created when it does not exist
  --network <name>     mainnet or testnet; required to create a lockfile, else it must match the file
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --from <file>        read contract addresses from a file: one per line, an optional label after
                       whitespace, blank lines and lines starting with # ignored (at most ${String(MAX_CONTRACTS)}
                       contracts and ${String(MAX_FILE_BYTES / 1024)} KiB)
  --label <text>       a name for the contract (one address only; in a file, write it after the address)
  --uses <a,b,...>     the functions you call; each must be one the contract exports (every contract of the run)
  --pending <a,b,...>  pending-upgrade rules to record for the contract (a preset or a rule in the rules file)
  --rules <path>       the pending-upgrade rules (default ${RULES_FILE_NAME} next to the lockfile, when it exists)
  --no-snapshot        store the interface digest only (diff then cannot compare against this pin)
  --force              replace an existing entry
  --all-or-nothing     with several contracts, write nothing unless every one was pinned
  --dry-run            print the entry (several contracts: one line each) and write nothing
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

add exit codes: 0 pinned, 3 the contract could not be read completely (nothing is written),
4 usage, lockfile or configuration error, or a Stellar Asset Contract (it has no Wasm to pin).
With several contracts: one line each and a summary; 0 only when every contract was pinned or
replaced, 3 when any was not (the others are still written, unless --all-or-nothing), 4 for a bad
address or a bad line of the file (all are listed, nothing is read or written).

update options:
  --lockfile <path>    the lockfile (default ${LOCKFILE_NAME})
  --network <name>     fail unless the lockfile is for this network (mainnet or testnet)
  --rpc <url>          the RPC endpoint (else WASMLOCK_RPC_URL, else the public default)
  --report-dir <path>  where report.json and report.md go (default ${DEFAULT_REPORT_DIR})
  --rules <path>       the pending-upgrade rules (default ${RULES_FILE_NAME} next to the lockfile, when it exists)
  --dry-run            write nothing; print what would change
  --format <format>    console summary: text (default) or json
  --timeout <ms>       per-request timeout (default ${String(DEFAULT_TIMEOUT_MS)})

A contract with a pending upgrade is left as it is and listed as unchanged with a note.

update exit codes: 0 every drifted contract was updated or nothing needed updating, 3 a contract
could not be read completely or cannot be pinned (nothing is written for it), 4 usage, lockfile or
configuration error. update never exits 1: whether the change is acceptable is the pull request's decision.
`;

function fail(message: string): number {
  // An error message can echo a lockfile value, a ledger value or an RPC answer: never write it raw.
  process.stderr.write(`${linesForTerminal(message)}\n`);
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
        rules: { type: "string" },
        timeout: { type: "string" },
      },
      allowPositionals: false,
    }));
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
  try {
    const lockfilePath = values.lockfile ?? LOCKFILE_NAME;
    const lockfile = parseLockfile(readFileSync(lockfilePath, "utf8"));
    if (values.network !== undefined) {
      if (!isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
      if (values.network !== lockfile.network) {
        throw new ConfigError(`--network ${values.network} does not match the lockfile (${lockfile.network})`);
      }
    }
    const rules = loadRules(lockfilePath, values.rules);
    const transport = createRpcTransport({
      url: resolveEndpoint(values.rpc, process.env, lockfile.network),
      headers: parseHeaders(process.env["WASMLOCK_RPC_HEADERS"]),
      timeoutMs: parseTimeout(values.timeout, DEFAULT_TIMEOUT_MS),
    });
    const report = await checkLockfile(lockfile, transport, rules);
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

/** The `--pending` value of `add`: a comma separated list of rule names. */
function parseRuleNames(text: string): string[] {
  const names = text.split(",").map((name) => name.trim());
  const bad = names.find((name) => !RULE_NAME.test(name));
  if (bad !== undefined) throw new ConfigError(`--pending: "${bad}" is not a valid rule name`);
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
        pending: { type: "boolean" },
        rules: { type: "string" },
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
    const wantPending = values.pending === true;
    if (extra.length > 0 || (contractId === undefined && !wantPending)) throw new ConfigError("diff takes exactly one contract address");
    if (contractId !== undefined && !isContractAddress(contractId)) throw new ConfigError(`${contractId} is not a valid contract address`);
    const format = values.format ?? "text";
    if (!isDiffFormat(format)) throw new ConfigError('--format must be "text", "json" or "md"');
    const uses = values.uses === undefined ? undefined : parseUses(values.uses);
    const lockfilePath = values.lockfile ?? LOCKFILE_NAME;
    const lockfile = parseLockfile(readFileSync(lockfilePath, "utf8"));
    if (values.network !== undefined) {
      if (!isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
      if (values.network !== lockfile.network) {
        throw new ConfigError(`--network ${values.network} does not match the lockfile (${lockfile.network})`);
      }
    }
    const rules = loadRules(lockfilePath, values.rules);
    const transport = createRpcTransport({
      url: resolveEndpoint(values.rpc, process.env, lockfile.network),
      headers: parseHeaders(process.env["WASMLOCK_RPC_HEADERS"]),
      timeoutMs: parseTimeout(values.timeout, DEFAULT_TIMEOUT_MS),
    });
    if (wantPending) {
      const outcome = await diffPending(lockfile, contractId, transport, uses, rules);
      if (outcome.kind === "none") {
        process.stderr.write(`${linesForTerminal(outcome.message)}\n`);
        return outcome.exitCode;
      }
      process.stdout.write(formatDiff(outcome.report, format));
      return outcome.report.exitCode;
    }
    if (contractId === undefined) throw new ConfigError("diff takes exactly one contract address");
    const report = await diffContract(lockfile, contractId, transport, uses, rules);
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
        pending: { type: "string" },
        rules: { type: "string" },
        from: { type: "string" },
        "all-or-nothing": { type: "boolean" },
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
  if (values.from !== undefined || positionals.length > 1) return addMany(values, positionals);
  try {
    const [contractId] = positionals;
    if (contractId === undefined) throw new ConfigError("add takes one or more contract addresses, or --from <file>");
    if (!isContractAddress(contractId)) throw new ConfigError(`${contractId} is not a valid contract address`);
    if (values.network !== undefined && !isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
    if (values.label !== undefined && values.label.trim() === "") throw new ConfigError("--label must not be empty");
    const uses = values.uses === undefined ? undefined : parseUses(values.uses);
    const pending = values.pending === undefined ? undefined : parseRuleNames(values.pending);
    const path = values.lockfile ?? LOCKFILE_NAME;
    const rules = loadRules(path, values.rules);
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
      ...(pending !== undefined && { pending }),
      rules,
      snapshot: values["no-snapshot"] !== true,
      force: values.force === true,
    });
    if (result.status === "stellar-asset") {
      return fail(`${contractId} is a Stellar Asset Contract: it has no Wasm code to pin, so wasmlock does not pin it`);
    }
    if (result.status === "incomplete") {
      process.stderr.write(`${contractId} could not be read completely; nothing was written:\n${result.reasons.map((reason) => `  ${textForTerminal(reason)}`).join("\n")}\n`);
      return EXIT.incomplete;
    }
    for (const note of result.notes) process.stderr.write(`note: ${textForTerminal(note)}\n`);
    for (const warning of result.warnings) process.stderr.write(`warning: ${textForTerminal(warning)}\n`);
    const { entry } = result;
    if (values["dry-run"] === true) {
      process.stdout.write(canonicalJson(entry));
      return EXIT.clean;
    }
    writeFileAtomic(path, serializeLockfile(result.lockfile));
    const label = entry.label === undefined ? "" : ` (${forTerminal(entry.label)})`;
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

interface AddValues {
  readonly lockfile?: string | undefined;
  readonly network?: string | undefined;
  readonly rpc?: string | undefined;
  readonly timeout?: string | undefined;
  readonly label?: string | undefined;
  readonly uses?: string | undefined;
  readonly pending?: string | undefined;
  readonly rules?: string | undefined;
  readonly from?: string | undefined;
  readonly "all-or-nothing"?: boolean | undefined;
  readonly "no-snapshot"?: boolean | undefined;
  readonly force?: boolean | undefined;
  readonly "dry-run"?: boolean | undefined;
}

/** What one contract of a run is called in the output: its address and, in inert text, its label. */
const named = (outcome: ContractOutcome): string => `${outcome.id}${outcome.label === undefined ? "" : ` (${forTerminal(outcome.label)})`}`;

/** The one line of a contract. Every value that is not fixed text goes through the terminal escaping. */
function outcomeLine(outcome: ContractOutcome, writing: boolean): string {
  if (outcome.status === "added" || outcome.status === "replaced") {
    const { entry } = outcome;
    const verb = writing ? outcome.status : outcome.status === "added" ? "would add" : "would replace";
    const shape = entry.interface.snapshot === undefined ? "digest only" : `${String(entry.interface.snapshot.functions.length)} functions`;
    return `${verb} ${named(outcome)}: code hash ${entry.wasmHash}, ${shape}${entry.archivedWhenPinned === true ? ", archived when pinned" : ""}`;
  }
  if (outcome.status === "skipped") return `skipped ${named(outcome)}: already in the lockfile, use --force to replace its entry`;
  if (outcome.status === "stellar-asset") return `failed ${named(outcome)}: a Stellar Asset Contract has no Wasm code to pin`;
  return `failed ${named(outcome)}: ${outcome.reasons.map((reason) => textForTerminal(reason).replaceAll("\n", " ")).join("; ")}`;
}

/** `add` for several contracts: the addresses of the command line and of `--from`, one session, one write. */
async function addMany(values: AddValues, positionals: readonly string[]): Promise<number> {
  try {
    if (values.network !== undefined && !isNetwork(values.network)) throw new ConfigError('--network must be "mainnet" or "testnet"');
    if (values.label !== undefined) {
      throw new ConfigError("--label names one contract: with several addresses or --from, write the label after the address (one per line in the file)");
    }
    const uses = values.uses === undefined ? undefined : parseUses(values.uses);
    const pending = values.pending === undefined ? undefined : parseRuleNames(values.pending);
    const { targets, problems } = collectTargets(positionals, values.from === undefined ? undefined : readAddressFile(values.from));
    if (problems.length > 0) {
      process.stderr.write(`${problems.map((problem) => `${problem}\n`).join("")}${String(problems.length)} problem(s) in the list of contracts; nothing was read or written\n`);
      return EXIT.usage;
    }
    if (targets.length === 0) throw new ConfigError(`${values.from === undefined ? "add" : "--from"} lists no contract address`);
    const path = values.lockfile ?? LOCKFILE_NAME;
    const rules = loadRules(path, values.rules);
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
    const result = await addContracts(lockfile, resolveTransport(values, lockfile), {
      items: targets.map(({ id, label }) => ({ id, ...(label !== undefined && { label }) })),
      ...(uses !== undefined && { uses }),
      ...(pending !== undefined && { pending }),
      rules,
      snapshot: values["no-snapshot"] !== true,
      force: values.force === true,
      allOrNothing: values["all-or-nothing"] === true,
    });
    const dryRun = values["dry-run"] === true;
    const writing = !dryRun && result.next !== null;
    for (const note of result.notes) process.stderr.write(`note: ${textForTerminal(note)}\n`);
    for (const outcome of result.outcomes) {
      if (outcome.status === "added" || outcome.status === "replaced") {
        for (const warning of outcome.warnings) process.stderr.write(`warning: ${outcome.id}: ${textForTerminal(warning)}\n`);
      }
    }
    if (result.next !== null && !dryRun) writeFileAtomic(path, serializeLockfile(result.next));
    for (const outcome of result.outcomes) process.stdout.write(`${outcomeLine(outcome, writing)}\n`);
    const count = (...statuses: ContractOutcome["status"][]): number => result.outcomes.filter((outcome) => statuses.includes(outcome.status)).length;
    const unpinned = count("skipped", "failed", "stellar-asset");
    const tail = dryRun ? "dry run, nothing written" : writing ? `wrote ${path}` : values["all-or-nothing"] === true && unpinned > 0 ? "nothing written (--all-or-nothing)" : "nothing written";
    process.stdout.write(
      `${String(result.outcomes.length)} contracts: ${String(count("added"))} pinned, ${String(count("replaced"))} replaced, ${String(count("skipped"))} skipped, ${String(count("failed", "stellar-asset"))} failed; ${tail}\n`,
    );
    return unpinned === 0 ? EXIT.clean : EXIT.incomplete;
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
        rules: { type: "string" },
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
    const { report, lockfile: next } = await planUpdate(lockfile, positionals.length === 0 ? undefined : positionals, resolveTransport(values, lockfile), dryRun, loadRules(path, values.rules));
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
  if (command === "--version" || command === "-V") {
    process.stdout.write(`${VERSION}\n`);
    return EXIT.clean;
  }
  if (command === undefined || command === "--help" || command === "-h") {
    process.stdout.write(USAGE);
    return EXIT.clean;
  }
  process.stderr.write(USAGE);
  return EXIT.usage;
}

process.exitCode = await main(process.argv.slice(2));
