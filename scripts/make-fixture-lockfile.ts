import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { xdr } from "@stellar/stellar-sdk/base";
import { codeKey, instanceKey } from "../src/ledger.ts";
import { serializeLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { networkIdOf, NETWORK_PASSPHRASES } from "../src/network.ts";
import { snapshotFromWasm } from "../src/spec.ts";

/**
 * Writes the committed fixtures that let `wasmlock diff` run offline. Dev script, never run in CI:
 *
 *   bun scripts/make-fixture-lockfile.ts
 *
 * From the full Wasm files in test/fixtures/wasm (named by their sha256, which is the code hash) it writes
 * - test/fixtures/lockfile/diff-aquarius.json and diff-soroswap.json: a lockfile that pins each
 *   contract at the code hash before its upgrade, with the real snapshot, meta and imports read
 *   from the file of that hash (no `uses`: undeclared);
 * - test/fixtures/rpc/diff-upgrades.json: SYNTHETIC replay data. The instance entries and the
 *   network answers are copied from the recorded mainnet fixture; the code entries of the two
 *   upgraded hashes are rebuilt to carry the full, real Wasm as their code bytes, which the recorded
 *   fixture elides. The tool checks that those bytes hash to the entry's hash, so they must be the
 *   real code.
 */

const ROOT = new URL("../test/fixtures/", import.meta.url);

const CONTRACTS = [
  {
    file: "diff-aquarius.json",
    label: "aquarius-router",
    id: "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK",
    before: "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3",
    after: "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107",
    codeLedgerHint: 64577662,
    instanceLedgerHint: 65000000,
  },
  {
    file: "diff-soroswap.json",
    label: "soroswap-aggregator",
    id: "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4",
    before: "437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190",
    after: "72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f",
    codeLedgerHint: 65628319,
    instanceLedgerHint: 65628395,
  },
] as const;

const PINNED_AT = 65694716;

interface Entry {
  key: string;
  xdr: string;
  lastModifiedLedgerSeq: number;
  liveUntilLedgerSeq?: number;
}
interface Exchange {
  request: { method: string; params?: unknown };
  response: { jsonrpc: "2.0"; result: Record<string, unknown> };
}

function full(hash: string): Uint8Array {
  const bytes = readFileSync(new URL(`wasm/${hash}.wasm`, ROOT));
  if (createHash("sha256").update(bytes).digest("hex") !== hash) throw new Error(`wasm/${hash}.wasm does not hash to its name`);
  return bytes;
}

const recorded = JSON.parse(readFileSync(new URL("rpc/mainnet.json", ROOT), "utf8")) as { exchanges: Exchange[] };
const pool = new Map<string, Entry>();
for (const exchange of recorded.exchanges) {
  if (exchange.request.method !== "getLedgerEntries") continue;
  for (const entry of (exchange.response.result["entries"] as Entry[] | undefined) ?? []) pool.set(entry.key, entry);
}

function recordedEntry(key: string): Entry {
  const entry = pool.get(key);
  if (entry === undefined) throw new Error(`the recorded fixture lacks ${key}`);
  return entry;
}

function codeEntryWithBytes(hash: string, code: Uint8Array): string {
  return xdr.LedgerEntryData.contractCode(
    new xdr.ContractCodeEntry({ ext: xdr.ContractCodeEntryExt.v0(), hash: Buffer.from(hash, "hex"), code }),
  ).toXdr("base64");
}

const contracts: ContractEntry[] = [];
const entries: Entry[] = [];
for (const spec of CONTRACTS) {
  const before = snapshotFromWasm(full(spec.before));
  const entry: ContractEntry = {
    id: spec.id,
    label: spec.label,
    reach: { kind: "wasm" },
    wasmHash: spec.before,
    codeLedgerHint: spec.codeLedgerHint,
    instanceLedgerHint: spec.instanceLedgerHint,
    pinnedAt: PINNED_AT,
    interface: { digest: before.digest, snapshot: before.snapshot },
    meta: before.meta,
    imports: before.imports,
  };
  const lockfile: Lockfile = {
    version: 1,
    network: "mainnet",
    networkId: networkIdOf(NETWORK_PASSPHRASES.mainnet),
    contracts: [entry],
  };
  writeFileSync(new URL(`lockfile/${spec.file}`, ROOT), serializeLockfile(lockfile));
  contracts.push(entry);

  entries.push(recordedEntry(instanceKey(spec.id)));
  const live = recordedEntry(codeKey(spec.after));
  entries.push({ ...live, xdr: codeEntryWithBytes(spec.after, full(spec.after)) });
}

const network = recorded.exchanges.find((exchange) => exchange.request.method === "getNetwork");
const latest = recorded.exchanges.find((exchange) => exchange.request.method === "getLatestLedger");
if (network === undefined || latest === undefined) throw new Error("the recorded fixture lacks the network answers");
const latestLedger = Number(latest.response.result["sequence"]);

const fixture = {
  recordedAt: null,
  endpoint: null,
  synthetic: true,
  note:
    "SYNTHETIC. Replay data for the diff of two real upgrades. The network answers and the instance entries are copied from " +
    "mainnet.json; the code entries of the upgraded hashes carry the full Wasm as their code, " +
    "bytes that hash to the entry's code hash. See test/fixtures/README.md.",
  elided: [],
  exchanges: [
    network,
    latest,
    {
      request: { method: "getLedgerEntries", params: { keys: entries.map((entry) => entry.key) } },
      response: { jsonrpc: "2.0", result: { entries, latestLedger } },
    },
  ],
};
writeFileSync(new URL("rpc/diff-upgrades.json", ROOT), `${JSON.stringify(fixture, null, 1)}\n`);
console.log(`wrote ${String(contracts.length)} lockfiles and rpc/diff-upgrades.json`);
