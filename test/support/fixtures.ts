import { readFileSync } from "node:fs";
import type { ContractEntry, Lockfile } from "../../src/lockfile.ts";
import { networkIdOf, NETWORK_PASSPHRASES } from "../../src/network.ts";
import type { RawLedgerEntry } from "../../src/rpc.ts";

export const AQUARIUS_ROUTER = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";
export const SOROSWAP_AGGREGATOR = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";
export const USDC_SAC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
export const ROUTER_HASH = "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107";
export const ROUTER_HASH_BEFORE = "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3";
export const AGGREGATOR_HASH = "72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f";

export const FIXTURE_DIR = new URL("../fixtures/rpc/", import.meta.url);

interface FixtureFile {
  readonly synthetic: boolean;
  readonly exchanges: readonly {
    readonly request: { readonly method: string };
    readonly response: { readonly result: { readonly entries?: readonly RawLedgerEntry[]; readonly latestLedger?: number } };
  }[];
}

export function readFixture(name: string): FixtureFile {
  return JSON.parse(readFileSync(new URL(name, FIXTURE_DIR), "utf8")) as FixtureFile;
}

/** Every entry of every recorded getLedgerEntries response in a fixture file. */
export function entriesOf(name: string): RawLedgerEntry[] {
  return readFixture(name).exchanges.flatMap((exchange) =>
    exchange.request.method === "getLedgerEntries" ? [...(exchange.response.result.entries ?? [])] : [],
  );
}

export function pin(id: string, wasmHash: string, extra: Partial<ContractEntry> = {}): ContractEntry {
  return {
    id,
    reach: { kind: "wasm" },
    wasmHash,
    codeLedgerHint: 1,
    instanceLedgerHint: 1,
    pinnedAt: 1,
    interface: { digest: `sha256:${"0".repeat(64)}` },
    ...extra,
  };
}

export function lockfileOf(contracts: readonly ContractEntry[], network: "mainnet" | "testnet" = "mainnet"): Lockfile {
  return { version: 1, network, networkId: networkIdOf(NETWORK_PASSPHRASES[network]), contracts };
}
