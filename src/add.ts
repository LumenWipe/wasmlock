import { type ContractResult, evaluateLockfile } from "./check.ts";
import { ConfigError } from "./config.ts";
import { entryFromLive, readLiveCode } from "./entry.ts";
import { assertUsesKnown, UsesError } from "./interface-diff.ts";
import { type ContractEntry, type Lockfile, validateLockfile } from "./lockfile.ts";
import type { RpcTransport } from "./rpc.ts";
import type { Rule } from "./rules.ts";

export interface AddOptions {
  readonly id: string;
  readonly label?: string;
  /** Functions the integrator calls; each must be one the live contract exports. */
  readonly uses?: readonly string[];
  /** Names of pending-upgrade rules to record; each must be a preset or a rule in `rules`. */
  readonly pending?: readonly string[];
  /** The user rules (from `wasmlock.rules.json`), to resolve `pending` against. */
  readonly rules?: readonly Rule[];
  /** False stores the interface digest only. */
  readonly snapshot: boolean;
  /** Replace an entry that already exists. */
  readonly force: boolean;
}

export type AddResult =
  | {
      readonly status: "added";
      readonly entry: ContractEntry;
      /** The lockfile with the entry in it, validated. */
      readonly lockfile: Lockfile;
      readonly replaced: boolean;
      readonly notes: readonly string[];
      /** Things to look at before relying on the entry: a rule whose keys are not in the instance storage. */
      readonly warnings: readonly string[];
    }
  | { readonly status: "stellar-asset" }
  | { readonly status: "incomplete"; readonly reasons: readonly string[] };

/**
 * A pin that no real code can match. `add` has nothing pinned yet, and `evaluateLockfile` is what
 * reads an instance, its code and an external owner's tag, so it is asked about this stand-in and
 * only its reads are used: nothing here is ever written.
 */
function probe(id: string, pending: readonly string[] | undefined): ContractEntry {
  return {
    id,
    reach: { kind: "wasm" },
    wasmHash: "0".repeat(64),
    codeLedgerHint: 1,
    instanceLedgerHint: 1,
    pinnedAt: 1,
    interface: { digest: `sha256:${"0".repeat(64)}` },
    ...(pending !== undefined && pending.length > 0 && { pending }),
  };
}

/**
 * Reads a live contract and builds its lockfile entry. Read-only. Throws `ConfigError` for an id
 * that is already pinned (without `force`) and `UsesError` for a function the contract does not
 * export; `NetworkMismatchError` for an endpoint of another network.
 */
export async function addContract(lockfile: Lockfile, transport: RpcTransport, options: AddOptions): Promise<AddResult> {
  const existing = lockfile.contracts.some((contract) => contract.id === options.id);
  if (existing && !options.force) throw new ConfigError(`${options.id} is already in the lockfile; use --force to replace its entry`);

  const { results, ledger, reader } = await evaluateLockfile({ ...lockfile, contracts: [probe(options.id, options.pending)] }, transport, options.rules ?? []);
  const result = results[0];
  if (result === undefined) throw new Error("evaluateLockfile returned no result for one contract");
  const read = readLiveCode(result, ledger, reader);
  if (read.kind === "stellar-asset") return { status: "stellar-asset" };
  if (read.kind === "incomplete") return { status: "incomplete", reasons: read.reasons };

  assertUsesKnown(read.live.wasm.snapshot, options.uses);
  const uses = options.uses === undefined ? undefined : [...new Set(options.uses)].sort();
  const pending = options.pending === undefined || options.pending.length === 0 ? undefined : [...new Set(options.pending)].sort();
  const entry = entryFromLive(
    { id: options.id, ...(options.label !== undefined && { label: options.label }), ...(uses !== undefined && { uses }), ...(pending !== undefined && { pending }) },
    read.live,
    options.snapshot,
  );
  const next = validateLockfile({ ...lockfile, contracts: [...lockfile.contracts.filter((contract) => contract.id !== options.id), entry] });
  const stored = next.contracts.find((contract) => contract.id === options.id);
  if (stored === undefined) throw new Error("the validated lockfile lost the new entry");
  const notes = options.snapshot ? [] : [NO_SNAPSHOT_NOTE];
  return { status: "added", entry: stored, lockfile: next, replaced: existing, notes, warnings: pendingWarnings(result) };
}

/** Things to look at before relying on a pin: a pending rule whose keys are not in the instance storage now. */
function pendingWarnings(result: ContractResult): string[] {
  return (result.pending?.rules ?? []).flatMap((outcome) => {
    if (outcome.state === "absent") {
      return [`none of the keys of the pending rule "${outcome.rule}" is in this contract's instance storage now; that is normal before a first commit, so the rule is recorded all the same`];
    }
    if (outcome.state === "unreadable") return [`the pending rule "${outcome.rule}" cannot be read from this contract now: ${outcome.reason ?? "unreadable"}`];
    return [];
  });
}

const NO_SNAPSHOT_NOTE = "the entry stores the interface digest only: wasmlock diff against this pin will report the pinned side unavailable";

/** A contract of a run of {@link addContracts}. */
export interface AddTarget {
  readonly id: string;
  readonly label?: string;
}

/** The options of a run for several contracts: `uses`, `pending`, `snapshot`, `force` and `rules` apply to each of them. */
export interface AddManyOptions {
  readonly items: readonly AddTarget[];
  readonly uses?: readonly string[];
  readonly pending?: readonly string[];
  readonly rules?: readonly Rule[];
  readonly snapshot: boolean;
  readonly force: boolean;
  /** Write nothing (`next` is null) unless every contract was pinned or replaced. */
  readonly allOrNothing: boolean;
}

export type ContractOutcome =
  | (AddTarget & { readonly status: "added"; readonly entry: ContractEntry; readonly warnings: readonly string[] })
  | (AddTarget & { readonly status: "replaced"; readonly entry: ContractEntry; readonly warnings: readonly string[] })
  /** In the lockfile already, and `force` was not given. */
  | (AddTarget & { readonly status: "skipped" })
  | (AddTarget & { readonly status: "stellar-asset" })
  | (AddTarget & { readonly status: "failed"; readonly reasons: readonly string[] });

export interface AddManyResult {
  /** One per item, in the order given. */
  readonly outcomes: readonly ContractOutcome[];
  /** The lockfile to write, or null when nothing is to be written. */
  readonly next: Lockfile | null;
  readonly notes: readonly string[];
}

/**
 * Reads several live contracts in one session (one network check, the reads batched by the
 * transport) and builds their entries, with one validated lockfile at the end. Read-only.
 * A failure of one contract is its own outcome and never stops or hides the others: it does not
 * throw, except `NetworkMismatchError` (the whole endpoint is wrong) and `ConfigError` for an id
 * given twice or an unknown rule. A contract already pinned is skipped without `force`, without
 * a read. With `allOrNothing`, any contract that is not pinned or replaced leaves `next` null.
 */
export async function addContracts(lockfile: Lockfile, transport: RpcTransport, options: AddManyOptions): Promise<AddManyResult> {
  const seen = new Set<string>();
  for (const item of options.items) {
    if (seen.has(item.id)) throw new ConfigError(`${item.id} is listed twice`);
    seen.add(item.id);
  }
  const pinned = new Set(lockfile.contracts.map((contract) => contract.id));
  const toRead = options.items.filter((item) => options.force || !pinned.has(item.id));
  const evaluation =
    toRead.length === 0
      ? undefined
      : await evaluateLockfile({ ...lockfile, contracts: toRead.map((item) => probe(item.id, options.pending)) }, transport, options.rules ?? []);

  const uses = options.uses === undefined ? undefined : [...new Set(options.uses)].sort();
  const pending = options.pending === undefined || options.pending.length === 0 ? undefined : [...new Set(options.pending)].sort();
  const built = new Map<string, { entry: ContractEntry; warnings: string[] }>();
  const failures = new Map<string, ContractOutcome>();
  for (const [index, item] of toRead.entries()) {
    const label = item.label === undefined ? {} : { label: item.label };
    const result = evaluation?.results[index];
    if (evaluation === undefined || result === undefined) throw new Error("evaluateLockfile returned no result for a contract");
    const read = readLiveCode(result, evaluation.ledger, evaluation.reader);
    if (read.kind === "stellar-asset") {
      failures.set(item.id, { ...item, status: "stellar-asset" });
    } else if (read.kind === "incomplete") {
      failures.set(item.id, { ...item, status: "failed", reasons: read.reasons });
    } else {
      try {
        assertUsesKnown(read.live.wasm.snapshot, uses);
      } catch (error) {
        if (!(error instanceof UsesError)) throw error;
        failures.set(item.id, { ...item, status: "failed", reasons: [error.message] });
        continue;
      }
      built.set(item.id, {
        entry: entryFromLive({ id: item.id, ...label, ...(uses !== undefined && { uses }), ...(pending !== undefined && { pending }) }, read.live, options.snapshot),
        warnings: pendingWarnings(result),
      });
    }
  }

  const complete = options.items.every((item) => built.has(item.id));
  const write = built.size > 0 && (complete || !options.allOrNothing);
  let next: Lockfile | null = null;
  let stored = new Map<string, ContractEntry>();
  if (write) {
    const candidate = validateLockfile({ ...lockfile, contracts: [...lockfile.contracts.filter((contract) => !built.has(contract.id)), ...[...built.values()].map((b) => b.entry)] });
    stored = new Map(candidate.contracts.map((contract) => [contract.id, contract]));
    next = candidate;
  }
  const outcomes = options.items.map((item): ContractOutcome => {
    const ok = built.get(item.id);
    if (ok !== undefined) {
      const entry = stored.get(item.id) ?? ok.entry;
      return pinned.has(item.id) ? { ...item, status: "replaced", entry, warnings: ok.warnings } : { ...item, status: "added", entry, warnings: ok.warnings };
    }
    return failures.get(item.id) ?? { ...item, status: "skipped" };
  });
  return { outcomes, next, notes: options.snapshot || built.size === 0 ? [] : [NO_SNAPSHOT_NOTE] };
}
