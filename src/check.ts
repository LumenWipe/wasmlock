import { EXIT, exitCodeOf, type Status } from "./exit.ts";
import {
  codeKey,
  DecodeError,
  decodeCodeEntry,
  decodeInstanceEntry,
  decodeTagEntry,
  instanceKey,
  tagKey,
  type Executable,
} from "./ledger.ts";
import type { ContractEntry, Lockfile } from "./lockfile.ts";
import { NETWORK_PASSPHRASES, type Network } from "./network.ts";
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

/** Compares one contract with what has been read so far. Pure; wants what it still needs. */
function evaluate(contract: ContractEntry, reader: EntryReader): ContractResult {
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

  const status: Status = changes.length > 0 ? "drift" : reasons.length > 0 ? "incomplete" : "clean";
  return {
    id: contract.id,
    label: contract.label ?? null,
    status,
    pinned: { reach: pinned, wasmHash: contract.wasmHash },
    live: { reach: live, wasmHash: liveHash },
    changes,
    reasons: status === "incomplete" ? reasons : [],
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

/** What a read of the ledger gave: each contract's result, and the reader that still holds the entries. */
export interface Evaluation {
  readonly results: readonly ContractResult[];
  /** The latest ledger any answer was taken at. Null when nothing was answered. */
  readonly ledger: number | null;
  readonly reader: EntryReader;
}

/**
 * Reads the ledger for every contract of a lockfile and compares each with its pin. Throws
 * `NetworkMismatchError` when the endpoint serves another network; every other failure to read is
 * reported per contract as incomplete.
 */
export async function evaluateLockfile(lockfile: Lockfile, transport: RpcTransport): Promise<Evaluation> {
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

  let results = lockfile.contracts.map((contract) => evaluate(contract, reader));
  for (let round = 0; round < MAX_ROUNDS && (await reader.flush()); round++) {
    results = lockfile.contracts.map((contract) => evaluate(contract, reader));
  }
  return { results, ledger: reader.latestLedger, reader };
}

/**
 * Checks every pin against the ledger. Read-only: the transport has no write method. Throws
 * `NetworkMismatchError` when the endpoint serves another network; every other failure to read is
 * reported per contract as incomplete.
 */
export async function checkLockfile(lockfile: Lockfile, transport: RpcTransport): Promise<CheckReport> {
  const { results, ledger } = await evaluateLockfile(lockfile, transport);
  return reportOf(lockfile, ledger, results);
}

const STATUS_ORDER: readonly Status[] = ["drift", "incomplete", "pending", "clean"];

function describeReach(reach: ReachState): string {
  return reach.kind === "external" ? `external ${reach.owner} tag ${reach.tag}` : reach.kind;
}

/** The report for a person: drift first, then incomplete, pending, clean. */
export function formatReport(report: CheckReport): string {
  const lines: string[] = [];
  for (const status of STATUS_ORDER) {
    for (const contract of report.contracts.filter((c) => c.status === status)) {
      lines.push(`${status}  ${contract.id}${contract.label === null ? "" : ` (${contract.label})`}`);
      for (const change of contract.changes) lines.push(`  ${change.field}: ${change.old} -> ${change.new}`);
      for (const reason of contract.reasons) lines.push(`  ${reason}`);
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
