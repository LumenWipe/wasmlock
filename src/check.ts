import { EXIT, exitCodeOf, type Status } from "./exit.ts";
import {
  codeKey,
  DecodeError,
  decodeCodeEntry,
  decodeInstanceEntry,
  decodeInstanceStorage,
  decodeTagEntry,
  instanceKey,
  tagKey,
  type Executable,
} from "./ledger.ts";
import type { ContractEntry, Lockfile } from "./lockfile.ts";
import { NETWORK_PASSPHRASES, type Network } from "./network.ts";
import { evaluateRules, type PendingState } from "./pending.ts";
import { resolveRules, type Rule } from "./rules.ts";
import { readLedgerEntries, RpcError, type RawLedgerEntry, type RpcTransport } from "./rpc.ts";

export type { Status } from "./exit.ts";

/** How an instance reaches its code, without the hash. */
export type ReachState =
  | { readonly kind: "wasm" }
  | { readonly kind: "stellar-asset" }
  | { readonly kind: "external"; readonly owner: string; readonly tag: string };

export interface Change {
  readonly field: "reach.kind" | "reach.owner" | "reach.tag" | "wasmHash";
  readonly old: string;
  readonly new: string;
}

/** Where an entry was last written and until when it lives. */
export interface LedgerStamp {
  readonly lastModifiedLedgerSeq: number;
  readonly liveUntilLedgerSeq: number | null;
}

export interface ContractResult {
  readonly id: string;
  readonly label: string | null;
  readonly status: Status;
  readonly pinned: { readonly reach: ReachState; readonly wasmHash: string };
  /** What the ledger says now. Null when the instance could not be read or understood. */
  readonly live: { readonly reach: ReachState; readonly wasmHash: string | null } | null;
  /** Old and new values, for drift. */
  readonly changes: readonly Change[];
  /** Why the contract is incomplete. Empty otherwise. */
  readonly reasons: readonly string[];
  /**
   * What the contract's pending-upgrade rules found. Present only for a contract whose lockfile
   * entry names rules (and whose live code hash is known).
   */
  readonly pending?: PendingState;
  /** The entries that were read, null for one that was not read or not found. */
  readonly entries: {
    readonly instance: LedgerStamp | null;
    readonly code: LedgerStamp | null;
    readonly ownerEntry: LedgerStamp | null;
  };
}

export interface CheckReport {
  readonly version: 1;
  readonly network: Network;
  /** The latest ledger any answer was taken at. Null when nothing was answered. */
  readonly ledger: number | null;
  readonly summary: {
    readonly total: number;
    readonly clean: number;
    readonly drift: number;
    readonly pending: number;
    readonly incomplete: number;
  };
  readonly exitCode: 0 | 1 | 2 | 3;
  readonly contracts: readonly ContractResult[];
}

/** The endpoint serves another network than the lockfile names. A usage error, not a finding. */
export class NetworkMismatchError extends Error {
  constructor(expected: Network, passphrase: string) {
    super(`the RPC endpoint serves "${passphrase}" but the lockfile is for ${expected}`);
    this.name = "NetworkMismatchError";
  }
}

type Slot =
  | { readonly state: "found"; readonly entry: RawLedgerEntry; readonly readAt: number }
  | { readonly state: "absent"; readonly readAt: number }
  | { readonly state: "failed"; readonly error: RpcError };

type Lookup =
  | { readonly ok: true; readonly entry: RawLedgerEntry; readonly stamp: LedgerStamp }
  | { readonly ok: false; readonly reason: string };

/**
 * A cache of ledger reads. `get` of a key that was never read records it as wanted, so the
 * caller can run its logic, fetch everything wanted in as few calls as possible, and run it again.
 */
export class EntryReader {
  private readonly slots = new Map<string, Slot>();
  private readonly wanted = new Set<string>();

  constructor(private readonly transport: RpcTransport) {}

  want(key: string): void {
    if (!this.slots.has(key)) this.wanted.add(key);
  }

  get(key: string, what: string): Lookup {
    const slot = this.slots.get(key);
    if (slot === undefined) {
      this.wanted.add(key);
      return { ok: false, reason: `${what} was not read` };
    }
    if (slot.state === "failed") {
      return { ok: false, reason: `${what} could not be read (${slot.error.kind}): ${slot.error.message}` };
    }
    if (slot.state === "absent") return { ok: false, reason: `${what} does not exist on the ledger` };
    const { entry, readAt } = slot;
    if (entry.liveUntilLedgerSeq === undefined) {
      return { ok: false, reason: `${what} has no TTL, which a contract entry always has` };
    }
    if (entry.liveUntilLedgerSeq < readAt) {
      return {
        ok: false,
        reason: `${what} expired at ledger ${String(entry.liveUntilLedgerSeq)} (read at ledger ${String(readAt)}) and is archived`,
      };
    }
    return {
      ok: true,
      entry,
      stamp: { lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq, liveUntilLedgerSeq: entry.liveUntilLedgerSeq },
    };
  }

  /** Reads everything wanted. Returns false when nothing was wanted. */
  async flush(): Promise<boolean> {
    const keys = [...this.wanted];
    this.wanted.clear();
    if (keys.length === 0) return false;
    for (const outcome of await readLedgerEntries(this.transport, keys)) {
      if (outcome.result instanceof RpcError) {
        for (const key of outcome.keys) this.slots.set(key, { state: "failed", error: outcome.result });
        continue;
      }
      const { latestLedger, entries } = outcome.result;
      const returned = new Map(entries.map((entry) => [entry.key, entry]));
      for (const key of outcome.keys) {
        const entry = returned.get(key);
        this.slots.set(key, entry === undefined ? { state: "absent", readAt: latestLedger } : { state: "found", entry, readAt: latestLedger });
      }
    }
    return true;
  }

  get latestLedger(): number | null {
    let latest: number | null = null;
    for (const slot of this.slots.values()) {
      if (slot.state === "failed") continue;
      if (latest === null || slot.readAt > latest) latest = slot.readAt;
    }
    return latest;
  }
}

function pinnedReach(contract: ContractEntry): ReachState {
  return contract.reach.kind === "wasm"
    ? { kind: "wasm" }
    : { kind: "external", owner: contract.reach.owner, tag: contract.reach.tag };
}

function liveReach(executable: Exclude<Executable, { kind: "unknown" }>): ReachState {
  return executable.kind === "external"
    ? { kind: "external", owner: executable.owner, tag: executable.tag }
    : { kind: executable.kind };
}

function incomplete(contract: ContractEntry, reasons: readonly string[], partial: Partial<ContractResult> = {}): ContractResult {
  return {
    id: contract.id,
    label: contract.label ?? null,
    status: "incomplete",
    pinned: { reach: pinnedReach(contract), wasmHash: contract.wasmHash },
    live: null,
    changes: [],
    reasons,
    entries: { instance: null, code: null, ownerEntry: null },
    ...partial,
  };
}

function decodeOrReason<T>(decode: () => T): { readonly value: T } | { readonly reason: string } {
  try {
    return { value: decode() };
  } catch (error) {
    if (error instanceof DecodeError) return { reason: `malformed answer: ${error.message}` };
    throw error;
  }
}

/** What the pending-upgrade rules need besides the instance storage. */
interface PendingContext {
  readonly rules: ReadonlyMap<string, Rule>;
  /** The close time of the latest ledger, in unix seconds. Null when the RPC gave none. */
  readonly closeTime: number | null;
  /** Why `closeTime` is null. */
  readonly closeTimeNote: string | null;
}

/** Compares one contract with what has been read so far. Pure; wants what it still needs. */
function evaluate(contract: ContractEntry, reader: EntryReader, context: PendingContext): ContractResult {
  const pinned = pinnedReach(contract);
  // Ask for what the pin names in the first batch, so an unchanged contract costs no second call.
  reader.want(codeKey(contract.wasmHash));
  if (contract.reach.kind === "external") reader.want(tagKey(contract.reach.owner, contract.reach.tag));

  const instance = reader.get(instanceKey(contract.id), "the contract instance");
  if (!instance.ok) return incomplete(contract, [instance.reason]);
  const decoded = decodeOrReason(() => decodeInstanceEntry(instance.entry.xdr));
  if ("reason" in decoded) return incomplete(contract, [decoded.reason], { entries: { instance: instance.stamp, code: null, ownerEntry: null } });
  const executable = decoded.value;
  const instanceStamp = instance.stamp;
  if (executable.kind === "unknown") {
    return incomplete(contract, [`the executable is not understood (${executable.arm})`], {
      entries: { instance: instanceStamp, code: null, ownerEntry: null },
    });
  }

  const reasons: string[] = [];
  let liveHash: string | null = null;
  let ownerEntry: LedgerStamp | null = null;
  if (executable.kind === "wasm") {
    liveHash = executable.wasmHash;
  } else if (executable.kind === "external") {
    const tag = reader.get(tagKey(executable.owner, executable.tag), "the owner's tag entry");
    if (!tag.ok) {
      reasons.push(tag.reason);
    } else {
      ownerEntry = tag.stamp;
      const hash = decodeOrReason(() => decodeTagEntry(tag.entry.xdr));
      if ("reason" in hash) reasons.push(hash.reason);
      else liveHash = hash.value;
    }
  }

  let code: LedgerStamp | null = null;
  if (liveHash !== null) {
    const entry = reader.get(codeKey(liveHash), "the code entry");
    if (!entry.ok) {
      reasons.push(entry.reason);
    } else {
      code = entry.stamp;
      const hash = decodeOrReason(() => decodeCodeEntry(entry.entry.xdr));
      if ("reason" in hash) reasons.push(hash.reason);
      else if (hash.value !== liveHash) reasons.push("malformed answer: the code entry holds another hash than its key");
    }
  }

  const live = liveReach(executable);
  const changes: Change[] = [];
  if (live.kind !== pinned.kind) changes.push({ field: "reach.kind", old: pinned.kind, new: live.kind });
  if (pinned.kind === "external" && live.kind === "external") {
    if (live.owner !== pinned.owner) changes.push({ field: "reach.owner", old: pinned.owner, new: live.owner });
    if (live.tag !== pinned.tag) changes.push({ field: "reach.tag", old: pinned.tag, new: live.tag });
  }
  if (liveHash !== null && liveHash !== contract.wasmHash) {
    changes.push({ field: "wasmHash", old: contract.wasmHash, new: liveHash });
  }

  let pending: PendingState | undefined;
  const names = contract.pending ?? [];
  if (names.length > 0 && liveHash !== null) {
    const rules = names.flatMap((name) => {
      const rule = context.rules.get(name);
      return rule === undefined ? [] : [rule];
    });
    const storage = decodeOrReason(() => decodeInstanceStorage(instance.entry.xdr));
    if ("reason" in storage) {
      reasons.push(storage.reason);
    } else {
      pending = evaluateRules(rules, storage.value, liveHash, context.closeTime, context.closeTimeNote);
      for (const outcome of pending.rules) {
        if (outcome.state === "unreadable") reasons.push(`pending rule "${outcome.rule}": ${outcome.reason ?? "unreadable"}`);
      }
    }
  }

  const fired = pending?.rules.some((outcome) => outcome.state === "pending") ?? false;
  const status: Status = changes.length > 0 ? "drift" : reasons.length > 0 ? "incomplete" : fired ? "pending" : "clean";
  return {
    id: contract.id,
    label: contract.label ?? null,
    status,
    pinned: { reach: pinned, wasmHash: contract.wasmHash },
    live: { reach: live, wasmHash: liveHash },
    changes,
    reasons: status === "incomplete" ? reasons : [],
    ...(pending !== undefined && { pending }),
    entries: { instance: instanceStamp, code, ownerEntry },
  };
}

function summarize(contracts: readonly ContractResult[]): CheckReport["summary"] {
  const count = (status: Status): number => contracts.filter((contract) => contract.status === status).length;
  return {
    total: contracts.length,
    clean: count("clean"),
    drift: count("drift"),
    pending: count("pending"),
    incomplete: count("incomplete"),
  };
}

function reportOf(lockfile: Lockfile, ledger: number | null, contracts: readonly ContractResult[]): CheckReport {
  return {
    version: 1,
    network: lockfile.network,
    ledger,
    summary: summarize(contracts),
    exitCode: exitCodeOf(contracts.map((contract) => contract.status)),
    contracts,
  };
}

/** More rounds than a check ever needs: pinned and instance, live tag and code, code of a new tag. */
const MAX_ROUNDS = 4;

/**
 * The close time the deadlines are compared with: the latest ledger's, as the RPC reports it, never
 * the machine clock. Asked for only when some contract names a rule.
 */
async function pendingContext(rules: ReadonlyMap<string, Rule>, transport: RpcTransport): Promise<PendingContext> {
  if (rules.size === 0) return { rules, closeTime: null, closeTimeNote: null };
  try {
    const latest = await transport.getLatestLedger();
    if (latest.closeTime === undefined) {
      return { rules, closeTime: null, closeTimeNote: "the RPC did not report the close time of the latest ledger, so the time left is not known" };
    }
    return { rules, closeTime: latest.closeTime, closeTimeNote: null };
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    return { rules, closeTime: null, closeTimeNote: `the close time of the latest ledger could not be read (${error.kind}): ${error.message}` };
  }
}

/** What a read of the ledger gave: each contract's result, and the reader that still holds the entries. */
export interface Evaluation {
  readonly results: readonly ContractResult[];
  /** The latest ledger any answer was taken at. Null when nothing was answered. */
  readonly ledger: number | null;
  readonly reader: EntryReader;
}

/**
 * Reads the ledger for every contract of a lockfile and compares each with its pin. Throws
 * `ConfigError`, before any request, for a pending rule name that is neither a preset nor in
 * `userRules`, and `NetworkMismatchError` when the endpoint serves another network; every other
 * failure to read is reported per contract as incomplete.
 */
export async function evaluateLockfile(lockfile: Lockfile, transport: RpcTransport, userRules: readonly Rule[] = []): Promise<Evaluation> {
  // Before any request: a rule name that resolves to nothing is a usage error, and nothing is read.
  const rules = resolveRules(lockfile.contracts, userRules);
  const reader = new EntryReader(transport);
  try {
    const network = await transport.getNetwork();
    if (network.passphrase !== NETWORK_PASSPHRASES[lockfile.network]) {
      throw new NetworkMismatchError(lockfile.network, network.passphrase);
    }
  } catch (error) {
    if (!(error instanceof RpcError)) throw error;
    const reason = `the network could not be confirmed (${error.kind}): ${error.message}`;
    return { results: lockfile.contracts.map((contract) => incomplete(contract, [reason])), ledger: null, reader };
  }

  const context = await pendingContext(rules, transport);
  let results = lockfile.contracts.map((contract) => evaluate(contract, reader, context));
  for (let round = 0; round < MAX_ROUNDS && (await reader.flush()); round++) {
    results = lockfile.contracts.map((contract) => evaluate(contract, reader, context));
  }
  return { results, ledger: reader.latestLedger, reader };
}

/**
 * Checks every pin against the ledger. Read-only: the transport has no write method. Throws
 * `NetworkMismatchError` when the endpoint serves another network; every other failure to read is
 * reported per contract as incomplete.
 */
export async function checkLockfile(lockfile: Lockfile, transport: RpcTransport, userRules: readonly Rule[] = []): Promise<CheckReport> {
  const { results, ledger } = await evaluateLockfile(lockfile, transport, userRules);
  return reportOf(lockfile, ledger, results);
}

const STATUS_ORDER: readonly Status[] = ["drift", "pending", "incomplete", "clean"];

function describeReach(reach: ReachState): string {
  return reach.kind === "external" ? `external ${reach.owner} tag ${reach.tag}` : reach.kind;
}

const plural = (count: number, word: string): string => `${String(count)} ${word}${count === 1 ? "" : "s"}`;

/** Seconds as the two largest nonzero units, for a person: "2 days 23 hours", "5 minutes", "40 seconds". */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.abs(totalSeconds);
  const units: readonly (readonly [string, number])[] = [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
    ["second", 1],
  ];
  const parts: string[] = [];
  let rest = seconds;
  for (const [word, size] of units) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0 && parts.length < 2) parts.push(plural(count, word));
  }
  return parts.length === 0 ? "0 seconds" : parts.join(" ");
}

const isoSeconds = (unix: number): string => new Date(unix * 1000).toISOString().replace(".000Z", "Z");

function pendingLines(contract: ContractResult): string[] {
  const lines: string[] = [];
  const state = contract.pending;
  if (state === undefined) return lines;
  if (contract.status === "pending") {
    for (const outcome of state.rules.filter((rule) => rule.state === "pending")) {
      lines.push(`  rule ${outcome.rule}: an upgrade is waiting to be applied`);
      if (outcome.candidateHash !== null) lines.push(`  candidate code hash ${outcome.candidateHash}`);
      if (outcome.deadline !== null) {
        const when = `deadline ${String(outcome.deadline)} (${isoSeconds(outcome.deadline)})`;
        if (outcome.secondsLeft === null || state.ledgerCloseTime === null) lines.push(`  ${when}, time left not known`);
        else if (outcome.canBeAppliedNow === true) {
          lines.push(`  ${when}, passed ${formatDuration(outcome.secondsLeft)} ago: it can be applied now (latest ledger closed ${isoSeconds(state.ledgerCloseTime)})`);
        } else {
          lines.push(`  ${when}, ${formatDuration(outcome.secondsLeft)} left (latest ledger closed ${isoSeconds(state.ledgerCloseTime)})`);
        }
      }
      const values = Object.entries(outcome.values).map(([name, value]) => `${name}=${String(value)}`);
      if (values.length > 0) lines.push(`  values read: ${values.join(", ")}`);
    }
    if (state.statement !== undefined) lines.push(`  ${state.statement}`);
  }
  for (const note of state.notes) lines.push(`  note: ${note}`);
  return lines;
}

/** The report for a person: drift first, then pending, incomplete, clean. */
export function formatReport(report: CheckReport): string {
  const lines: string[] = [];
  for (const status of STATUS_ORDER) {
    for (const contract of report.contracts.filter((c) => c.status === status)) {
      lines.push(`${status}  ${contract.id}${contract.label === null ? "" : ` (${contract.label})`}`);
      for (const change of contract.changes) lines.push(`  ${change.field}: ${change.old} -> ${change.new}`);
      for (const reason of contract.reasons) lines.push(`  ${reason}`);
      for (const line of pendingLines(contract)) lines.push(line);
      if (status === "drift" && contract.live !== null && contract.live.wasmHash === null) {
        lines.push(`  now ${describeReach(contract.live.reach)}, code hash not known`);
      }
    }
  }
  const { summary } = report;
  const at = report.ledger === null ? "no ledger read" : `ledger ${String(report.ledger)}`;
  lines.push(
    `${String(summary.total)} contract(s) on ${report.network}: ${String(summary.clean)} clean, ${String(summary.drift)} drift, ` +
      `${String(summary.incomplete)} incomplete, ${String(summary.pending)} pending (${at})`,
  );
  return `${lines.join("\n")}\n`;
}

export { EXIT };
