import { evaluateLockfile } from "./check.ts";
import { ConfigError } from "./config.ts";
import { entryFromLive, readLiveCode } from "./entry.ts";
import { assertUsesKnown } from "./interface-diff.ts";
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
  const notes = options.snapshot
    ? []
    : ["the entry stores the interface digest only: wasmlock diff against this pin will report the pinned side unavailable"];
  const warnings = (result.pending?.rules ?? []).flatMap((outcome) => {
    if (outcome.state === "absent") {
      return [`none of the keys of the pending rule "${outcome.rule}" is in this contract's instance storage now; that is normal before a first commit, so the rule is recorded all the same`];
    }
    if (outcome.state === "unreadable") return [`the pending rule "${outcome.rule}" cannot be read from this contract now: ${outcome.reason ?? "unreadable"}`];
    return [];
  });
  return { status: "added", entry: stored, lockfile: next, replaced: existing, notes, warnings };
}
