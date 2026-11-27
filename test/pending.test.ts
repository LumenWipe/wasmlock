import { setSystemTime, afterEach, describe, expect, test } from "bun:test";
import { Address, xdr } from "@stellar/stellar-sdk/base";
import { checkLockfile, formatDuration, formatReport, type CheckReport, type ContractResult } from "../src/check.ts";
import { ConfigError } from "../src/config.ts";
import { RpcError } from "../src/rpc.ts";
import { parseRules, type Rule } from "../src/rules.ts";
import { entryFor, hashVal, stored, syntheticContractId, syntheticHash, u64Val, variantKey, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { failure } from "./support/failure.ts";
import {
  AQUARIUS_ROUTER,
  entriesOf,
  lockfileOf,
  pendingLedger,
  pin,
  PENDING_CLOSE_TIME,
  ROUTER_DEADLINE,
  ROUTER_HASH,
  ROUTER_HASH_BEFORE,
} from "./support/fixtures.ts";

const TIMELOCK = ["aquarius-timelock"];
const LEDGER = 65_694_716;

function only(report: CheckReport): ContractResult {
  const [first] = report.contracts;
  if (report.contracts.length !== 1 || first === undefined) throw new Error("expected one contract");
  return first;
}

afterEach(() => {
  setSystemTime();
});

describe("idle: the real instance of the Aquarius router (recorded)", () => {
  test("FutureWASM is the live hash and UpgradeDeadline is 0: clean, with no note about keys", async () => {
    const ledger = new FakeLedger(entriesOf("mainnet.json"), { latestLedger: LEDGER, closeTime: 1_795_759_652 });
    const report = await checkLockfile(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH, { pending: TIMELOCK })]), ledger);
    const result = only(report);
    expect(result.status).toBe("clean");
    expect(report.exitCode).toBe(0);
    expect(result.reasons).toEqual([]);
    expect(result.pending?.notes).toEqual([]);
    expect(result.pending?.statement).toBeUndefined();
    expect(result.pending?.rules).toEqual([
      {
        rule: "aquarius-timelock",
        state: "idle",
        reason: null,
        candidateHash: null,
        deadline: null,
        secondsLeft: null,
        canBeAppliedNow: null,
        values: { UpgradeDeadline: "0", FutureWASM: ROUTER_HASH },
      },
    ]);
    // The instance keys cost no call: one read for the instance and the code, one latest ledger for the close time.
    expect(ledger.calls).toHaveLength(1);
    expect(ledger.requests).toEqual(["getNetwork", "getLatestLedger", "getLedgerEntries"]);
  });

  test("a contract without pending rules is unchanged: no pending field, no latest ledger call", async () => {
    const ledger = new FakeLedger(entriesOf("mainnet.json"), { latestLedger: LEDGER });
    const report = await checkLockfile(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH)]), ledger);
    expect(only(report)).not.toHaveProperty("pending");
    expect(ledger.requests).toEqual(["getNetwork", "getLedgerEntries"]);
  });
});

describe("pending: the reconstructed instance of the Aquarius router after commit_upgrade", () => {
  const lockfile = lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH_BEFORE, { pending: TIMELOCK })]);

  test("exit 2, the candidate, the deadline and the time left against the fixture's ledger close time", async () => {
    const ledger = pendingLedger();
    const report = await checkLockfile(lockfile, ledger);
    const result = only(report);
    expect(result.status).toBe("pending");
    expect(report.exitCode).toBe(2);
    expect(report.summary).toEqual({ total: 1, clean: 0, drift: 0, pending: 1, incomplete: 0 });
    expect(result.live?.wasmHash).toBe(ROUTER_HASH_BEFORE);
    expect(result.changes).toEqual([]);
    expect(result.pending?.ledgerCloseTime).toBe(PENDING_CLOSE_TIME);
    expect(result.pending?.rules).toEqual([
      {
        rule: "aquarius-timelock",
        state: "pending",
        reason: null,
        candidateHash: ROUTER_HASH,
        deadline: ROUTER_DEADLINE,
        secondsLeft: ROUTER_DEADLINE - PENDING_CLOSE_TIME,
        canBeAppliedNow: false,
        values: { UpgradeDeadline: String(ROUTER_DEADLINE), FutureWASM: ROUTER_HASH },
      },
    ]);
    expect(ledger.calls).toHaveLength(1);
  });

  test("the deadline is compared with the ledger close time: before, at and after it", async () => {
    const at = async (closeTime: number): Promise<ReturnType<typeof only>> => only(await checkLockfile(lockfile, pendingLedger({ closeTime })));
    const before = (await at(ROUTER_DEADLINE - 1)).pending?.rules[0];
    expect([before?.secondsLeft, before?.canBeAppliedNow]).toEqual([1, false]);
    const exact = (await at(ROUTER_DEADLINE)).pending?.rules[0];
    expect([exact?.secondsLeft, exact?.canBeAppliedNow]).toEqual([0, true]);
    const after = (await at(ROUTER_DEADLINE + 3_600)).pending?.rules[0];
    expect([after?.secondsLeft, after?.canBeAppliedNow]).toEqual([-3_600, true]);
    expect((await at(ROUTER_DEADLINE + 3_600)).status).toBe("pending");
  });

  test("the machine clock is never read: a clock far in the future changes nothing", async () => {
    setSystemTime(new Date("2100-01-01T00:00:00Z"));
    const rule = only(await checkLockfile(lockfile, pendingLedger())).pending?.rules[0];
    expect(rule?.canBeAppliedNow).toBe(false);
    expect(rule?.secondsLeft).toBe(ROUTER_DEADLINE - PENDING_CLOSE_TIME);
  });

  test("a provider that reports no close time still reports pending, with the time unknown and a note", async () => {
    const withoutClose = pendingLedger();
    const bare = new FakeLedger([...withoutClose.pool.values()], { latestLedger: 65_560_340 });
    const result = only(await checkLockfile(lockfile, bare));
    expect(result.status).toBe("pending");
    const rule = result.pending?.rules[0];
    expect([rule?.deadline, rule?.secondsLeft, rule?.canBeAppliedNow]).toEqual([ROUTER_DEADLINE, null, null]);
    expect(result.pending?.ledgerCloseTime).toBeNull();
    expect(result.pending?.notes.join(" ")).toContain("did not report the close time");
  });

  test("a latest ledger call that fails does not hide the pending state", async () => {
    const result = only(await checkLockfile(lockfile, pendingLedger({ failLatestLedger: new RpcError("timeout", "getLatestLedger: no response") })));
    expect(result.status).toBe("pending");
    expect(result.pending?.rules[0]?.secondsLeft).toBeNull();
    expect(result.pending?.notes.join(" ")).toContain("could not be read (timeout)");
  });

  test("the report says it is a signal, not a guarantee, in the result and in the text", async () => {
    const report = await checkLockfile(lockfile, pendingLedger());
    expect(only(report).pending?.statement).toContain("signal, not a guarantee");
    expect(only(report).pending?.statement).toContain("emergency path");
    expect(only(report).pending?.statement).toContain("no notice at all");
    const text = formatReport(report);
    expect(text).toContain("pending  CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK");
    expect(text).toContain("rule aquarius-timelock: an upgrade is waiting to be applied");
    expect(text).toContain(`candidate code hash ${ROUTER_HASH}`);
    expect(text).toContain(`deadline ${String(ROUTER_DEADLINE)} (2026-11-22T11:28:23Z), 2 days 23 hours left (latest ledger closed 2026-11-19T11:29:03Z)`);
    expect(text).toContain("This is a signal, not a guarantee.");
    expect(text).toContain("1 pending (ledger 65560340)");
  });

  test("after the deadline the text says it can be applied now", async () => {
    const text = formatReport(await checkLockfile(lockfile, pendingLedger({ closeTime: ROUTER_DEADLINE + 7_200 })));
    expect(text).toContain("passed 2 hours ago: it can be applied now");
  });

  test("--json carries the whole shape", async () => {
    const report = JSON.parse(JSON.stringify(await checkLockfile(lockfile, pendingLedger()))) as Record<string, unknown>;
    expect(report).toMatchObject({
      version: 1,
      exitCode: 2,
      contracts: [
        {
          status: "pending",
          pending: {
            ledgerCloseTime: PENDING_CLOSE_TIME,
            rules: [{ rule: "aquarius-timelock", candidateHash: ROUTER_HASH, deadline: ROUTER_DEADLINE, secondsLeft: 259_200 - 40, canBeAppliedNow: false }],
          },
        },
      ],
    });
  });
});

describe("what makes a rule fire", () => {
  const id = syntheticContractId("rules");
  const live = syntheticHash("live");
  const next = syntheticHash("next");
  const ledgerOf = (storage: xdr.ScMapEntry[] | null, options: ConstructorParameters<typeof FakeLedger>[1] = { closeTime: 1_000_000 }): FakeLedger =>
    new FakeLedger([entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, storage), entryFor.code(live)], options);
  const check = async (storage: xdr.ScMapEntry[] | null, rules: readonly Rule[] = [], names: string[] = TIMELOCK, pinned = live): Promise<CheckReport> =>
    checkLockfile(lockfileOf([pin(id, pinned, { pending: names })]), ledgerOf(storage), rules);
  const deadline = (value: bigint): xdr.ScMapEntry => stored(variantKey("UpgradeDeadline"), u64Val(value));
  const future = (hash: string): xdr.ScMapEntry => stored(variantKey("FutureWASM"), hashVal(hash));

  test("a nonzero deadline and a candidate that differs from the live hash fire", async () => {
    const result = only(await check([future(next), deadline(1_000_500n)]));
    expect(result.status).toBe("pending");
    expect(result.pending?.rules[0]).toMatchObject({ candidateHash: next, deadline: 1_000_500, secondsLeft: 500, canBeAppliedNow: false });
  });

  test("a deadline of zero does not fire, whatever the candidate is", async () => {
    const result = only(await check([future(next), deadline(0n)]));
    expect(result.status).toBe("clean");
    expect(result.pending?.rules[0]?.state).toBe("idle");
  });

  test("a candidate equal to the live hash does not fire, and says why", async () => {
    const result = only(await check([future(live), deadline(1_000_500n)]));
    expect(result.status).toBe("clean");
    expect(result.pending?.rules[0]).toMatchObject({ state: "idle", candidateHash: live });
    expect(result.pending?.notes.join(" ")).toContain("candidate equals the live code hash");
  });

  test("keys that are all absent stay clean and carry a note", async () => {
    for (const storage of [null, [stored(variantKey("Other"), xdr.ScVal.scvU32(1))]]) {
      const result = only(await check(storage));
      expect(result.status).toBe("clean");
      expect(result.pending?.rules[0]?.state).toBe("absent");
      expect(result.pending?.notes[0]).toContain('rule "aquarius-timelock": none of its keys (UpgradeDeadline, FutureWASM) is in the instance storage');
    }
  });

  test("a key that is present with the wrong type is incomplete, never clean", async () => {
    const wrongDeadline = only(await check([future(next), stored(variantKey("UpgradeDeadline"), xdr.ScVal.scvBool(true))]));
    expect(wrongDeadline.status).toBe("incomplete");
    expect(wrongDeadline.reasons.join(" ")).toContain('"UpgradeDeadline" holds a value that cannot be read: expected u64, found bool');
    const shortHash = only(await check([stored(variantKey("FutureWASM"), xdr.ScVal.scvBytes(Buffer.alloc(20))), deadline(0n)]));
    expect(shortHash.status).toBe("incomplete");
    expect(shortHash.reasons.join(" ")).toContain("expected a 32-byte hash, found 20 bytes");
    const wrongHash = only(await check([stored(variantKey("FutureWASM"), xdr.ScVal.scvU32(5)), deadline(0n)]));
    expect(wrongHash.status).toBe("incomplete");
    expect((await check([stored(variantKey("FutureWASM"), xdr.ScVal.scvU32(5))])).exitCode).toBe(3);
  });

  test("a firing rule whose candidate key is absent is incomplete", async () => {
    const result = only(await check([deadline(1_000_500n)]));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join(" ")).toContain('its candidate key "FutureWASM" is not in the instance storage');
  });

  test("a key that appears twice cannot be answered", async () => {
    const result = only(await check([future(next), deadline(5n), deadline(6n)]));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join(" ")).toContain("appears more than once");
  });

  test("a deadline that is not a plausible unix time is incomplete", async () => {
    const result = only(await check([future(next), deadline(2n ** 64n - 1n)]));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join(" ")).toContain("not a plausible unix time");
  });

  test("a different key is not a match: a bare Symbol or another Vec named like it", async () => {
    const lookalikes = [
      stored(xdr.ScVal.scvSymbol("UpgradeDeadline"), u64Val(5n)),
      stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("UpgradeDeadline"), xdr.ScVal.scvU32(1)]), u64Val(5n)),
      stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("upgradedeadline")]), u64Val(5n)),
      stored(xdr.ScVal.scvVec([xdr.ScVal.scvString("UpgradeDeadline")]), u64Val(5n)),
      stored(xdr.ScVal.scvVec([]), u64Val(5n)),
    ];
    const result = only(await check([future(next), ...lookalikes]));
    expect(result.status).toBe("clean");
    expect(result.pending?.rules[0]?.state).toBe("idle");
    expect(result.pending?.rules[0]?.values).toEqual({ FutureWASM: next });
  });

  test("drift wins over pending", async () => {
    const report = await check([future(next), deadline(1_000_500n)], [], TIMELOCK, syntheticHash("older pin"));
    const result = only(report);
    expect(result.status).toBe("drift");
    expect(report.exitCode).toBe(1);
    expect(result.pending?.rules[0]?.state).toBe("pending");
  });

  test("pending plus incomplete elsewhere: exit 2; plus drift elsewhere: exit 1", async () => {
    const pendingId = syntheticContractId("pending one");
    const goneId = syntheticContractId("gone");
    const driftId = syntheticContractId("drifted");
    const entries = [
      entryFor.instance(pendingId, wasmExecutable(live), 100, 5_000_000, [future(next), deadline(1_000_500n)]),
      entryFor.instance(driftId, wasmExecutable(live)),
      entryFor.code(live),
    ];
    const run = (ids: string[]): Promise<CheckReport> =>
      checkLockfile(
        lockfileOf(ids.map((one) => pin(one, one === driftId ? syntheticHash("old") : live, one === pendingId ? { pending: TIMELOCK } : {}))),
        new FakeLedger(entries, { closeTime: 1_000_000 }),
      );
    const withIncomplete = await run([pendingId, goneId]);
    expect(withIncomplete.contracts.map((c) => c.status).sort()).toEqual(["incomplete", "pending"]);
    expect(withIncomplete.exitCode).toBe(2);
    const withDrift = await run([pendingId, driftId]);
    expect(withDrift.exitCode).toBe(1);
    const text = formatReport(withDrift);
    expect(text.indexOf("drift  ")).toBeLessThan(text.indexOf("pending  "));
  });

  test("a contract that is incomplete for another reason stays incomplete although a rule fired", async () => {
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, [future(next), deadline(1_000_500n)])], { closeTime: 1_000_000 });
    const result = only(await checkLockfile(lockfileOf([pin(id, live, { pending: TIMELOCK })]), ledger));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join(" ")).toContain("the code entry does not exist");
    expect(result.pending?.rules[0]?.state).toBe("pending");
  });

  test("an unknown rule name is a usage error before any request", async () => {
    const ledger = ledgerOf(null);
    const error = await failure(checkLockfile(lockfileOf([pin(id, live, { pending: ["no-such-rule"] })]), ledger));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain('"no-such-rule"');
    expect(ledger.requests).toEqual([]);
  });
});

describe("user rules and the key language", () => {
  const id = syntheticContractId("language");
  const live = syntheticHash("live language");
  const next = syntheticHash("next language");
  const holder = new Address(syntheticContractId("holder"));
  const rules = parseRules(
    JSON.stringify({
      version: 1,
      rules: [
        {
          name: "queued-upgrade",
          description: "SYNTHETIC: a bare Symbol key and a Vec key, not a real protocol",
          keys: [
            { name: "Queued", key: { symbol: "queued_at" }, type: "u64" },
            { name: "Target", key: { vec: ["Target", { u32: 2 }, { bool: true }] }, type: "hash" },
            { name: "Owner", key: { vec: ["Owner", { address: holder.toString() }] }, type: "address" },
            { name: "Note", key: "Note", type: "string" },
            { name: "Tag", key: "Tag", type: "symbol" },
            { name: "Big", key: "Big", type: "i128" },
            { name: "Huge", key: "Huge", type: "u128" },
            { name: "Count", key: "Count", type: "u32" },
          ],
          candidate: "Target",
          deadline: "Queued",
          fires: { key: "Queued", when: "present" },
        },
      ],
    }),
  );
  const storage = (): xdr.ScMapEntry[] => [
    stored(xdr.ScVal.scvSymbol("queued_at"), u64Val(900n)),
    stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Target"), xdr.ScVal.scvU32(2), xdr.ScVal.scvBool(true)]), hashVal(next)),
    stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Owner"), xdr.ScVal.scvAddress(holder.toScAddress())]), xdr.ScVal.scvAddress(holder.toScAddress())),
    stored(variantKey("Note"), xdr.ScVal.scvString("hello")),
    stored(variantKey("Tag"), xdr.ScVal.scvSymbol("sym")),
    stored(variantKey("Big"), xdr.ScVal.scvI128(new xdr.Int128Parts({ hi: -1n, lo: 18_446_744_073_709_551_615n - 41n }))),
    stored(variantKey("Huge"), xdr.ScVal.scvU128(new xdr.Uint128Parts({ hi: 1n, lo: 2n }))),
    stored(variantKey("Count"), xdr.ScVal.scvU32(7)),
  ];
  const run = (entries: xdr.ScMapEntry[], closeTime = 1_000): Promise<CheckReport> =>
    checkLockfile(
      lockfileOf([pin(id, live, { pending: ["queued-upgrade"] })]),
      new FakeLedger([entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, entries), entryFor.code(live)], { closeTime }),
      rules,
    );

  test("a bare Symbol key and a Vec key are found, and every value type is decoded", async () => {
    const result = only(await run(storage()));
    expect(result.status).toBe("pending");
    const outcome = result.pending?.rules[0];
    expect(outcome).toMatchObject({ candidateHash: next, deadline: 900, secondsLeft: -100, canBeAppliedNow: true });
    expect(outcome?.values).toEqual({
      Queued: "900",
      Target: next,
      Owner: holder.toString(),
      Note: "hello",
      Tag: "sym",
      Big: "-42",
      Huge: "18446744073709551618",
      Count: "7",
    });
  });

  test("a Vec key with other parts, or the key as a variant, is not the key", async () => {
    const entries = [
      stored(variantKey("queued_at"), u64Val(900n)),
      stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Target"), xdr.ScVal.scvU32(3), xdr.ScVal.scvBool(true)]), hashVal(next)),
      stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Target"), xdr.ScVal.scvU32(2), xdr.ScVal.scvBool(false)]), hashVal(next)),
    ];
    const result = only(await run(entries));
    expect(result.status).toBe("clean");
    expect(result.pending?.rules[0]?.state).toBe("absent");
  });

  test("a string with a control character or a value of the wrong kind is incomplete", async () => {
    const wrong = [...storage().slice(0, 3), stored(variantKey("Note"), xdr.ScVal.scvString("a\u0007b"))];
    expect(only(await run(wrong)).reasons.join(" ")).toContain("holds a control character");
    const symbolAsString = [...storage().slice(0, 3), stored(variantKey("Note"), xdr.ScVal.scvSymbol("x"))];
    expect(only(await run(symbolAsString)).reasons.join(" ")).toContain("expected string, found symbol");
  });

  test("a rule named in the lockfile but missing from the user rules is a usage error", async () => {
    expect(await failure(checkLockfile(lockfileOf([pin(id, live, { pending: ["queued-upgrade"] })]), new FakeLedger([]), []))).toBeInstanceOf(ConfigError);
  });
});

describe("hostile instance storage", () => {
  const id = syntheticContractId("hostile");
  const live = syntheticHash("live hostile");
  const next = syntheticHash("next hostile");

  test("5,000 entries and a rule with the maximum keys finish in well under a second", async () => {
    const keys = Array.from({ length: 8 }, (_, i) => ({ name: `K${String(i)}`, key: i === 0 ? "UpgradeDeadline" : { vec: ["Wide", { u32: i }, "a", "b", "c", "d", "e"] }, type: i === 0 ? "u64" : "u32" }));
    const rules = parseRules(JSON.stringify({ version: 1, rules: [{ name: "wide", keys, fires: { key: "K0", when: "nonzero" } }] }));
    const storage: xdr.ScMapEntry[] = [];
    for (let i = 0; i < 5_000; i++) {
      storage.push(stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Wide"), xdr.ScVal.scvU32(i), xdr.ScVal.scvSymbol("a"), xdr.ScVal.scvSymbol("b"), xdr.ScVal.scvSymbol("c"), xdr.ScVal.scvSymbol("d"), xdr.ScVal.scvSymbol("e")]), xdr.ScVal.scvU32(i)));
    }
    storage.push(stored(variantKey("UpgradeDeadline"), u64Val(10n)));
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, storage), entryFor.code(live)], { closeTime: 5 });
    const started = performance.now();
    const result = only(await checkLockfile(lockfileOf([pin(id, live, { pending: ["wide"] })]), ledger, rules));
    const elapsed = performance.now() - started;
    expect(result.status).toBe("pending");
    expect(Object.keys(result.pending?.rules[0]?.values ?? {})).toHaveLength(8);
    expect(elapsed).toBeLessThan(1_000);
  });

  test("5,000 entries with the preset: keys of other shapes are skipped, the two keys are found", async () => {
    const storage: xdr.ScMapEntry[] = [];
    for (let i = 0; i < 5_000; i++) {
      const key = i % 3 === 0 ? xdr.ScVal.scvU32(i) : i % 3 === 1 ? xdr.ScVal.scvVec(Array.from({ length: 20 }, () => xdr.ScVal.scvSymbol("x"))) : xdr.ScVal.scvMap([]);
      storage.push(stored(key, xdr.ScVal.scvVoid()));
    }
    storage.push(stored(variantKey("FutureWASM"), hashVal(next)), stored(variantKey("UpgradeDeadline"), u64Val(10n)));
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, storage), entryFor.code(live)], { closeTime: 5 });
    const started = performance.now();
    const result = only(await checkLockfile(lockfileOf([pin(id, live, { pending: TIMELOCK })]), ledger));
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(result.status).toBe("pending");
  });
});

describe("storage of 50,000 entries", () => {
  test("is matched with one Map lookup per key: no scan, no copy per entry", async () => {
    const id = syntheticContractId("huge");
    const live = syntheticHash("live huge");
    const storage: xdr.ScMapEntry[] = [];
    for (let i = 0; i < 50_000; i++) storage.push(stored(xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Item"), xdr.ScVal.scvU32(i)]), xdr.ScVal.scvU32(i)));
    storage.push(stored(variantKey("FutureWASM"), hashVal(syntheticHash("next huge"))), stored(variantKey("UpgradeDeadline"), u64Val(10n)));
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, storage), entryFor.code(live)], { closeTime: 5 });
    const started = performance.now();
    const result = only(await checkLockfile(lockfileOf([pin(id, live, { pending: TIMELOCK })]), ledger));
    const elapsed = performance.now() - started;
    expect(result.status).toBe("pending");
    expect(elapsed).toBeLessThan(2_000);
  });
});

describe("formatDuration", () => {
  test("the two largest units", () => {
    expect(formatDuration(259_160)).toBe("2 days 23 hours");
    expect(formatDuration(3_600)).toBe("1 hour");
    expect(formatDuration(-90)).toBe("1 minute 30 seconds");
    expect(formatDuration(0)).toBe("0 seconds");
    expect(formatDuration(45)).toBe("45 seconds");
  });
});
