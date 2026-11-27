import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { StrKey, xdr } from "@stellar/stellar-sdk/base";
import { evaluateLockfile, type ContractResult } from "../src/check.ts";
import { parseLockfile, type ContractEntry } from "../src/lockfile.ts";
import { RpcError, type RawEvent, type RawLedgerEntry, type RawTransaction } from "../src/rpc.ts";
import {
  buildChain,
  cursorLedger,
  EVENTS_PER_PAGE,
  locateUpgrade,
  MAX_AUTH_LISTED,
  MAX_EVENT_PAGES,
  parseUpgradeEvent,
  scanUpgradeEvents,
  type UpgradeEvent,
  type UpgradeLocation,
} from "../src/upgrade.ts";
import { entryFor, externalExecutable, syntheticContractId, syntheticHash, wasmExecutable } from "./support/builders.ts";
import { FakeLedger, eventId } from "./support/fake.ts";
import { failure } from "./support/failure.ts";
import { AQUARIUS_ROUTER, lockfileOf, pin, recordedLedger, ROUTER_HASH, ROUTER_HASH_BEFORE, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";
import { accountEntryOf, buildTx, keypairOf, successOf, upgradeEventOf } from "./support/tx.ts";

const CONTRACT = syntheticContractId("upgraded");
const hashes = (count: number): string[] => Array.from({ length: count }, (_, index) => syntheticHash(`version ${String(index)}`));

/** A drifted wasm contract: pinned at `pinned`, running `live`, with the ledger entries to say so. */
async function drifted(
  pinned: string,
  live: string,
): Promise<{ entry: ContractEntry; result: ContractResult; entries: RawLedgerEntry[] }> {
  const entry = pin(CONTRACT, pinned, { codeLedgerHint: 111, instanceLedgerHint: 222 });
  const entries = [entryFor.instance(CONTRACT, wasmExecutable(live), 300), entryFor.code(live, 290), entryFor.code(pinned, 100)];
  const { results } = await evaluateLockfile(lockfileOf([entry]), new FakeLedger(entries, { latestLedger: 1_000_000 }));
  const result = results[0];
  if (result === undefined) throw new Error("no result");
  expect(result.status).toBe("drift");
  return { entry, result, entries };
}

const found = (location: UpgradeLocation): Extract<UpgradeLocation, { status: "found" }> => {
  if (location.status !== "found") throw new Error(`expected found, got ${location.status}: ${"reason" in location ? location.reason : ""}`);
  return location;
};

describe("real upgrades recorded from mainnet", () => {
  const OLDEST_RETAINED = 65_573_888;
  const lockfileNamed = (name: string): ReturnType<typeof parseLockfile> => parseLockfile(readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8"));

  async function locate(name: string): Promise<{ location: UpgradeLocation; fake: FakeLedger }> {
    const fake = recordedLedger();
    const file = lockfileNamed(name);
    const { results } = await evaluateLockfile(file, fake);
    const result = results[0];
    if (result === undefined) throw new Error("no result");
    return { location: await locateUpgrade(fake, { network: "mainnet", entry: file.contracts[0] as ContractEntry, result }), fake };
  }

  test("the Aquarius router: event, transaction, invoked batcher, source account, signers and thresholds", async () => {
    expect(lockfileNamed("diff-aquarius.json").contracts[0]?.wasmHash).toBe(ROUTER_HASH_BEFORE);
    const { location, fake } = await locate("diff-aquarius.json");
    const result = found(location);
    expect(result.event).toMatchObject({
      ledger: 65_663_788,
      txHash: "0169293062a1177282f3ddd8ea3ad7f8418bb3404b54a5b1bbe870c7ffaef3ae",
      from: { kind: "Wasm", hash: ROUTER_HASH_BEFORE },
      to: { kind: "Wasm", hash: ROUTER_HASH },
    });
    expect(result.pinReached).toBe(true);
    expect(result.skippedIntermediate).toBe(false);
    expect(result.scan.complete).toBe(true);
    expect(result.scan.fromLedger).toBe(OLDEST_RETAINED);
    expect(result.hints).toEqual({ instanceLedgerHint: 65_000_000, codeLedgerHint: 64_577_662 });
    const tx = result.transaction;
    if (tx.status !== "found") throw new Error("transaction expected");
    expect(tx.source).toBe("GAV5FBMKD2ZF4X2MGWDNQYUP7KFL7MRM6HZBY7HKQLB4BRHSCCX5J6VS");
    expect(tx.hostFunction).toEqual({ kind: "invoke-contract", contractId: "CBZX5A64HWVYXGGXSSWGYZZTUYFNGVKLAESK3XOZDJXYKLOY7MTCFAEV", functionName: "batch" });
    expect(tx.hostFunction).not.toMatchObject({ contractId: AQUARIUS_ROUTER });
    expect(tx.auth).toEqual({ total: 1, sourceAccount: 1, addresses: [], addressesOmitted: 0 });
    expect(tx.signatures).toEqual({ count: 2, hints: ["f210afd4", "182c0c13"] });
    expect(tx.feeBump).toBeNull();
    expect(tx.createdAt).toBe("2026-11-25T11:09:58.000Z");
    expect(tx.nesting).toContain("only the event's contract id identifies what changed");
    const authorizers = result.authorizers;
    expect(authorizers?.asOf).toContain("as of the check, not as of the upgrade ledger");
    const [account] = authorizers?.accounts ?? [];
    expect(account).toMatchObject({
      status: "found",
      address: "GAV5FBMKD2ZF4X2MGWDNQYUP7KFL7MRM6HZBY7HKQLB4BRHSCCX5J6VS",
      roles: ["transaction source"],
      thresholds: { master: 1, low: 2, medium: 2, high: 2 },
    });
    expect(account?.status === "found" ? account.signers.map((s) => s.weight) : []).toEqual([1, 1]);
    expect(fake.transactionCalls).toEqual(["0169293062a1177282f3ddd8ea3ad7f8418bb3404b54a5b1bbe870c7ffaef3ae"]);
  });

  test("the Soroswap aggregator: a direct upgrade call from a single key admin", async () => {
    const result = found((await locate("diff-soroswap.json")).location);
    expect(result.event.ledger).toBe(65_628_395);
    expect(result.event.txHash).toBe("a63e8e58a88623b4a22a0a4cab19c1514ebcc0d28702f04e384bc615e634ad33");
    const tx = result.transaction;
    if (tx.status !== "found") throw new Error("transaction expected");
    expect(tx.hostFunction).toEqual({ kind: "invoke-contract", contractId: SOROSWAP_AGGREGATOR, functionName: "upgrade" });
    expect(tx.source).toBe("GAYID3HFPR7XC7CIOYOEVEHZ6A2MDEYIUEA4BAWAB2OBSSYHQHRIPPER");
    expect(tx.signatures).toEqual({ count: 1, hints: ["0781e287"] });
    const [account] = result.authorizers?.accounts ?? [];
    expect(account).toMatchObject({ status: "found", thresholds: { master: 1, low: 0, medium: 0, high: 0 }, signers: [] });
  });
});

describe("the event scan", () => {
  test("starts at the oldest retained ledger, never before it, and ends at the latest", async () => {
    const fake = new FakeLedger([], { latestLedger: 500_000, oldestLedger: 380_000 });
    const { events, scan } = await scanUpgradeEvents(fake, CONTRACT);
    expect(events).toEqual([]);
    expect(fake.eventCalls[0]?.start).toEqual({ startLedger: 380_000 });
    expect(scan).toMatchObject({ fromLedger: 380_000, latestLedger: 500_000, complete: true, pages: 13 });
    expect(fake.healthCalls).toBe(1);
  });

  test("a scan that cannot read the provider throws the typed failure", async () => {
    const failEventsCall = new Map([[2, new RpcError("timeout", "getEvents: no response")]]);
    expect(await failure(scanUpgradeEvents(new FakeLedger([], { latestLedger: 500_000, oldestLedger: 380_000, failEventsCall }), CONTRACT))).toMatchObject({ kind: "timeout" });
    expect(await failure(scanUpgradeEvents(new FakeLedger([], { failHealth: new RpcError("network", "down") }), CONTRACT))).toMatchObject({ kind: "network" });
  });

  test("pages through more events than one call returns, by cursor, without losing or repeating one", async () => {
    const versions = hashes(EVENTS_PER_PAGE * 2 + 50 + 1);
    const raw = versions.slice(1).map((to, index) => upgradeEventOf({ contractId: CONTRACT, ledger: 1_000 + index, from: versions[index] ?? "", to, txHash: syntheticHash(`tx ${String(index)}`) }));
    const fake = new FakeLedger([], { latestLedger: 5_000, oldestLedger: 1, events: raw });
    const { events, scan } = await scanUpgradeEvents(fake, CONTRACT);
    expect(events).toHaveLength(raw.length);
    expect(new Set(events.map((event) => event.id)).size).toBe(raw.length);
    expect(events.map((event) => event.ledger)).toEqual(raw.map((event) => event.ledger));
    expect(fake.eventCalls.some((call) => "cursor" in call.start)).toBe(true);
    expect(scan.complete).toBe(true);
  });

  test("stops at the page cap and says the scan is incomplete", async () => {
    const fake = new FakeLedger([], { latestLedger: 100_000, oldestLedger: 1, scanWindow: 10 });
    const { scan } = await scanUpgradeEvents(fake, CONTRACT);
    expect(scan.pages).toBe(MAX_EVENT_PAGES);
    expect(scan.complete).toBe(false);
    expect(fake.eventCalls).toHaveLength(MAX_EVENT_PAGES);
  });

  test("a provider that answers more events than the limit is malformed", async () => {
    const [a, b] = hashes(2);
    const many: RawEvent[] = Array.from({ length: EVENTS_PER_PAGE + 1 }, (_, i) => upgradeEventOf({ contractId: CONTRACT, ledger: 10 + i, from: a ?? "", to: b ?? "", txHash: syntheticHash("x") }));
    const fake = new FakeLedger([], { latestLedger: 5_000 });
    fake.getEvents = () => Promise.resolve({ events: many, cursor: "0000000000000000001-0000000000", latestLedger: 5_000 });
    expect(await failure(scanUpgradeEvents(fake, CONTRACT))).toMatchObject({ kind: "malformed" });
  });
});

describe("parseUpgradeEvent", () => {
  const [a, b] = hashes(2) as [string, string];
  const good = upgradeEventOf({ contractId: CONTRACT, ledger: 7, from: a, to: b, txHash: syntheticHash("t") });

  test("decodes the recorded shape", () => {
    expect(parseUpgradeEvent(good, CONTRACT)).toMatchObject({ ledger: 7, from: { kind: "Wasm", hash: a }, to: { kind: "Wasm", hash: b }, operationIndex: 0 });
  });

  test("ignores another contract, another type, a bad hash, a wrong topic count and undecodable topics", () => {
    expect(parseUpgradeEvent({ ...good, contractId: syntheticContractId("other") }, CONTRACT)).toBeNull();
    expect(parseUpgradeEvent({ ...good, type: "contract" }, CONTRACT)).toBeNull();
    expect(parseUpgradeEvent({ ...good, txHash: "ABC" }, CONTRACT)).toBeNull();
    expect(parseUpgradeEvent({ ...good, topic: good.topic.slice(0, 2) }, CONTRACT)).toBeNull();
    expect(parseUpgradeEvent({ ...good, topic: ["not xdr", ...good.topic.slice(1)] }, CONTRACT)).toBeNull();
    expect(parseUpgradeEvent({ ...good, topic: [good.topic[1] ?? "", ...good.topic.slice(1)] }, CONTRACT)).toBeNull();
  });

  test("a Wasm form with a short hash is rejected, another executable form is named but has no hash", () => {
    const short = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Wasm"), xdr.ScVal.scvBytes(Buffer.alloc(8))]).toXdr("base64");
    const asset = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("StellarAsset")]).toXdr("base64");
    expect(parseUpgradeEvent({ ...good, topic: [good.topic[0] ?? "", short, good.topic[2] ?? ""] }, CONTRACT)).toBeNull();
    expect(parseUpgradeEvent({ ...good, topic: [good.topic[0] ?? "", asset, good.topic[2] ?? ""] }, CONTRACT)?.from).toEqual({ kind: "StellarAsset", hash: null });
  });

  test("cursorLedger reads the ledger from the high bits and refuses another format", () => {
    expect(cursorLedger(eventId(65_663_788))).toBe(65_663_788);
    expect(() => cursorLedger("abc")).toThrow();
  });
});

describe("buildChain", () => {
  const v = hashes(6);
  const event = (ledger: number, from: string | null, to: string): UpgradeEvent => ({
    id: eventId(ledger),
    ledger,
    closedAt: "t",
    txHash: syntheticHash(`tx${String(ledger)}`),
    operationIndex: 0,
    from: { kind: "Wasm", hash: from },
    to: { kind: "Wasm", hash: to },
  });

  test("one upgrade from the pin is a chain of one that reached the pin", () => {
    const chain = buildChain([event(10, v[0] ?? "", v[1] ?? "")], v[1] ?? "", v[0] ?? "");
    expect(chain?.events.map((e) => e.ledger)).toEqual([10]);
    expect(chain?.pinReached).toBe(true);
  });

  test("A to B to C is reported in ledger order and reaches the pin", () => {
    const events = [event(5, v[3] ?? "", v[0] ?? ""), event(10, v[0] ?? "", v[1] ?? ""), event(20, v[1] ?? "", v[2] ?? "")];
    const chain = buildChain(events, v[2] ?? "", v[0] ?? "");
    expect(chain?.events.map((e) => e.ledger)).toEqual([10, 20]);
    expect(chain?.pinReached).toBe(true);
  });

  test("an event that does not upgrade to the live hash is not matched", () => {
    expect(buildChain([event(10, v[0] ?? "", v[1] ?? "")], v[2] ?? "", v[0] ?? "")).toBeNull();
    expect(buildChain([], v[2] ?? "", v[0] ?? "")).toBeNull();
  });

  test("when the live hash was upgraded to twice, the last upgrade is the one that made it live", () => {
    const events = [event(10, v[0] ?? "", v[1] ?? ""), event(20, v[1] ?? "", v[2] ?? ""), event(30, v[2] ?? "", v[0] ?? ""), event(40, v[0] ?? "", v[1] ?? "")];
    const chain = buildChain(events, v[1] ?? "", v[2] ?? "");
    expect(chain?.events.map((e) => e.ledger)).toEqual([30, 40]);
    expect(chain?.pinReached).toBe(true);
    expect(buildChain(events, v[1] ?? "", v[5] ?? "")?.pinReached).toBe(false);
  });

  test("a chain that never reaches the pin says so, and a pin that is not Wasm cannot be compared", () => {
    const events = [event(10, v[4] ?? "", v[1] ?? ""), event(20, v[1] ?? "", v[2] ?? "")];
    expect(buildChain(events, v[2] ?? "", v[0] ?? "")?.pinReached).toBe(false);
    expect(buildChain(events, v[2] ?? "", null)?.pinReached).toBeNull();
  });

  test("an event with a non-Wasm old side ends the walk instead of guessing", () => {
    const odd: UpgradeEvent = { ...event(10, null, v[1] ?? ""), from: { kind: "StellarAsset", hash: null } };
    const chain = buildChain([odd, event(20, v[1] ?? "", v[2] ?? "")], v[2] ?? "", v[0] ?? "");
    expect(chain?.events.map((e) => e.ledger)).toEqual([10, 20]);
    expect(chain?.pinReached).toBe(false);
  });
});

describe("locateUpgrade", () => {
  const [a, b, c, d] = hashes(4) as [string, string, string, string];
  const source = keypairOf("admin");
  const txB = buildTx({ source, contractId: CONTRACT, functionName: "upgrade" });
  const txC = buildTx({ source, contractId: CONTRACT, functionName: "upgrade_again", signatures: 2 });

  function fakeFor(entries: readonly RawLedgerEntry[], events: readonly RawEvent[], txs: readonly [string, RawTransaction][] = [], extra = {}): FakeLedger {
    return new FakeLedger(entries, { latestLedger: 1_000_000, oldestLedger: 900_000, events, transactions: new Map(txs), ...extra });
  }

  test("a chain A to B to C: both upgrades in order, the pin marked as having skipped one, only the last transaction read", async () => {
    const { entry, result, entries } = await drifted(a, c);
    const events = [
      upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: txB.hash }),
      upgradeEventOf({ contractId: CONTRACT, ledger: 960_000, from: b, to: c, txHash: txC.hash }),
    ];
    const fake = fakeFor([...entries, accountEntryOf(source, [1, 0, 0, 0], [], 5)], events, [[txB.hash, successOf(txB, 950_000)], [txC.hash, successOf(txC, 960_000)]]);
    const location = found(await locateUpgrade(fake, { network: "mainnet", entry, result }));
    expect(location.chain.map((e) => e.ledger)).toEqual([950_000, 960_000]);
    expect(location.event.txHash).toBe(txC.hash);
    expect(location.skippedIntermediate).toBe(true);
    expect(location.pinReached).toBe(true);
    expect(fake.transactionCalls).toEqual([txC.hash]);
    expect(location.transaction).toMatchObject({ status: "found", signatures: { count: 2 } });
  });

  test("no event in the window: unavailable, with the reason and the pin's ledger hints, and no transaction is guessed", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const fake = fakeFor(entries, []);
    const location = await locateUpgrade(fake, { network: "mainnet", entry, result });
    expect(location).toMatchObject({ status: "unavailable", hints: { instanceLedgerHint: 222, codeLedgerHint: 111 } });
    expect(location.status === "unavailable" ? location.reason : "").toContain("no upgrade event");
    expect(location.status === "unavailable" ? location.reason : "").toContain("retains about 7 days");
    expect(fake.transactionCalls).toEqual([]);
  });

  test("an event whose new hash is not the live hash is not matched", async () => {
    const { entry, result, entries } = await drifted(a, c);
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: txB.hash })];
    const fake = fakeFor(entries, events, [[txB.hash, successOf(txB, 950_000)]]);
    const location = await locateUpgrade(fake, { network: "mainnet", entry, result });
    expect(location.status).toBe("unavailable");
    expect(location.status === "unavailable" ? location.reason : "").toContain("none to the live code");
    expect(fake.transactionCalls).toEqual([]);
  });

  test("an event that upgrades to the live hash but from another code than the pin is found, with the pin not reached", async () => {
    const { entry, result, entries } = await drifted(a, c);
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: d, to: c, txHash: txC.hash })];
    const fake = fakeFor(entries, events, [[txC.hash, successOf(txC, 950_000)]]);
    const location = found(await locateUpgrade(fake, { network: "mainnet", entry, result }));
    expect(location.pinReached).toBe(false);
    expect(location.skippedIntermediate).toBe(false);
  });

  test("a scan stopped by the page cap with no match is unavailable and says so", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const fake = fakeFor(entries, [], [], { latestLedger: 1_000_000, oldestLedger: 1, scanWindow: 100 });
    const location = await locateUpgrade(fake, { network: "mainnet", entry, result });
    expect(location.status).toBe("unavailable");
    expect(location.status === "unavailable" ? location.reason : "").toContain(`page cap (${String(MAX_EVENT_PAGES)} pages)`);
    expect(location.status === "unavailable" ? location.scan?.complete : true).toBe(false);
  });

  test("a match inside a scan stopped by the page cap is reported with an incomplete scan", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 120, from: a, to: b, txHash: txB.hash })];
    const fake = fakeFor([...entries, accountEntryOf(source, [1, 0, 0, 0], [], 5)], events, [[txB.hash, successOf(txB, 120)]], { latestLedger: 1_000_000, oldestLedger: 1, scanWindow: 100 });
    const location = found(await locateUpgrade(fake, { network: "mainnet", entry, result }));
    expect(location.scan.complete).toBe(false);
  });

  test("a repointed external tag has no event: reported as such, with the owner entry's ledger, and nothing is scanned", async () => {
    const owner = syntheticContractId("tag owner");
    const consumer = syntheticContractId("tag consumer");
    const entry = pin(consumer, a, {
      reach: { kind: "external", owner, tag: "stable", ownerEntry: { hash: a, lastModifiedLedger: 400 } },
      codeLedgerHint: 111,
      instanceLedgerHint: 222,
    });
    const entries = [entryFor.instance(consumer, externalExecutable(owner, "stable"), 150), entryFor.tag(owner, "stable", b, 777), entryFor.code(b, 700), entryFor.code(a, 100)];
    const { results } = await evaluateLockfile(lockfileOf([entry]), new FakeLedger(entries, { latestLedger: 1_000_000 }));
    const result = results[0] as ContractResult;
    expect(result.changes.map((change) => change.field)).toEqual(["wasmHash"]);
    const fake = fakeFor(entries, []);
    const location = await locateUpgrade(fake, { network: "mainnet", entry, result });
    expect(location).toEqual({
      status: "no-event",
      reason: "no upgrade event exists for this kind of change: the owner's tag entry was repointed, which emits no event on the referencing contract",
      hints: { instanceLedgerHint: 222, codeLedgerHint: 111 },
      ownerEntryLedger: 777,
    });
    expect(fake.eventCalls).toEqual([]);
    expect(fake.healthCalls).toBe(0);
  });

  test("an instance that switched to an external reference is unavailable, not matched by guesswork", async () => {
    const owner = syntheticContractId("tag owner");
    const entry = pin(CONTRACT, a);
    const entries = [entryFor.instance(CONTRACT, externalExecutable(owner, "stable"), 150), entryFor.tag(owner, "stable", b, 777), entryFor.code(b, 700), entryFor.code(a, 100)];
    const { results } = await evaluateLockfile(lockfileOf([entry]), new FakeLedger(entries, { latestLedger: 1_000_000 }));
    const fake = fakeFor(entries, []);
    const location = await locateUpgrade(fake, { network: "mainnet", entry, result: results[0] as ContractResult });
    expect(location.status).toBe("unavailable");
    expect(fake.eventCalls).toEqual([]);
  });

  test("a contract address and other accounts among the authorization entries", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const other = keypairOf("co-signer");
    const missing = keypairOf("missing account");
    const helper = syntheticContractId("auth contract");
    const tx = buildTx({
      source,
      contractId: CONTRACT,
      functionName: "upgrade",
      auth: [{ kind: "source" }, { kind: "address", address: helper }, { kind: "address", address: other.publicKey() }, { kind: "address", address: other.publicKey() }, { kind: "address", address: missing.publicKey() }],
    });
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: tx.hash })];
    const pool = [...entries, accountEntryOf(source, [1, 1, 1, 1], [], 5), accountEntryOf(other, [0, 1, 2, 3], [{ key: keypairOf("signer"), weight: 4 }], 6)];
    const location = found(await locateUpgrade(fakeFor(pool, events, [[tx.hash, successOf(tx, 950_000)]]), { network: "mainnet", entry, result }));
    const info = location.transaction;
    if (info.status !== "found") throw new Error("transaction expected");
    expect(info.auth.total).toBe(5);
    expect(info.auth.sourceAccount).toBe(1);
    expect(info.auth.addresses).toEqual([
      { address: helper, kind: "contract", entries: 1 },
      { address: other.publicKey(), kind: "account", entries: 2 },
      { address: missing.publicKey(), kind: "account", entries: 1 },
    ]);
    expect(location.authorizers?.contracts).toEqual([helper]);
    const byAddress = new Map(location.authorizers?.accounts.map((account) => [account.address, account]));
    expect(byAddress.get(source.publicKey())).toMatchObject({ status: "found", roles: ["transaction source"] });
    expect(byAddress.get(other.publicKey())).toMatchObject({ status: "found", roles: ["authorization entry"], thresholds: { master: 0, low: 1, medium: 2, high: 3 }, signers: [{ weight: 4 }] });
    expect(byAddress.get(missing.publicKey())).toMatchObject({ status: "absent" });
  });

  test("a transaction the provider no longer holds leaves the event found and the transaction unavailable", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: txB.hash })];
    const location = found(await locateUpgrade(fakeFor(entries, events), { network: "mainnet", entry, result }));
    expect(location.transaction).toEqual({ status: "unavailable", reason: "the provider no longer holds this transaction" });
    expect(location.authorizers).toBeNull();
  });

  test("an answer for another transaction, another ledger or another network is never reported", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: txB.hash })];
    const reason = async (answer: RawTransaction, network: "mainnet" | "testnet" = "mainnet"): Promise<string> => {
      const location = found(await locateUpgrade(fakeFor(entries, events, [[txB.hash, answer]]), { network, entry, result }));
      return location.transaction.status === "unavailable" ? location.transaction.reason : "reported";
    };
    expect(await reason({ ...successOf(txB, 950_000), txHash: txC.hash })).toContain("another transaction hash");
    expect(await reason(successOf(txB, 950_001))).toContain("another ledger");
    expect(await reason({ ...successOf(txB, 950_000), envelopeXdr: txC.envelopeXdr })).toContain("does not hash");
    expect(await reason(successOf(txB, 950_000), "testnet")).toContain("does not hash");
    expect(await reason({ status: "FAILED" })).toContain("FAILED");
    expect(await reason({ status: "SUCCESS", txHash: txB.hash, ledger: 950_000 })).toContain("no envelope");
    expect(await reason({ ...successOf(txB, 950_000), envelopeXdr: "AAAA" })).toContain("cannot be decoded");
  });

  test("a provider failure while reading the transaction or the accounts propagates, so the contract is incomplete", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: txB.hash })];
    const txs: [string, RawTransaction][] = [[txB.hash, successOf(txB, 950_000)]];
    const limited = fakeFor(entries, events, txs, { failTransaction: new RpcError("rate-limited", "429") });
    expect(await failure(locateUpgrade(limited, { network: "mainnet", entry, result }))).toMatchObject({ kind: "rate-limited" });
    const failing = fakeFor(entries, events, txs, { failEntriesCall: new Map([[0, new RpcError("server-error", "500")]]) });
    expect(await failure(locateUpgrade(failing, { network: "mainnet", entry, result }))).toMatchObject({ kind: "server-error" });
  });
});

describe("hostile input stays linear", () => {
  const [a, b] = hashes(2) as [string, string];
  const within = async (work: () => Promise<unknown>, ms = 2_000): Promise<void> => {
    const start = performance.now();
    await work();
    expect(performance.now() - start).toBeLessThan(ms);
  };

  test("the largest scan the cap accepts: every page full of events, one long chain of upgrades", async () => {
    const total = MAX_EVENT_PAGES * EVENTS_PER_PAGE;
    const versions = hashes(total + 1);
    const raw = Array.from({ length: total }, (_, index) =>
      upgradeEventOf({ contractId: CONTRACT, ledger: 10 + index, from: versions[index] ?? "", to: versions[index + 1] ?? "", txHash: syntheticHash(`tx${String(index)}`) }),
    );
    const entry = pin(CONTRACT, versions[0] ?? "");
    const live = versions[total] ?? "";
    const entries = [entryFor.instance(CONTRACT, wasmExecutable(live), 300), entryFor.code(live, 290), entryFor.code(versions[0] ?? "", 100)];
    const { results } = await evaluateLockfile(lockfileOf([entry]), new FakeLedger(entries, { latestLedger: total + 100 }));
    const fake = new FakeLedger(entries, { latestLedger: total + 100, oldestLedger: 1, scanWindow: 1_000_000, events: raw });
    let location: UpgradeLocation | undefined;
    await within(async () => {
      location = await locateUpgrade(fake, { network: "mainnet", entry, result: results[0] as ContractResult });
    });
    // Every page was full, so the scan used the whole cap; the chain still leads through all of them.
    expect(fake.eventCalls).toHaveLength(MAX_EVENT_PAGES);
    expect(location).toMatchObject({ status: "found", pinReached: true, skippedIntermediate: true, scan: { complete: false } });
    expect(location?.status === "found" ? location.chain.length : 0).toBe(total);
  });

  test("a chain of ten thousand upgrades is walked once", () => {
    const versions = hashes(10_001);
    const events: UpgradeEvent[] = Array.from({ length: 10_000 }, (_, index) => ({
      id: eventId(10 + index),
      ledger: 10 + index,
      closedAt: "t",
      txHash: syntheticHash("t"),
      operationIndex: 0,
      from: { kind: "Wasm", hash: versions[index] ?? "" },
      to: { kind: "Wasm", hash: versions[index + 1] ?? "" },
    }));
    const start = performance.now();
    const chain = buildChain(events, versions[10_000] ?? "", versions[0] ?? "");
    expect(performance.now() - start).toBeLessThan(500);
    expect(chain?.events).toHaveLength(10_000);
    expect(chain?.pinReached).toBe(true);
    expect(chain?.events[0]?.ledger).toBe(10);
  });

  test("thousands of authorization entries, each with its own account, decode in a bounded, fast way", async () => {
    const { entry, result, entries } = await drifted(a, b);
    const source = keypairOf("big admin");
    const addresses = Array.from({ length: 3_000 }, (_, index) => StrKey.encodeEd25519PublicKey(createHash("sha256").update(`auth ${String(index)}`).digest()));
    const tx = buildTx({ source, contractId: CONTRACT, functionName: "upgrade", auth: addresses.map((address) => ({ kind: "address" as const, address })) });
    // The ledger's own schema caps an account at 20 signers; give the first accounts that many.
    const signers = Array.from({ length: 20 }, (_, index) => ({ key: keypairOf(`s${String(index)}`), weight: 1 }));
    const authorizing = addresses.slice(0, MAX_AUTH_LISTED + 50).map((address) => accountEntryOf(address, [1, 1, 1, 1], signers, 5));
    const events = [upgradeEventOf({ contractId: CONTRACT, ledger: 950_000, from: a, to: b, txHash: tx.hash })];
    const fake = new FakeLedger([...entries, ...authorizing, accountEntryOf(source, [1, 1, 1, 1], signers, 5)], {
      latestLedger: 1_000_000,
      oldestLedger: 900_000,
      events,
      transactions: new Map([[tx.hash, successOf(tx, 950_000)]]),
    });
    const callsBefore = fake.calls.length;
    let location: UpgradeLocation | undefined;
    await within(async () => {
      location = await locateUpgrade(fake, { network: "mainnet", entry, result });
    }, 4_000);
    const result2 = found(location as UpgradeLocation);
    const info = result2.transaction;
    if (info.status !== "found") throw new Error("transaction expected");
    expect(info.auth.total).toBe(3_000);
    expect(info.auth.addresses).toHaveLength(MAX_AUTH_LISTED);
    expect(info.auth.addressesOmitted).toBe(3_000 - MAX_AUTH_LISTED);
    // The accounts read are bounded by the listed addresses plus the source, in one call.
    expect(fake.calls.length - callsBefore).toBe(1);
    const sourceState = result2.authorizers?.accounts.find((account) => account.address === source.publicKey());
    expect(sourceState?.status === "found" ? sourceState.signers.length : 0).toBe(20);
    expect(result2.authorizers?.addressesNotRead).toBe(3_000 - MAX_AUTH_LISTED);
    expect(result2.authorizers?.accounts).toHaveLength(1 + MAX_AUTH_LISTED);
  });

  test("an event page that is all noise is counted and ignored", async () => {
    const noise: RawEvent[] = Array.from({ length: EVENTS_PER_PAGE }, (_, index) => ({ ...upgradeEventOf({ contractId: CONTRACT, ledger: 10 + index, from: a, to: b, txHash: syntheticHash("n") }), topic: ["garbage"] }));
    const fake = new FakeLedger([], { latestLedger: 5_000, oldestLedger: 1, events: noise });
    const { events, scan } = await scanUpgradeEvents(fake, CONTRACT);
    expect(events).toEqual([]);
    expect(scan.ignored).toBe(EVENTS_PER_PAGE);
  });
});
