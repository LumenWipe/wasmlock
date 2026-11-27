import { describe, expect, test } from "bun:test";
import { xdr } from "@stellar/stellar-sdk/base";
import {
  codeKey,
  DecodeError,
  decodeCodeEntry,
  decodeInstanceEntry,
  decodeTagEntry,
  describeExecutable,
  instanceKey,
  tagKey,
} from "../src/ledger.ts";
import {
  codeEntryXdr,
  externalExecutable,
  instanceEntryXdr,
  stellarAssetExecutable,
  syntheticContractId,
  syntheticHash,
  tagEntryXdr,
  wasmExecutable,
} from "./support/builders.ts";
import { AGGREGATOR_HASH, AQUARIUS_ROUTER, entriesOf, ROUTER_HASH, SOROSWAP_AGGREGATOR, USDC_SAC } from "./support/fixtures.ts";

const real = new Map(entriesOf("mainnet.json").map((entry) => [entry.key, entry]));

describe("keys", () => {
  test("keys built here equal the keys recorded from a real provider", () => {
    for (const key of [instanceKey(AQUARIUS_ROUTER), instanceKey(SOROSWAP_AGGREGATOR), instanceKey(USDC_SAC), codeKey(ROUTER_HASH), codeKey(AGGREGATOR_HASH)]) {
      expect(real.has(key)).toBe(true);
    }
  });
});

describe("recorded entries", () => {
  test("the Aquarius router and the aggregator run Wasm, with the recorded hashes", () => {
    expect(decodeInstanceEntry(real.get(instanceKey(AQUARIUS_ROUTER))?.xdr ?? "")).toEqual({ kind: "wasm", wasmHash: ROUTER_HASH });
    expect(decodeInstanceEntry(real.get(instanceKey(SOROSWAP_AGGREGATOR))?.xdr ?? "")).toEqual({ kind: "wasm", wasmHash: AGGREGATOR_HASH });
  });

  test("the USDC contract is a Stellar Asset Contract", () => {
    expect(decodeInstanceEntry(real.get(instanceKey(USDC_SAC))?.xdr ?? "")).toEqual({ kind: "stellar-asset" });
  });

  test("a recorded code entry decodes to the hash in its key", () => {
    expect(decodeCodeEntry(real.get(codeKey(ROUTER_HASH))?.xdr ?? "")).toBe(ROUTER_HASH);
  });
});

describe("synthetic entries", () => {
  const owner = syntheticContractId("owner");
  const hash = syntheticHash("h");

  test("an external reference decodes to its owner and tag", () => {
    expect(decodeInstanceEntry(instanceEntryXdr(syntheticContractId("c"), externalExecutable(owner, "tag-1")))).toEqual({
      kind: "external",
      owner,
      tag: "tag-1",
    });
  });

  test("an external reference owned by an account cannot be followed", () => {
    const account = xdr.ScAddress.scAddressTypeAccount(
      xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 7)),
    );
    const executable = xdr.ContractExecutable.contractExecutableExternalRef(
      new xdr.ContractExecutableExternalRef({ executableOwner: account, tag: "t" }),
    );
    expect(describeExecutable(executable).kind).toBe("unknown");
  });

  test("a tag that is not valid UTF-8 cannot be followed", () => {
    const executable = xdr.ContractExecutable.contractExecutableExternalRef(
      new xdr.ContractExecutableExternalRef({
        executableOwner: externalOwner(owner),
        tag: new Uint8Array([0xff, 0xfe]),
      }),
    );
    expect(describeExecutable(executable).kind).toBe("unknown");
  });

  test("an arm this version does not know is unknown, never guessed", () => {
    const future = { type: "contractExecutableFuture" } as unknown as xdr.ContractExecutable;
    expect(describeExecutable(future)).toEqual({ kind: "unknown", arm: "contractExecutableFuture" });
  });

  test("a tag entry decodes to its 32-byte hash", () => {
    expect(decodeTagEntry(tagEntryXdr(owner, "t", hash))).toBe(hash);
  });

  test("wrong shapes are DecodeErrors, not crashes", () => {
    const instance = instanceEntryXdr(syntheticContractId("c"), wasmExecutable(hash));
    expect(() => decodeInstanceEntry("not xdr")).toThrow(DecodeError);
    expect(() => decodeInstanceEntry(codeEntryXdr(hash))).toThrow(DecodeError);
    expect(() => decodeTagEntry(instance)).toThrow(DecodeError);
    expect(() => decodeCodeEntry(instance)).toThrow(DecodeError);
    const shortTag = xdr.LedgerEntryData.contractData(
      new xdr.ContractDataEntry({
        ext: xdr.ExtensionPoint.v0(),
        contract: externalOwner(owner),
        key: xdr.ScVal.scvExecutableTag("t"),
        durability: xdr.ContractDataDurability.persistent,
        val: xdr.ScVal.scvBytes(Buffer.alloc(31)),
      }),
    ).toXdr("base64");
    expect(() => decodeTagEntry(shortTag)).toThrow(DecodeError);
    expect(() => decodeInstanceEntry(instanceEntryXdr(syntheticContractId("c"), stellarAssetExecutable()))).not.toThrow();
  });

  test("tagKey differs by owner and by tag", () => {
    expect(tagKey(owner, "a")).not.toBe(tagKey(owner, "b"));
    expect(tagKey(owner, "a")).not.toBe(tagKey(syntheticContractId("other"), "a"));
  });
});

function externalOwner(id: string): xdr.ScAddress {
  const executable = externalExecutable(id, "x");
  if (executable.type !== "contractExecutableExternalRef") throw new Error("unreachable");
  return executable.externalRef.executableOwner;
}

describe("decodeVerifiedCode", () => {
  test("returns the code bytes of an entry whose bytes hash to the requested hash", async () => {
    const { decodeVerifiedCode } = await import("../src/ledger.ts");
    const { codeEntryWithBytesXdr, hashOfCode } = await import("./support/builders.ts");
    const code = Uint8Array.from([1, 2, 3]);
    const hash = hashOfCode(code);
    expect([...decodeVerifiedCode(codeEntryWithBytesXdr(hash, code), hash)]).toEqual([1, 2, 3]);
  });

  test("rejects what is not a code entry, and a key that is not the requested hash", async () => {
    const { decodeVerifiedCode, DecodeError } = await import("../src/ledger.ts");
    const { codeEntryWithBytesXdr, hashOfCode, syntheticHash, tagEntryXdr, syntheticContractId } = await import("./support/builders.ts");
    const code = Uint8Array.from([1, 2, 3]);
    const hash = hashOfCode(code);
    expect(() => decodeVerifiedCode(tagEntryXdr(syntheticContractId("o"), "t", hash), hash)).toThrow(DecodeError);
    expect(() => decodeVerifiedCode("not xdr", hash)).toThrow(DecodeError);
    expect(() => decodeVerifiedCode(codeEntryWithBytesXdr(syntheticHash("x"), code), hash)).toThrow("another hash than its key");
  });

  test("bytes that hash to another hash are a CodeHashMismatchError: empty, one byte off, other code", async () => {
    const { decodeVerifiedCode, CodeHashMismatchError } = await import("../src/ledger.ts");
    const { codeEntryWithBytesXdr, hashOfCode } = await import("./support/builders.ts");
    const code = Uint8Array.from([1, 2, 3, 4]);
    const hash = hashOfCode(code);
    for (const served of [new Uint8Array(), Uint8Array.from([1, 2, 3, 5]), Uint8Array.from([1, 2, 3]), Uint8Array.from([9, 9])]) {
      expect(() => decodeVerifiedCode(codeEntryWithBytesXdr(hash, served), hash)).toThrow(CodeHashMismatchError);
    }
    expect(() => decodeVerifiedCode(codeEntryWithBytesXdr(hash, new Uint8Array()), hash)).toThrow("does not hash to the requested hash");
  });

  test("a 1 MiB module is hashed in well under a second", async () => {
    const { decodeVerifiedCode } = await import("../src/ledger.ts");
    const { codeEntryWithBytesXdr, hashOfCode } = await import("./support/builders.ts");
    const code = new Uint8Array(1024 * 1024).fill(7);
    const xdr = codeEntryWithBytesXdr(hashOfCode(code), code);
    const started = performance.now();
    expect(decodeVerifiedCode(xdr, hashOfCode(code)).length).toBe(code.length);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});
