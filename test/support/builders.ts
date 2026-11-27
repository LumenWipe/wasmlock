import { createHash } from "node:crypto";
import { Address, StrKey, xdr } from "@stellar/stellar-sdk/base";
import { codeKey, instanceKey, tagKey } from "../../src/ledger.ts";
import type { RawLedgerEntry } from "../../src/rpc.ts";

/** Builders for synthetic ledger entries. Everything built here is synthetic, never recorded. */

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The code hash of some Wasm bytes: their SHA-256, which is what the ledger names a code entry by. */
export function hashOfCode(code: Uint8Array): string {
  return createHash("sha256").update(code).digest("hex");
}

/** A well-formed contract id derived from a label, so synthetic ids are recognizable and stable. */
export function syntheticContractId(label: string): string {
  return StrKey.encodeContract(createHash("sha256").update(`wasmlock synthetic ${label}`).digest());
}

/** A well-formed 32-byte hash derived from a label. */
export function syntheticHash(label: string): string {
  return sha256Hex(`wasmlock synthetic hash ${label}`);
}

function contractDataEntry(contractId: string, key: xdr.ScVal, val: xdr.ScVal): string {
  return xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: new Address(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.persistent,
      val,
    }),
  ).toXdr("base64");
}

export function instanceEntryXdr(contractId: string, executable: xdr.ContractExecutable, storage: xdr.ScMapEntry[] | null = null): string {
  return contractDataEntry(
    contractId,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({ executable, storage })),
  );
}

/** An instance storage key as `#[contracttype]` writes an enum unit variant: a Vec of one Symbol. */
export const variantKey = (name: string): xdr.ScVal => xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name)]);

/** One instance storage entry. */
export const stored = (key: xdr.ScVal, val: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key, val });

export const u64Val = (value: bigint): xdr.ScVal => xdr.ScVal.scvU64(value);

export const hashVal = (hex: string): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));

export const wasmExecutable = (hash: string): xdr.ContractExecutable =>
  xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, "hex"));

export const stellarAssetExecutable = (): xdr.ContractExecutable => xdr.ContractExecutable.contractExecutableStellarAsset();

export const externalExecutable = (owner: string, tag: string): xdr.ContractExecutable =>
  xdr.ContractExecutable.contractExecutableExternalRef(
    new xdr.ContractExecutableExternalRef({ executableOwner: new Address(owner).toScAddress(), tag }),
  );

export function tagEntryXdr(owner: string, tag: string, hash: string): string {
  return contractDataEntry(owner, xdr.ScVal.scvExecutableTag(tag), xdr.ScVal.scvBytes(Buffer.from(hash, "hex")));
}

/** A code entry with the wasm bytes left out: a check reads the hash, not the code. */
export function codeEntryXdr(hash: string): string {
  return xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: Buffer.from(hash, "hex"), code: new Uint8Array() }),
  ).toXdr("base64");
}

/** A code entry that carries the given bytes as its code. */
export function codeEntryWithBytesXdr(hash: string, code: Uint8Array): string {
  return xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: Buffer.from(hash, "hex"), code }),
  ).toXdr("base64");
}

export function rawEntry(key: string, entryXdr: string, lastModified: number, liveUntil: number): RawLedgerEntry {
  return { key, xdr: entryXdr, lastModifiedLedgerSeq: lastModified, liveUntilLedgerSeq: liveUntil };
}

export const entryFor = {
  instance(
    contractId: string,
    executable: xdr.ContractExecutable,
    lastModified = 100,
    liveUntil = 5_000_000,
    storage: xdr.ScMapEntry[] | null = null,
  ): RawLedgerEntry {
    return rawEntry(instanceKey(contractId), instanceEntryXdr(contractId, executable, storage), lastModified, liveUntil);
  },
  code(hash: string, lastModified = 90, liveUntil = 5_000_000): RawLedgerEntry {
    return rawEntry(codeKey(hash), codeEntryXdr(hash), lastModified, liveUntil);
  },
  codeWithBytes(hash: string, code: Uint8Array, lastModified = 90, liveUntil = 5_000_000): RawLedgerEntry {
    return rawEntry(codeKey(hash), codeEntryWithBytesXdr(hash, code), lastModified, liveUntil);
  },
  tag(owner: string, tag: string, hash: string, lastModified = 95, liveUntil = 5_000_000): RawLedgerEntry {
    return rawEntry(tagKey(owner, tag), tagEntryXdr(owner, tag, hash), lastModified, liveUntil);
  },
};
