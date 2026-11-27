import { createHash } from "node:crypto";
import { Address, xdr } from "@stellar/stellar-sdk/base";

/** The ledger bytes are not what the schema says they are. Reported as an incomplete read. */
export class DecodeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecodeError";
  }
}

/** How an instance reaches its code, as the ledger states it. */
export type Executable =
  | { readonly kind: "wasm"; readonly wasmHash: string }
  | { readonly kind: "stellar-asset" }
  | { readonly kind: "external"; readonly owner: string; readonly tag: string }
  /** An arm this version does not understand. The reader never guesses at it. */
  | { readonly kind: "unknown"; readonly arm: string };

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

export function instanceKey(contractId: string): string {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(contractId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXdr("base64");
}

export function codeKey(wasmHash: string): string {
  return xdr.LedgerKey.contractCode(
    new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") }),
  ).toXdr("base64");
}

/** The owner's persistent entry that holds the hash a CAP-85 tag names. */
export function tagKey(owner: string, tag: string): string {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: new Address(owner).toScAddress(),
      key: xdr.ScVal.scvExecutableTag(tag),
      durability: xdr.ContractDataDurability.persistent,
    }),
  ).toXdr("base64");
}

/** Describes an executable arm. Anything but the three known arms is `unknown`, never a guess. */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function describeExecutable(executable: xdr.ContractExecutable): Executable {
  switch (executable.type) {
    case "contractExecutableWasm":
      return { kind: "wasm", wasmHash: hex(executable.wasmHash.toBytes()) };
    case "contractExecutableStellarAsset":
      return { kind: "stellar-asset" };
    case "contractExecutableExternalRef": {
      const ref = executable.externalRef;
      // An account cannot hold the tag entry, so such a reference cannot be followed.
      if (ref.executableOwner.type !== "scAddressTypeContract") {
        return { kind: "unknown", arm: "externalRef with a non-contract owner" };
      }
      let tag: string;
      try {
        tag = ref.tag.toStringStrict();
      } catch {
        return { kind: "unknown", arm: "externalRef with a tag that is not valid UTF-8" };
      }
      return { kind: "external", owner: Address.fromScAddress(ref.executableOwner).toString(), tag };
    }
    default: {
      const arm: string = (executable as { readonly type: string }).type;
      return { kind: "unknown", arm };
    }
  }
}

function decodeEntryData(entryXdr: string): xdr.LedgerEntryData {
  try {
    return xdr.LedgerEntryData.fromXdr(entryXdr, "base64");
  } catch {
    throw new DecodeError("the ledger entry is not valid XDR");
  }
}

/** The executable of an instance entry (the `xdr` field of a `getLedgerEntries` result). */
export function decodeInstanceEntry(entryXdr: string): Executable {
  const data = decodeEntryData(entryXdr);
  if (data.type !== "contractData") throw new DecodeError("the instance entry is not contract data");
  const val = data.contractData.val;
  if (val.type !== "scvContractInstance") throw new DecodeError("the instance entry does not hold an instance");
  return describeExecutable(val.instance.executable);
}

/**
 * The instance storage map of an instance entry: the key and value of every entry, in ledger
 * order. Empty when the instance has no storage.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function decodeInstanceStorage(entryXdr: string): readonly xdr.ScMapEntry[] {
  const data = decodeEntryData(entryXdr);
  if (data.type !== "contractData") throw new DecodeError("the instance entry is not contract data");
  const val = data.contractData.val;
  if (val.type !== "scvContractInstance") throw new DecodeError("the instance entry does not hold an instance");
  return val.instance.storage ?? [];
}

/** The hash held by an owner's tag entry: 32 bytes, as lowercase hex. */
export function decodeTagEntry(entryXdr: string): string {
  const data = decodeEntryData(entryXdr);
  if (data.type !== "contractData") throw new DecodeError("the tag entry is not contract data");
  const val = data.contractData.val;
  if (val.type !== "scvBytes") throw new DecodeError("the tag entry does not hold bytes");
  const bytes = val.bytes.toBytes();
  if (bytes.length !== 32) throw new DecodeError("the tag entry does not hold a 32-byte hash");
  return hex(bytes);
}

/** The hash of a code entry. The code bytes themselves are not needed to check a pin. */
export function decodeCodeEntry(entryXdr: string): string {
  const data = decodeEntryData(entryXdr);
  if (data.type !== "contractCode") throw new DecodeError("the code entry is not contract code");
  return hex(data.contractCode.hash.toBytes());
}

/** The code bytes of a code entry do not hash to the hash they were requested under. */
export class CodeHashMismatchError extends DecodeError {
  constructor() {
    super("the code the provider returned does not hash to the requested hash");
    this.name = "CodeHashMismatchError";
  }
}

/**
 * The code bytes of a code entry that was requested under `requestedHash`. A Soroban code hash is
 * the SHA-256 of the Wasm bytes, so this proves that the provider served the code that was asked
 * for: the entry must carry the requested hash in its key AND the bytes must hash to it. The bytes
 * are hashed once, here, before anything parses them; a provider that serves other bytes under the
 * hash gets a {@link CodeHashMismatchError} and its bytes are never parsed. `check` keeps to
 * {@link decodeCodeEntry} and never touches the bytes.
 */
export function decodeVerifiedCode(entryXdr: string, requestedHash: string): Uint8Array {
  const data = decodeEntryData(entryXdr);
  if (data.type !== "contractCode") throw new DecodeError("the code entry is not contract code");
  if (hex(data.contractCode.hash.toBytes()) !== requestedHash) throw new DecodeError("the code entry holds another hash than its key");
  const code = data.contractCode.code;
  if (createHash("sha256").update(code).digest("hex") !== requestedHash) throw new CodeHashMismatchError();
  return code;
}
