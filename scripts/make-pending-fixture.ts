import { readFileSync, writeFileSync } from "node:fs";
import { xdr } from "@stellar/stellar-sdk/base";
import { codeKey, instanceKey } from "../src/ledger.ts";
import { parseLockfile, serializeLockfile } from "../src/lockfile.ts";

/**
 * Writes the fixtures for a pending upgrade. Dev script, never run in CI:
 *
 *   bun scripts/make-pending-fixture.ts
 *
 * - test/fixtures/rpc/pending-aquarius.json is RECONSTRUCTED, not recorded. The commit of the
 *   Aquarius router upgrade (ledger 65560332, closed at unix time 1795087703) left the public
 *   provider's retained window, so the instance entry as it stood between the commit and the apply
 *   cannot be read any more. It is rebuilt from the real instance entry in rpc/mainnet.json with
 *   the SDK's XDR types, changing only what the decoded commit transaction shows: `FutureWASM`
 *   is the new hash (2f8e7d7f...), `UpgradeDeadline` is 1795346903 (the close time plus three
 *   days) and the executable is still the OLD hash (c99539b0...). The sequence of the latest ledger
 *   (65560340) and its close time (1795087743) are chosen, shortly after the commit.
 *   The code entries are the recorded one of the old hash and the stripped-Wasm one of the new
 *   hash (as in rpc/diff-upgrades.json).
 * - test/fixtures/lockfile/diff-aquarius-pending.json is diff-aquarius.json with the
 *   `aquarius-timelock` rule named under `pending`.
 */

const ROOT = new URL("../test/fixtures/", import.meta.url);
const ROUTER = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";
const OLD_HASH = "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3";
const NEW_HASH = "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107";
const COMMIT_LEDGER = 65560332;
const DEADLINE = 1795346903n;
const LATEST_LEDGER = 65560340;
const CLOSE_TIME = "1795087743";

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

function pool(file: string): Map<string, Entry> {
  const fixture = JSON.parse(readFileSync(new URL(file, ROOT), "utf8")) as { exchanges: Exchange[] };
  const out = new Map<string, Entry>();
  for (const exchange of fixture.exchanges) {
    if (exchange.request.method !== "getLedgerEntries") continue;
    for (const entry of (exchange.response.result["entries"] as Entry[] | undefined) ?? []) out.set(entry.key, entry);
  }
  return out;
}

function need(entries: Map<string, Entry>, key: string): Entry {
  const entry = entries.get(key);
  if (entry === undefined) throw new Error(`the fixture lacks ${key}`);
  return entry;
}

const recorded = pool("rpc/mainnet.json");
const upgrades = pool("rpc/diff-upgrades.json");

const real = need(recorded, instanceKey(ROUTER));
const data = xdr.LedgerEntryData.fromXdr(real.xdr, "base64");
if (data.type !== "contractData" || data.contractData.val.type !== "scvContractInstance") throw new Error("not an instance entry");
const { contract, key, durability, ext } = data.contractData;

const symbolOf = (entry: xdr.ScMapEntry): string => {
  const k = entry.key;
  if (k.type !== "scvVec" || k.vec === null || k.vec[0]?.type !== "scvSymbol") return "";
  return k.vec[0].sym.toString();
};
let changed = 0;
const storage = (data.contractData.val.instance.storage ?? []).map((entry) => {
  const name = symbolOf(entry);
  if (name === "FutureWASM") {
    changed += 1;
    return new xdr.ScMapEntry({ key: entry.key, val: xdr.ScVal.scvBytes(Buffer.from(NEW_HASH, "hex")) });
  }
  if (name === "UpgradeDeadline") {
    changed += 1;
    return new xdr.ScMapEntry({ key: entry.key, val: xdr.ScVal.scvU64(DEADLINE) });
  }
  return entry;
});
if (changed !== 2) throw new Error("the recorded instance lacks FutureWASM or UpgradeDeadline");

const pendingInstance = xdr.LedgerEntryData.contractData(
  new xdr.ContractDataEntry({
    ext,
    contract,
    key,
    durability,
    val: xdr.ScVal.scvContractInstance(
      new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(OLD_HASH, "hex")), storage }),
    ),
  }),
).toXdr("base64");

const entries: Entry[] = [
  { ...real, xdr: pendingInstance, lastModifiedLedgerSeq: COMMIT_LEDGER },
  need(recorded, codeKey(OLD_HASH)),
  need(upgrades, codeKey(NEW_HASH)),
];

const network = (JSON.parse(readFileSync(new URL("rpc/mainnet.json", ROOT), "utf8")) as { exchanges: Exchange[] }).exchanges.find(
  (exchange) => exchange.request.method === "getNetwork",
);
if (network === undefined) throw new Error("the recorded fixture lacks getNetwork");

const fixture = {
  recordedAt: null,
  endpoint: null,
  synthetic: true,
  reconstructed: true,
  note:
    "RECONSTRUCTED, not recorded. The Aquarius router instance entry as it stood after commit_upgrade and before apply_upgrade, " +
    "rebuilt from the real instance entry in mainnet.json: FutureWASM is the new hash, UpgradeDeadline is 1795346903 and the executable " +
    "is the old hash, as the decoded commit transaction (ledger 65560332) shows. The latest ledger and its close time are chosen. " +
    "The code entries are the recorded one of the old hash and the stripped-Wasm one of the new hash. See test/fixtures/README.md.",
  elided: [],
  exchanges: [
    network,
    { request: { method: "getLatestLedger" }, response: { jsonrpc: "2.0", result: { protocolVersion: 30, sequence: LATEST_LEDGER, closeTime: CLOSE_TIME } } },
    {
      request: { method: "getLedgerEntries", params: { keys: entries.map((entry) => entry.key) } },
      response: { jsonrpc: "2.0", result: { entries, latestLedger: LATEST_LEDGER } },
    },
  ],
};
writeFileSync(new URL("rpc/pending-aquarius.json", ROOT), `${JSON.stringify(fixture, null, 1)}\n`);

const base = parseLockfile(readFileSync(new URL("lockfile/diff-aquarius.json", ROOT), "utf8"));
const [only] = base.contracts;
if (only === undefined) throw new Error("diff-aquarius.json holds no contract");
writeFileSync(
  new URL("lockfile/diff-aquarius-pending.json", ROOT),
  serializeLockfile({ ...base, contracts: [{ ...only, pending: ["aquarius-timelock"] }] }),
);
console.log("wrote rpc/pending-aquarius.json and lockfile/diff-aquarius-pending.json");
