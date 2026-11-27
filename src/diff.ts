import { evaluateLockfile, type ContractResult } from "./check.ts";
import { ConfigError } from "./config.ts";
import {
  assertUsesKnown,
  CLASSIFICATIONS,
  diffImports,
  diffMeta,
  diffSnapshots,
  type InterfaceChange,
  type Classification,
  type UnreferencedRemoval,
} from "./interface-diff.ts";
import { codeKey, DecodeError, decodeCodeEntryWithBytes } from "./ledger.ts";
import type { ContractEntry, Lockfile } from "./lockfile.ts";
import type { Network } from "./network.ts";
import type { RpcTransport } from "./rpc.ts";
import type { Rule } from "./rules.ts";
import { snapshotFromWasm, SpecError, type WasmInterface } from "./spec.ts";
import { WasmError } from "./wasm.ts";
import { compose, msg, untrusted } from "./untrusted.ts";

/**
 * Printed in every report, in every format. The spec is whatever the contract's author put in a
 * custom section: nothing makes the code honor it, and most of what decides whether a re-pin is
 * safe is not in it.
 */
export const SCOPE_STATEMENT =
  "The spec is self-declared and is not enforced against the contract's real exports. It says nothing about " +
  "authorization requirements, storage layout or migration, fees and resource use, arithmetic or pricing logic, " +
  "timelocks, or who holds admin rights. \"No breaking interface change\" is not \"safe to re-pin\".";

export type DiffStatus = "unchanged" | "changed" | "incomplete";

export interface UsesInfo {
  /** False when the integrator never said which functions they call. */
  readonly declared: boolean;
  readonly functions: readonly string[] | null;
  readonly source: "lockfile" | "flag" | "undeclared";
}

export interface DiffReport {
  readonly version: 1;
  readonly network: Network;
  readonly ledger: number | null;
  readonly contract: { readonly id: string; readonly label: string | null };
  readonly status: DiffStatus;
  readonly pinnedHash: string;
  /** The hash of the code the contract runs now. Null when it could not be determined. */
  readonly liveHash: string | null;
  /** Only in `diff --pending`: the code hash the pending upgrade will run, which the diff compares the pin with. */
  readonly candidateHash?: string;
  readonly uses: UsesInfo;
  readonly counts: Readonly<Record<Classification, number>>;
  readonly changes: readonly InterfaceChange[];
  readonly unreferencedRemovals: readonly UnreferencedRemoval[];
  /** Why the diff could not be made. Empty unless the status is incomplete. */
  readonly reasons: readonly string[];
  /** Things the reader should know: what was not compared and why. */
  readonly notes: readonly string[];
  /** 0 nothing breaking, 1 a breaking or potentially breaking change, 3 incomplete. */
  readonly exitCode: 0 | 1 | 3;
  readonly scope: string;
}

/** Why a pin made with `--no-snapshot` cannot be diffed. */
export const PINNED_SIDE_UNAVAILABLE =
  "pinned side unavailable: the lockfile entry holds only an interface digest, and the code it was taken from cannot be fetched in this version";

export const DIFF_EXIT = { ok: 0, breaking: 1, incomplete: 3, usage: 4 } as const;

export function usesInfo(entry: ContractEntry, override: readonly string[] | undefined): UsesInfo {
  if (override !== undefined) return { declared: true, functions: [...new Set(override)].sort(), source: "flag" };
  if (entry.uses !== undefined) return { declared: true, functions: entry.uses, source: "lockfile" };
  return { declared: false, functions: null, source: "undeclared" };
}

function countsOf(changes: readonly InterfaceChange[]): Record<Classification, number> {
  const counts = Object.fromEntries(CLASSIFICATIONS.map((name) => [name, 0])) as Record<Classification, number>;
  for (const change of changes) counts[change.classification] += 1;
  return counts;
}

export interface Base {
  readonly network: Network;
  readonly ledger: number | null;
  readonly entry: ContractEntry;
  readonly liveHash: string | null;
  readonly candidateHash?: string;
  readonly uses: UsesInfo;
}

export function incompleteReport(base: Base, reasons: readonly string[], notes: readonly string[] = []): DiffReport {
  return {
    version: 1,
    network: base.network,
    ledger: base.ledger,
    contract: { id: base.entry.id, label: base.entry.label ?? null },
    status: "incomplete",
    pinnedHash: base.entry.wasmHash,
    liveHash: base.liveHash,
    ...(base.candidateHash !== undefined && { candidateHash: base.candidateHash }),
    uses: base.uses,
    counts: countsOf([]),
    changes: [],
    unreferencedRemovals: [],
    reasons,
    notes,
    exitCode: DIFF_EXIT.incomplete,
    scope: SCOPE_STATEMENT,
  };
}

export function completeReport(
  base: Base,
  status: "unchanged" | "changed",
  changes: readonly InterfaceChange[],
  unreferencedRemovals: readonly UnreferencedRemoval[],
  notes: readonly string[],
): DiffReport {
  const counts = countsOf(changes);
  return {
    version: 1,
    network: base.network,
    ledger: base.ledger,
    contract: { id: base.entry.id, label: base.entry.label ?? null },
    status,
    pinnedHash: base.entry.wasmHash,
    liveHash: base.liveHash,
    ...(base.candidateHash !== undefined && { candidateHash: base.candidateHash }),
    uses: base.uses,
    counts,
    changes,
    unreferencedRemovals,
    reasons: [],
    notes,
    exitCode: counts.breaking + counts["potentially-breaking"] > 0 ? DIFF_EXIT.breaking : DIFF_EXIT.ok,
    scope: SCOPE_STATEMENT,
  };
}

function reachNote(result: ContractResult): string[] {
  return result.status === "drift" && result.changes.some((change) => change.field !== "wasmHash")
    ? ["the way the instance reaches its code changed since the pin: run wasmlock check for the details"]
    : [];
}

/** What the classifier finds between a pin and the live interface: the one place that decides it. */
export interface Classified {
  readonly changes: readonly InterfaceChange[];
  readonly unreferencedRemovals: readonly UnreferencedRemoval[];
  readonly notes: readonly string[];
}

/**
 * Classifies the change from a pinned entry to the live interface for the functions in `uses`.
 * The pinned entry must hold a snapshot. Used by `diff` and by `update`, so both say the same.
 */
export function classifyChange(entry: ContractEntry, uses: UsesInfo, live: WasmInterface, result: ContractResult): Classified {
  const pinnedSnapshot = entry.interface.snapshot;
  if (pinnedSnapshot === undefined) throw new Error("classifyChange needs a pinned snapshot");
  const notes = [...reachNote(result)];
  const interfaceDiff = diffSnapshots(pinnedSnapshot, live.snapshot, uses.functions ?? undefined);
  const changes: InterfaceChange[] = [...interfaceDiff.changes];
  if (entry.meta === undefined) notes.push("the pin recorded no meta: contract meta was not compared");
  else changes.push(...diffMeta(entry.meta, live.meta));
  if (entry.imports === undefined) notes.push("the pin recorded no host imports: imports were not compared");
  else changes.push(...diffImports(entry.imports, live.imports));
  if (changes.length === 0) notes.push("the code hash differs but the interface, meta and imports are identical: the code itself can still differ");
  return { changes, unreferencedRemovals: interfaceDiff.unreferencedRemovals, notes };
}

/**
 * Diffs the pinned interface of one contract against the code it runs now. Read-only. Throws
 * `ConfigError` for a contract the lockfile does not hold, `UsesError` when `uses` names a function
 * the pinned interface lacks, and `NetworkMismatchError` for an endpoint of another network (all
 * usage errors). Everything that cannot be read or understood is an incomplete report.
 *
 * With `uses` overridden (the `--uses` flag) the lockfile's own `uses` is ignored for this run.
 */
export async function diffContract(
  lockfile: Lockfile,
  contractId: string,
  transport: RpcTransport,
  usesOverride?: readonly string[],
  userRules: readonly Rule[] = [],
): Promise<DiffReport> {
  const entry = lockfile.contracts.find((contract) => contract.id === contractId);
  if (entry === undefined) throw new ConfigError(`the lockfile does not hold ${contractId}`);
  const uses = usesInfo(entry, usesOverride);
  const pinnedSnapshot = entry.interface.snapshot;
  if (pinnedSnapshot !== undefined) assertUsesKnown(pinnedSnapshot, uses.functions ?? undefined);

  const { results, ledger, reader } = await evaluateLockfile({ ...lockfile, contracts: [entry] }, transport, userRules);
  const result = results[0];
  if (result === undefined) throw new Error("evaluateLockfile returned no result for one contract");
  const liveHash = result.live?.wasmHash ?? null;
  const base: Base = { network: lockfile.network, ledger, entry, liveHash, uses };

  if (result.status === "incomplete") return incompleteReport(base, result.reasons);
  if (liveHash === null) {
    return incompleteReport(base, [`the contract no longer runs Wasm code (it is now ${result.live?.reach.kind ?? "unknown"}), so there is no code to diff`]);
  }
  if (liveHash === entry.wasmHash) {
    return completeReport(base, "unchanged", [], [], [
      "the live code hash equals the pinned hash: the code is unchanged",
      ...reachNote(result),
      ...(result.status === "pending" ? ["an upgrade is pending for this contract: run wasmlock diff --pending to compare the pin with its candidate code"] : []),
    ]);
  }
  if (pinnedSnapshot === undefined) {
    return incompleteReport(base, [PINNED_SIDE_UNAVAILABLE]);
  }

  const code = reader.get(codeKey(liveHash), "the code entry");
  if (!code.ok) return incompleteReport(base, [code.reason]);
  let live: WasmInterface;
  try {
    const decoded = decodeCodeEntryWithBytes(code.entry.xdr);
    if (decoded.hash !== liveHash) throw new DecodeError("the code entry holds another hash than its key");
    live = snapshotFromWasm(decoded.code);
  } catch (error) {
    if (error instanceof DecodeError || error instanceof WasmError || error instanceof SpecError) {
      return incompleteReport(base, [compose(msg`the live code cannot be read: ${untrusted(error.message)}`)]);
    }
    throw error;
  }

  const { changes, unreferencedRemovals, notes } = classifyChange(entry, uses, live, result);
  return completeReport(base, "changed", changes, unreferencedRemovals, notes);
}
