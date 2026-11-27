import { evaluateLockfile, type ContractResult } from "./check.ts";
import { ConfigError } from "./config.ts";
import { classifyChange, completeReport, incompleteReport, PINNED_SIDE_UNAVAILABLE, usesInfo, type Base, type DiffReport } from "./diff.ts";
import { assertUsesKnown } from "./interface-diff.ts";
import { codeKey, DecodeError, decodeCodeEntryWithBytes } from "./ledger.ts";
import type { Lockfile } from "./lockfile.ts";
import type { RuleOutcome } from "./pending.ts";
import type { RpcTransport } from "./rpc.ts";
import type { Rule } from "./rules.ts";
import { snapshotFromWasm, SpecError, type WasmInterface } from "./spec.ts";
import { WasmError } from "./wasm.ts";
import { compose, msg, untrusted } from "./untrusted.ts";

export type PendingDiff =
  | { readonly kind: "report"; readonly report: DiffReport }
  /** No contract was named and none of the contracts that name rules is pending. */
  | { readonly kind: "none"; readonly message: string; readonly exitCode: 0 | 3 };

function describeFired(outcomes: readonly RuleOutcome[]): string {
  return outcomes
    .map((outcome) => `${outcome.rule}${outcome.deadline === null ? "" : ` (deadline ${String(outcome.deadline)})`}`)
    .join(", ");
}

/**
 * Diffs the pinned interface of a contract against the CANDIDATE code of its pending upgrade: the
 * code entry named by the hash its rule read from the instance storage, not the code it runs now.
 * It classifies exactly as `diff` does, with the contract's `uses`. Read-only.
 *
 * With no `contractId` the contracts that name rules are read, and the one that is pending is
 * diffed. Throws `ConfigError` for a contract the lockfile does not hold or that names no rules, or
 * when several contracts are pending and none was named; `UsesError` for a `uses` name the pinned
 * interface lacks; `NetworkMismatchError` for an endpoint of another network. Everything that
 * cannot be read or understood is an incomplete report.
 */
export async function diffPending(
  lockfile: Lockfile,
  contractId: string | undefined,
  transport: RpcTransport,
  usesOverride?: readonly string[],
  userRules: readonly Rule[] = [],
): Promise<PendingDiff> {
  const named = (names: readonly string[] | undefined): boolean => names !== undefined && names.length > 0;
  const targets = (() => {
    if (contractId === undefined) return lockfile.contracts.filter((contract) => named(contract.pending));
    const entry = lockfile.contracts.find((contract) => contract.id === contractId);
    if (entry === undefined) throw new ConfigError(`the lockfile does not hold ${contractId}`);
    if (!named(entry.pending)) {
      throw new ConfigError(`${contractId} names no pending rules in the lockfile: add them with wasmlock add --force --pending <rule>`);
    }
    return [entry];
  })();
  if (targets.length === 0) return { kind: "none", message: "no contract in the lockfile names pending rules", exitCode: 0 };

  const { results, ledger, reader } = await evaluateLockfile({ ...lockfile, contracts: targets }, transport, userRules);
  let chosen: ContractResult | undefined;
  if (contractId === undefined) {
    const pending = results.filter((result) => result.status === "pending");
    if (pending.length > 1) {
      throw new ConfigError(`several contracts are pending (${pending.map((result) => result.id).join(", ")}): name one`);
    }
    chosen = pending[0];
    if (chosen === undefined) {
      const summary = results.map((result) => `${result.id} ${result.status}`).join(", ");
      const unread = results.some((result) => result.status === "incomplete");
      return {
        kind: "none",
        message: `no contract is pending (${summary})${unread ? "; some could not be read completely" : ""}`,
        exitCode: unread ? 3 : 0,
      };
    }
  } else {
    chosen = results[0];
  }
  if (chosen === undefined) throw new Error("evaluateLockfile returned no result for one contract");
  const result = chosen;
  const entry = targets.find((contract) => contract.id === result.id);
  if (entry === undefined) throw new Error("the result names a contract that was not asked for");

  const uses = usesInfo(entry, usesOverride);
  const pinnedSnapshot = entry.interface.snapshot;
  if (pinnedSnapshot !== undefined) assertUsesKnown(pinnedSnapshot, uses.functions ?? undefined);
  const liveHash = result.live?.wasmHash ?? null;
  const plain: Base = { network: lockfile.network, ledger, entry, liveHash, uses };
  const done = (report: DiffReport): PendingDiff => ({ kind: "report", report });

  if (result.status === "incomplete") return done(incompleteReport(plain, result.reasons));
  if (result.status === "drift") {
    return done(
      incompleteReport(plain, [
        "the contract already runs code other than the pin, so no upgrade is pending against this pin: run wasmlock check for the details and wasmlock diff for the live code",
      ]),
    );
  }
  if (result.status === "clean") {
    const notes = ["no upgrade is pending for this contract: nothing to compare", ...(result.pending?.notes ?? [])];
    return done(completeReport(plain, "unchanged", [], [], notes));
  }

  const fired = (result.pending?.rules ?? []).filter((outcome) => outcome.state === "pending");
  const candidates = [...new Set(fired.flatMap((outcome) => (outcome.candidateHash === null ? [] : [outcome.candidateHash])))];
  const [candidate, ...others] = candidates;
  if (candidate === undefined) {
    return done(incompleteReport(plain, [`the rule that fired (${describeFired(fired)}) names no candidate code hash, so there is no code to diff`]));
  }
  if (others.length > 0) {
    return done(incompleteReport(plain, [`the rules that fired name different candidate code hashes (${candidates.join(", ")}): the candidate is ambiguous`]));
  }
  const base: Base = { ...plain, candidateHash: candidate };
  if (pinnedSnapshot === undefined) return done(incompleteReport(base, [PINNED_SIDE_UNAVAILABLE]));

  reader.want(codeKey(candidate));
  await reader.flush();
  const code = reader.get(codeKey(candidate), "the candidate code entry");
  if (!code.ok) return done(incompleteReport(base, [code.reason]));
  let next: WasmInterface;
  try {
    const decoded = decodeCodeEntryWithBytes(code.entry.xdr);
    if (decoded.hash !== candidate) throw new DecodeError("the code entry holds another hash than its key");
    next = snapshotFromWasm(decoded.code);
  } catch (error) {
    if (error instanceof DecodeError || error instanceof WasmError || error instanceof SpecError) {
      return done(incompleteReport(base, [compose(msg`the candidate code cannot be read: ${untrusted(error.message)}`)]));
    }
    throw error;
  }

  const classified = classifyChange(entry, uses, next, result);
  const notes = [
    `compared with the candidate code ${candidate}, which the contract will run once the pending upgrade is applied (${describeFired(fired)}); the upgrade may still be reverted`,
    ...classified.notes,
  ];
  return done(completeReport(base, "changed", classified.changes, classified.unreferencedRemovals, notes));
}
