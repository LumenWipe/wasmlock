import { evaluateLockfile, type ContractResult, type ReachState } from "./check.ts";
import { ConfigError } from "./config.ts";
import {
  classifyChange,
  completeReport,
  incompleteReport,
  PINNED_SIDE_UNAVAILABLE,
  SCOPE_STATEMENT,
  usesInfo,
  type Base,
  type DiffReport,
} from "./diff.ts";
import { entryFromLive, readLiveCode } from "./entry.ts";
import { assertUsesKnown } from "./interface-diff.ts";
import type { ContractEntry, Lockfile, Reach } from "./lockfile.ts";
import { validateLockfile } from "./lockfile.ts";
import type { Network } from "./network.ts";
import { RpcError, type RpcTransport } from "./rpc.ts";
import type { Rule } from "./rules.ts";
import { locateUpgrade, type UpgradeLocation } from "./upgrade.ts";
import { compose, msg, trusted, untrusted } from "./untrusted.ts";

/** Printed first in every report: the tool proposes, a person decides. */
export const PROPOSAL_STATEMENT =
  "wasmlock proposes this change to the lockfile and a person decides whether to accept it. It does not say the new code is safe.";

export type UpdateOutcome = "updated" | "unchanged" | "not-updated";

/** The fields of a pin that a re-pin rewrites. */
export interface PinSummary {
  readonly wasmHash: string;
  readonly reach: Reach;
  readonly codeLedgerHint: number;
  readonly instanceLedgerHint: number;
  readonly pinnedAt: number;
  readonly interfaceDigest: string;
  /** True when the entry holds the full snapshot, false when only the digest. */
  readonly snapshot: boolean;
  readonly metaEntries: number;
  readonly imports: number;
}

export interface UpdateItem {
  readonly id: string;
  readonly label: string | null;
  readonly outcome: UpdateOutcome;
  /** Why a contract was not updated. Empty otherwise. */
  readonly reasons: readonly string[];
  /** The ledger's state against the pin, as `check` reads it. */
  readonly live: { readonly reach: ReachState; readonly wasmHash: string | null } | null;
  readonly before: PinSummary;
  /** The pin as rewritten. Null unless the contract was updated. */
  readonly after: PinSummary | null;
  /** The classifier's report for the change. Null unless the contract was updated. */
  readonly diff: DiffReport | null;
  /** Why a contract was left as it is although its pin still holds: an upgrade is pending. Only set then. */
  readonly note?: string;
  /** True when the classifier found a breaking or potentially breaking interface change. */
  readonly flagged: boolean;
  readonly location: UpgradeLocation | null;
}

export interface UpdateReport {
  readonly version: 1;
  readonly network: Network;
  /** The latest ledger any answer was taken at. Null when nothing was answered. */
  readonly ledger: number | null;
  readonly dryRun: boolean;
  readonly summary: {
    readonly total: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly notUpdated: number;
    readonly flagged: number;
  };
  readonly statement: string;
  readonly scope: string;
  /** 0 when nothing could not be updated, 3 otherwise. Never 1: the pull request decides. */
  readonly exitCode: 0 | 3;
  readonly contracts: readonly UpdateItem[];
}

export function summarizePin(entry: ContractEntry): PinSummary {
  return {
    wasmHash: entry.wasmHash,
    reach: entry.reach,
    codeLedgerHint: entry.codeLedgerHint,
    instanceLedgerHint: entry.instanceLedgerHint,
    pinnedAt: entry.pinnedAt,
    interfaceDigest: entry.interface.digest,
    snapshot: entry.interface.snapshot !== undefined,
    metaEntries: entry.meta?.length ?? 0,
    imports: entry.imports?.length ?? 0,
  };
}

export interface UpdatePlan {
  readonly report: UpdateReport;
  /** The lockfile with every updated entry rewritten, validated. Equal in content to the input when nothing was updated. */
  readonly lockfile: Lockfile;
}

function itemOf(entry: ContractEntry, result: ContractResult, outcome: UpdateOutcome, extra: Partial<UpdateItem> = {}): UpdateItem {
  return {
    id: entry.id,
    label: entry.label ?? null,
    outcome,
    reasons: [],
    live: result.live,
    before: summarizePin(entry),
    after: null,
    diff: null,
    flagged: false,
    location: null,
    ...extra,
  };
}

/**
 * Reads the ledger for the named contracts (all when none is named), and for each one that
 * drifted locates the upgrade, classifies the interface change and builds the re-pinned entry. It
 * writes nothing: the caller writes the lockfile and the report. Never accepts a hash it did not
 * read from the ledger.
 *
 * Throws `ConfigError` for an id the lockfile does not hold, `UsesError` when a contract's `uses`
 * names a function its pinned interface lacks, and `NetworkMismatchError` for an endpoint of
 * another network (all usage errors, nothing is written for any of them). A contract that cannot
 * be read completely is reported as not updated.
 */
export async function planUpdate(
  lockfile: Lockfile,
  ids: readonly string[] | undefined,
  transport: RpcTransport,
  dryRun: boolean,
  userRules: readonly Rule[] = [],
): Promise<UpdatePlan> {
  const byId = new Map(lockfile.contracts.map((contract) => [contract.id, contract]));
  const pick = (id: string): ContractEntry => {
    const entry = byId.get(id);
    if (entry === undefined) throw new ConfigError(`the lockfile does not hold ${id}`);
    return entry;
  };
  const targets: readonly ContractEntry[] = ids === undefined ? lockfile.contracts : [...new Set(ids)].map(pick);

  const { results, ledger, reader } = await evaluateLockfile({ ...lockfile, contracts: targets }, transport, userRules);
  const items: UpdateItem[] = [];
  const replacements = new Map<string, ContractEntry>();
  for (const [index, entry] of targets.entries()) {
    const result = results[index];
    if (result === undefined) throw new Error("evaluateLockfile returned fewer results than contracts");
    if (result.status === "incomplete") {
      items.push(itemOf(entry, result, "not-updated", { reasons: result.reasons }));
      continue;
    }
    if (result.status === "pending") {
      const fired = (result.pending?.rules ?? []).filter((outcome) => outcome.state === "pending");
      const candidates = [...new Set(fired.flatMap((outcome) => (outcome.candidateHash === null ? [] : [outcome.candidateHash])))];
      const note =
        `an upgrade is pending (rule ${fired.map((outcome) => outcome.rule).join(", ")}${candidates.length === 0 ? "" : `, candidate ${candidates.join(", ")}`}): ` +
        "the pin is left as it is, and update re-pins it once the upgrade is applied";
      items.push(itemOf(entry, result, "unchanged", { note }));
      continue;
    }
    if (result.status !== "drift") {
      items.push(itemOf(entry, result, "unchanged"));
      continue;
    }
    const read = readLiveCode(result, ledger, reader);
    if (read.kind === "stellar-asset") {
      items.push(itemOf(entry, result, "not-updated", { reasons: ["the contract no longer runs Wasm code (it is now a Stellar Asset Contract), so there is no code to pin"] }));
      continue;
    }
    if (read.kind === "incomplete") {
      items.push(itemOf(entry, result, "not-updated", { reasons: read.reasons }));
      continue;
    }

    const uses = usesInfo(entry, undefined);
    const pinnedSnapshot = entry.interface.snapshot;
    if (pinnedSnapshot !== undefined) assertUsesKnown(pinnedSnapshot, uses.functions ?? undefined);
    const base: Base = { network: lockfile.network, ledger, entry, liveHash: read.live.wasmHash, uses };
    let diff: DiffReport;
    if (pinnedSnapshot === undefined) {
      diff = incompleteReport(base, [PINNED_SIDE_UNAVAILABLE]);
    } else {
      const classified = classifyChange(entry, uses, read.live.wasm, result);
      diff = completeReport(base, "changed", classified.changes, classified.unreferencedRemovals, classified.notes);
    }

    let location: UpgradeLocation;
    try {
      location = await locateUpgrade(transport, { network: lockfile.network, entry, result });
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      items.push(itemOf(entry, result, "not-updated", { reasons: [compose(msg`the upgrade could not be located (${trusted(error.kind)}): ${untrusted(error.message)}`)] }));
      continue;
    }

    const next = entryFromLive(entry, read.live, pinnedSnapshot !== undefined);
    replacements.set(entry.id, next);
    items.push(
      itemOf(entry, result, "updated", {
        after: summarizePin(next),
        diff,
        flagged: diff.counts.breaking + diff.counts["potentially-breaking"] > 0,
        location,
      }),
    );
  }

  const next = validateLockfile({ ...lockfile, contracts: lockfile.contracts.map((contract) => replacements.get(contract.id) ?? contract) });
  const count = (outcome: UpdateOutcome): number => items.filter((item) => item.outcome === outcome).length;
  const notUpdated = count("not-updated");
  return {
    lockfile: next,
    report: {
      version: 1,
      network: lockfile.network,
      ledger,
      dryRun,
      summary: {
        total: items.length,
        updated: count("updated"),
        unchanged: count("unchanged"),
        notUpdated,
        flagged: items.filter((item) => item.flagged).length,
      },
      statement: PROPOSAL_STATEMENT,
      scope: SCOPE_STATEMENT,
      exitCode: notUpdated > 0 ? 3 : 0,
      contracts: items,
    },
  };
}
