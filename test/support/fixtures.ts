import { readFileSync } from "node:fs";
import type { ContractEntry, Lockfile } from "../../src/lockfile.ts";
import { networkIdOf, NETWORK_PASSPHRASES } from "../../src/network.ts";
import type { RawEvent, RawLedgerEntry, RawTransaction } from "../../src/rpc.ts";
import { FakeLedger, type FakeOptions } from "./fake.ts";

export const AQUARIUS_ROUTER = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";
export const SOROSWAP_AGGREGATOR = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";
export const USDC_SAC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
export const ROUTER_HASH = "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107";
export const ROUTER_HASH_BEFORE = "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3";
export const AGGREGATOR_HASH = "72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f";

/** The full, real Wasm of one of the four committed contract versions: its SHA-256 is `hash`. */
export function realWasm(hash: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`../fixtures/wasm/${hash}.wasm`, import.meta.url)));
}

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

interface RecordedExchange {
  readonly request: { readonly method: string };
  readonly response: { readonly result: Record<string, unknown> };
}

/**
 * A fake provider that answers like the recorded mainnet upgrades: the two instances and the code
 * entries of both versions of each contract (`diff-upgrades.json`), the events, transactions and
 * source accounts recorded for the two upgrades (`upgrade-events.json`), and the USDC Stellar Asset
 * Contract (`mainnet.json`). `latestLedger` is the one the entries were read at.
 */
export function recordedLedger(options: FakeOptions = {}): FakeLedger {
  const exchanges = readFixture("upgrade-events.json").exchanges as readonly RecordedExchange[];
  const of = (method: string): RecordedExchange[] => exchanges.filter((exchange) => exchange.request.method === method);
  const health = of("getHealth")[0]?.response.result as { latestLedger: number; oldestLedger: number };
  return new FakeLedger([...entriesOf("mainnet.json"), ...entriesOf("diff-upgrades.json"), ...entriesOf("upgrade-events.json")], {
    latestLedger: health.latestLedger,
    oldestLedger: health.oldestLedger,
    events: of("getEvents").flatMap((exchange) => exchange.response.result["events"] as RawEvent[]),
    transactions: new Map(of("getTransaction").map((exchange) => [exchange.response.result["txHash"] as string, exchange.response.result as unknown as RawTransaction])),
    ...options,
  });
}

/**
 * A fake provider that answers like the RECONSTRUCTED pending state of the Aquarius router
 * (`pending-aquarius.json`): the instance after commit_upgrade and before apply_upgrade, and the
 * code entries of the old and the new hash. `closeTime` is the one the fixture chose; pass another
 * to move the ledger across the deadline.
 */
export function pendingLedger(options: FakeOptions = {}): FakeLedger {
  const fixture = readFixture("pending-aquarius.json");
  const latest = fixture.exchanges.find((exchange) => exchange.request.method === "getLatestLedger")?.response.result as unknown as {
    sequence: number;
    closeTime: string;
  };
  return new FakeLedger(entriesOf("pending-aquarius.json"), { latestLedger: latest.sequence, closeTime: Number(latest.closeTime), ...options });
}

/** The deadline the reconstructed commit set: the close time of its ledger plus three days. */
export const ROUTER_DEADLINE = 1_795_346_903;
export const PENDING_CLOSE_TIME = 1_795_087_743;
