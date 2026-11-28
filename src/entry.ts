import { isArchived, type ContractResult, type EntryReader } from "./check.ts";
import { codeKey, DecodeError, decodeVerifiedCode } from "./ledger.ts";
import type { ContractEntry, Reach } from "./lockfile.ts";
import { snapshotFromWasm, SpecError, type WasmInterface } from "./spec.ts";
import { WasmError } from "./wasm.ts";
import { compose, msg, untrusted } from "./untrusted.ts";

/** Everything a pin records about the code a contract runs, every value read from the ledger. */
export interface LiveCode {
  readonly reach: Reach;
  readonly wasmHash: string;
  readonly codeLedgerHint: number;
  readonly instanceLedgerHint: number;
  readonly pinnedAt: number;
  /** An entry the pin rests on was archived when it was read. */
  readonly archived: boolean;
  readonly wasm: WasmInterface;
}

export type LiveRead =
  | { readonly kind: "code"; readonly live: LiveCode }
  /** The contract is a Stellar Asset Contract: it has no Wasm to pin. */
  | { readonly kind: "stellar-asset" }
  | { readonly kind: "incomplete"; readonly reasons: readonly string[] };

/**
 * Turns an evaluated contract and the entries the evaluation read into what a pin records. Pure:
 * it reads nothing more. Anything that is not completely known is `incomplete`, with the reason;
 * no value is ever filled in.
 */
export function readLiveCode(result: ContractResult, ledger: number | null, reader: EntryReader): LiveRead {
  const { live, entries } = result;
  if (result.status === "incomplete" || live === null) return { kind: "incomplete", reasons: result.reasons };
  if (live.reach.kind === "stellar-asset") return { kind: "stellar-asset" };
  const incomplete = (reason: string): LiveRead => ({ kind: "incomplete", reasons: [reason] });
  const hash = live.wasmHash;
  if (hash === null || entries.instance === null || ledger === null) return incomplete("the live code hash or the instance entry is not known");
  const code = reader.get(codeKey(hash), "the code entry");
  if (!code.ok) return incomplete(code.reason);

  let wasm: WasmInterface;
  try {
    wasm = snapshotFromWasm(decodeVerifiedCode(code.entry.xdr, hash));
  } catch (error) {
    if (error instanceof DecodeError || error instanceof WasmError || error instanceof SpecError) {
      return incomplete(compose(msg`the live code cannot be read: ${untrusted(error.message)}`));
    }
    throw error;
  }

  let reach: Reach = { kind: "wasm" };
  if (live.reach.kind === "external") {
    if (entries.ownerEntry === null) return incomplete("the owner's tag entry was not read");
    reach = {
      kind: "external",
      owner: live.reach.owner,
      tag: live.reach.tag,
      ownerEntry: { hash, lastModifiedLedger: entries.ownerEntry.lastModifiedLedgerSeq },
    };
  }
  return {
    kind: "code",
    live: {
      reach,
      wasmHash: hash,
      codeLedgerHint: code.stamp.lastModifiedLedgerSeq,
      instanceLedgerHint: entries.instance.lastModifiedLedgerSeq,
      pinnedAt: ledger,
      archived: result.archived || isArchived(code.stamp),
      wasm,
    },
  };
}

/** What a pin keeps of an entry across a re-pin: the integrator's own fields. */
export type Kept = Pick<ContractEntry, "id" | "label" | "uses" | "pending">;

/**
 * Builds the entry for what the ledger says now. With `snapshot` false only the digest is stored,
 * which is what a pin made with `--no-snapshot` keeps. `meta` and `imports` always come from the
 * live code.
 */
export function entryFromLive(kept: Kept, live: LiveCode, snapshot: boolean): ContractEntry {
  return {
    id: kept.id,
    ...(kept.label !== undefined && { label: kept.label }),
    reach: live.reach,
    wasmHash: live.wasmHash,
    codeLedgerHint: live.codeLedgerHint,
    instanceLedgerHint: live.instanceLedgerHint,
    pinnedAt: live.pinnedAt,
    interface: snapshot ? { digest: live.wasm.digest, snapshot: live.wasm.snapshot } : { digest: live.wasm.digest },
    meta: live.wasm.meta,
    imports: live.wasm.imports,
    ...(live.archived && { archivedWhenPinned: true as const }),
    ...(kept.uses !== undefined && { uses: kept.uses }),
    ...(kept.pending !== undefined && { pending: kept.pending }),
  };
}
