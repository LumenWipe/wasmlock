import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import type { xdr } from "@stellar/stellar-sdk/base";
import { ConfigError } from "../src/config.ts";
import { diffContract, type DiffReport } from "../src/diff.ts";
import { diffPending, type PendingDiff } from "../src/diff-pending.ts";
import { formatDiffJson, formatDiffMarkdown, formatDiffText } from "../src/diff-format.ts";
import { codeKey } from "../src/ledger.ts";
import { parseLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { parseRules } from "../src/rules.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { codeEntryWithBytesXdr, entryFor, hashOfCode, hashVal, rawEntry, stored, syntheticContractId, syntheticHash, u64Val, variantKey, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { failure } from "./support/failure.ts";
import { AQUARIUS_ROUTER, entriesOf, lockfileOf, pendingLedger, pin, ROUTER_HASH, ROUTER_HASH_BEFORE, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";
import { customSection, fnEntry, metaBytes, metaEntry, module, specBytes, structEntry, u32 } from "./support/wasm.ts";

const lockfileFixture = (name: string): Lockfile => parseLockfile(readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8"));

function reportOf(outcome: PendingDiff): DiffReport {
  if (outcome.kind !== "report") throw new Error("expected a report");
  return outcome.report;
}

describe("diff --pending against the reconstructed pending state of the Aquarius router", () => {
  const lockfile = lockfileFixture("diff-aquarius-pending.json");

  test("compares the pin with the candidate: 3 functions added, 3 error codes added, ten unreferenced removals, exit 0", async () => {
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, pendingLedger()));
    expect(report.status).toBe("changed");
    expect(report.exitCode).toBe(0);
    expect(report.candidateHash).toBe(ROUTER_HASH);
    expect(report.liveHash).toBe(ROUTER_HASH_BEFORE);
    expect(report.changes.filter((c) => c.area === "function").map((c) => `${c.change} ${c.name}`)).toEqual([
      "added get_reward_token",
      "added get_reward_token_count",
      "added swap_split",
    ]);
    expect(report.changes.filter((c) => c.area === "error")).toHaveLength(3);
    expect(report.unreferencedRemovals).toHaveLength(10);
    expect(report.counts.breaking + report.counts["potentially-breaking"]).toBe(0);
    expect(report.notes.join(" ")).toContain(`candidate code ${ROUTER_HASH}`);
    expect(report.notes.join(" ")).toContain("may still be reverted");
  });

  test("it classifies exactly as diff does for the same code once it is live", async () => {
    const live = new FakeLedger(entriesOf("diff-upgrades.json"), { latestLedger: 65_694_716 });
    const afterApply = await diffContract(lockfileFixture("diff-aquarius.json"), AQUARIUS_ROUTER, live);
    const before = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, pendingLedger()));
    expect(before.changes).toEqual(afterApply.changes);
    expect(before.unreferencedRemovals).toEqual(afterApply.unreferencedRemovals);
    expect(before.counts).toEqual(afterApply.counts);
    expect(before.exitCode).toBe(afterApply.exitCode);
  });

  test("the contract can be left out when exactly one is pending", async () => {
    const report = reportOf(await diffPending(lockfile, undefined, pendingLedger()));
    expect(report.contract.id).toBe(AQUARIUS_ROUTER);
    expect(report.candidateHash).toBe(ROUTER_HASH);
  });

  test("--uses replaces the lockfile's uses for the run", async () => {
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, pendingLedger(), ["swap_chained"]));
    expect(report.uses).toEqual({ declared: true, functions: ["swap_chained"], source: "flag" });
  });

  test("the three formats show the candidate", async () => {
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, pendingLedger()));
    expect(formatDiffText(report)).toContain(`candidate ${ROUTER_HASH}`);
    expect(formatDiffMarkdown(report)).toContain(`Candidate code hash (pending upgrade, compared with the pin): \`${ROUTER_HASH}\``);
    expect((JSON.parse(formatDiffJson(report)) as { candidateHash: string }).candidateHash).toBe(ROUTER_HASH);
  });

  test("the candidate code entry is read by its hash", async () => {
    const ledger = pendingLedger();
    await diffPending(lockfile, AQUARIUS_ROUTER, ledger);
    expect(ledger.calls).toHaveLength(2);
    expect(ledger.calls[1]).toHaveLength(1);
  });

  test("a candidate code entry that is missing is exit 3 and says so", async () => {
    const without = new FakeLedger([...pendingLedger().pool.values()].filter((entry) => entry.key !== codeKey(ROUTER_HASH)), { latestLedger: 65_560_340, closeTime: 1_795_087_743 });
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, without));
    expect(report.status).toBe("incomplete");
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("the candidate code entry does not exist on the ledger");
  });

  test("a candidate code entry that is archived is exit 3", async () => {
    const stale = [...pendingLedger().pool.values()].map((entry) => (entry.key === codeKey(ROUTER_HASH) ? { ...entry, liveUntilLedgerSeq: 10 } : entry));
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, new FakeLedger(stale, { latestLedger: 65_560_340, closeTime: 1_795_087_743 })));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("archived");
  });
});

describe("diff --pending on a contract that is not pending, or cannot be diffed", () => {
  const recorded = new FakeLedger(entriesOf("mainnet.json"), { latestLedger: 65_694_716, closeTime: 1_795_759_652 });

  test("not pending: nothing to compare, exit 0, and it says so", async () => {
    const lockfile = lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH, { pending: ["aquarius-timelock"] })]);
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, recorded));
    expect(report.status).toBe("unchanged");
    expect(report.exitCode).toBe(0);
    expect(report.notes.join(" ")).toContain("no upgrade is pending");
    expect(report.candidateHash).toBeUndefined();
  });

  test("a contract that names no rules is a usage error", async () => {
    const lockfile = lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH)]);
    const error = await failure(diffPending(lockfile, AQUARIUS_ROUTER, recorded));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain("names no pending rules");
  });

  test("a contract the lockfile does not hold is a usage error", async () => {
    expect(await failure(diffPending(lockfileOf([]), AQUARIUS_ROUTER, recorded))).toBeInstanceOf(ConfigError);
  });

  test("an unknown rule name is a usage error before any request", async () => {
    const ledger = new FakeLedger([]);
    const error = await failure(diffPending(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH, { pending: ["nope"] })]), AQUARIUS_ROUTER, ledger));
    expect(error).toBeInstanceOf(ConfigError);
    expect(ledger.requests).toEqual([]);
  });

  test("a contract that already runs other code than the pin is incomplete, not pending", async () => {
    const lockfile = lockfileOf([pin(AQUARIUS_ROUTER, syntheticHash("older"), { pending: ["aquarius-timelock"] })]);
    const report = reportOf(await diffPending(lockfile, AQUARIUS_ROUTER, recorded));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("already runs code other than the pin");
  });

  test("a contract that cannot be read is incomplete", async () => {
    const lockfile = lockfileOf([pin(SOROSWAP_AGGREGATOR, syntheticHash("x"), { pending: ["aquarius-timelock"] })]);
    const report = reportOf(await diffPending(lockfile, SOROSWAP_AGGREGATOR, new FakeLedger([])));
    expect(report.exitCode).toBe(3);
  });

  test("with no contract named and none pending, nothing is diffed and the exit is 0 (3 when one could not be read)", async () => {
    const quiet = lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH, { pending: ["aquarius-timelock"] })]);
    const none = await diffPending(quiet, undefined, recorded);
    expect(none).toMatchObject({ kind: "none", exitCode: 0 });
    const noRules = await diffPending(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH)]), undefined, recorded);
    expect(noRules).toMatchObject({ kind: "none", exitCode: 0 });
    const unreadable = await diffPending(quiet, undefined, new FakeLedger([]));
    expect(unreadable).toMatchObject({ kind: "none", exitCode: 3 });
  });
});

describe("synthetic pending upgrades", () => {
  const other = syntheticHash("other candidate");
  const spec = (...entries: Parameters<typeof specBytes>[0]): number[] => customSection("contractspecv0", specBytes(entries));
  const liveWasm = module(spec(fnEntry("f", [["a", u32()]], [u32()]), structEntry("S", [["x", u32()]])), customSection("contractmetav0", metaBytes([metaEntry("rsver", "1")])));
  const candidateWasm = module(spec(fnEntry("f", [["a", u32()], ["b", u32()]], [u32()]), structEntry("S", [["x", u32()]])), customSection("contractmetav0", metaBytes([metaEntry("rsver", "1")])));
  // The tool checks that code bytes hash to the hash they are requested under, so the hashes are the bytes' own.
  const live = hashOfCode(liveWasm);
  const next = hashOfCode(candidateWasm);
  const rules = parseRules(
    JSON.stringify({
      version: 1,
      rules: [
        { name: "queue-a", keys: [{ name: "At", key: "QueuedA", type: "u64" }, { name: "Next", key: "NextA", type: "hash" }], candidate: "Next", deadline: "At", fires: { key: "At", when: "nonzero" } },
        { name: "queue-b", keys: [{ name: "At", key: "QueuedB", type: "u64" }, { name: "Next", key: "NextB", type: "hash" }], candidate: "Next", deadline: "At", fires: { key: "At", when: "nonzero" } },
        { name: "no-candidate", keys: [{ name: "At", key: "QueuedC", type: "u64" }], fires: { key: "At", when: "nonzero" } },
      ],
    }),
  );

  function setup(id: string, storage: xdr.ScMapEntry[], extra: Partial<ContractEntry> = {}, withCandidate: Uint8Array | null = candidateWasm): { lockfile: Lockfile; ledger: FakeLedger } {
    const snapshot = snapshotFromWasm(liveWasm);
    const lockfile = lockfileOf([pin(id, live, { interface: { digest: snapshot.digest, snapshot: snapshot.snapshot }, meta: snapshot.meta, imports: snapshot.imports, pending: ["queue-a"], ...extra })]);
    const ledger = new FakeLedger(
      [
        entryFor.instance(id, wasmExecutable(live), 100, 5_000_000, storage),
        entryFor.codeWithBytes(live, liveWasm),
        ...(withCandidate === null ? [] : [entryFor.codeWithBytes(hashOfCode(withCandidate), withCandidate)]),
      ],
      { closeTime: 100 },
    );
    return { lockfile, ledger };
  }
  const queuedA = (candidate = next): xdr.ScMapEntry[] => [stored(variantKey("QueuedA"), u64Val(500n)), stored(variantKey("NextA"), hashVal(candidate))];

  test("the candidate is diffed, not the live code: a change only the candidate has is found", async () => {
    const id = syntheticContractId("candidate-only");
    const { lockfile, ledger } = setup(id, queuedA());
    const report = reportOf(await diffPending(lockfile, id, ledger, ["f"], rules));
    expect(report.exitCode).toBe(1);
    expect(report.counts.breaking).toBe(1);
    expect(report.candidateHash).toBe(next);
    expect(report.liveHash).toBe(live);
  });

  test("the pinned snapshot against the live code would show nothing: the live code is what the pin says", async () => {
    const id = syntheticContractId("live-is-pin");
    const { lockfile, ledger } = setup(id, queuedA());
    const plain = await diffContract(lockfile, id, ledger, ["f"], rules);
    expect(plain.status).toBe("unchanged");
    expect(plain.notes.join(" ")).toContain("diff --pending");
  });

  test("a digest-only pin cannot be diffed: exit 3", async () => {
    const id = syntheticContractId("digest-only");
    const { lockfile, ledger } = setup(id, queuedA(), { interface: { digest: `sha256:${"0".repeat(64)}` } });
    const report = reportOf(await diffPending(lockfile, id, ledger, undefined, rules));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("pinned side unavailable");
  });

  test("a candidate that does not parse is exit 3 with the reason", async () => {
    const id = syntheticContractId("bad-candidate");
    const garbage = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const { lockfile, ledger } = setup(id, queuedA(hashOfCode(garbage)), {}, garbage);
    const report = reportOf(await diffPending(lockfile, id, ledger, undefined, rules));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("the candidate code cannot be read");
  });

  test("a code entry that holds another hash than its key is exit 3", async () => {
    const id = syntheticContractId("wrong-hash");
    const { lockfile, ledger } = setup(id, queuedA(), {}, null);
    const liar = rawEntry(codeKey(next), codeEntryWithBytesXdr(other, candidateWasm), 90, 5_000_000);
    const report = reportOf(await diffPending(lockfile, id, new FakeLedger([...ledger.pool.values(), liar], { closeTime: 100 }), undefined, rules));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("another hash than its key");
  });

  test("a rule that fires without naming a candidate has no code to diff", async () => {
    const id = syntheticContractId("no-candidate");
    const { lockfile, ledger } = setup(id, [stored(variantKey("QueuedC"), u64Val(5n))], { pending: ["no-candidate"] });
    const report = reportOf(await diffPending(lockfile, id, ledger, undefined, rules));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("names no candidate code hash");
  });

  test("rules that fire with different candidates make the candidate ambiguous", async () => {
    const id = syntheticContractId("ambiguous");
    const storage = [...queuedA(), stored(variantKey("QueuedB"), u64Val(6n)), stored(variantKey("NextB"), hashVal(other))];
    const { lockfile, ledger } = setup(id, storage, { pending: ["queue-a", "queue-b"] });
    const report = reportOf(await diffPending(lockfile, id, ledger, undefined, rules));
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("the candidate is ambiguous");
  });

  test("two rules that name the same candidate are one candidate", async () => {
    const id = syntheticContractId("same-candidate");
    const storage = [...queuedA(), stored(variantKey("QueuedB"), u64Val(6n)), stored(variantKey("NextB"), hashVal(next))];
    const { lockfile, ledger } = setup(id, storage, { pending: ["queue-a", "queue-b"] });
    expect(reportOf(await diffPending(lockfile, id, ledger, ["f"], rules)).candidateHash).toBe(next);
  });

  test("several pending contracts and none named is a usage error that lists them", async () => {
    const first = syntheticContractId("first");
    const second = syntheticContractId("second");
    const one = setup(first, queuedA());
    const two = setup(second, queuedA());
    const lockfile = lockfileOf([...one.lockfile.contracts, ...two.lockfile.contracts]);
    const ledger = new FakeLedger([...one.ledger.pool.values(), ...two.ledger.pool.values()], { closeTime: 100 });
    const error = await failure(diffPending(lockfile, undefined, ledger, undefined, rules));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain(first);
    expect((error as ConfigError).message).toContain(second);
  });
});
