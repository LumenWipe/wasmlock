import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { ConfigError } from "../src/config.ts";
import { diffContract, SCOPE_STATEMENT } from "../src/diff.ts";
import { UsesError } from "../src/interface-diff.ts";
import { parseLockfile, validateLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { RpcError } from "../src/rpc.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { planUpdate, PROPOSAL_STATEMENT, type UpdateItem } from "../src/update.ts";
import { entryFor, externalExecutable, syntheticContractId, syntheticHash } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { failure } from "./support/failure.ts";
import { AGGREGATOR_HASH, AQUARIUS_ROUTER, lockfileOf, pin, recordedLedger, ROUTER_HASH, SOROSWAP_AGGREGATOR, USDC_SAC } from "./support/fixtures.ts";

const named = (name: string): Lockfile => parseLockfile(readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8"));
const stripped = (hash: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./fixtures/wasm/${hash}.stripped.wasm`, import.meta.url)));
const entryOf = (lockfile: Lockfile, id: string): ContractEntry => {
  const entry = lockfile.contracts.find((contract) => contract.id === id);
  if (entry === undefined) throw new Error(`no entry ${id}`);
  return entry;
};
const itemOf = (items: readonly UpdateItem[], id: string): UpdateItem => {
  const item = items.find((candidate) => candidate.id === id);
  if (item === undefined) throw new Error(`no item ${id}`);
  return item;
};

/** Both real drifted pins, with the integrator's own fields set so a rewrite that touches them shows. */
function drifted(): Lockfile {
  const aquarius = entryOf(named("diff-aquarius.json"), AQUARIUS_ROUTER);
  const soroswap = entryOf(named("diff-soroswap.json"), SOROSWAP_AGGREGATOR);
  return validateLockfile(
    lockfileOf([
      { ...aquarius, label: "aquarius-router", uses: ["swap_chained", "get_pools"], pending: ["aquarius-timelock"] },
      { ...soroswap, label: "soroswap-aggregator" },
    ]),
  );
}

const HEALTH_LEDGER = 65_694_847;

describe("update of the two real upgrades", () => {
  test("rewrites the pin to what the ledger says now and nothing else", async () => {
    const before = drifted();
    const { lockfile, report } = await planUpdate(before, undefined, recordedLedger(), false);
    expect(report.summary).toMatchObject({ total: 2, updated: 2, unchanged: 0, notUpdated: 0 });
    expect(report.exitCode).toBe(0);
    const router = entryOf(lockfile, AQUARIUS_ROUTER);
    const wasm = snapshotFromWasm(stripped(ROUTER_HASH));
    expect(router).toEqual({
      id: AQUARIUS_ROUTER,
      label: "aquarius-router",
      reach: { kind: "wasm" },
      wasmHash: ROUTER_HASH,
      codeLedgerHint: 65_526_037,
      instanceLedgerHint: 65_675_330,
      pinnedAt: HEALTH_LEDGER,
      interface: { digest: wasm.digest, snapshot: wasm.snapshot },
      meta: wasm.meta,
      imports: wasm.imports,
      uses: ["get_pools", "swap_chained"],
      pending: ["aquarius-timelock"],
    });
    const aggregator = entryOf(lockfile, SOROSWAP_AGGREGATOR);
    expect(aggregator.wasmHash).toBe(AGGREGATOR_HASH);
    expect(aggregator.interface.digest).toBe(snapshotFromWasm(stripped(AGGREGATOR_HASH)).digest);
    expect(aggregator.label).toBe("soroswap-aggregator");
    expect(aggregator.uses).toBeUndefined();
    expect(aggregator.pending).toBeUndefined();
  });

  test("id, label, uses and pending of every entry are carried over exactly", async () => {
    const before = drifted();
    const { lockfile } = await planUpdate(before, undefined, recordedLedger(), false);
    for (const old of before.contracts) {
      const now = entryOf(lockfile, old.id);
      expect([now.id, now.label, now.uses, now.pending]).toEqual([old.id, old.label, old.uses, old.pending]);
    }
  });

  test("a second update finds nothing left to do", async () => {
    const first = await planUpdate(drifted(), undefined, recordedLedger(), false);
    const second = await planUpdate(first.lockfile, undefined, recordedLedger(), false);
    expect(second.report.summary).toMatchObject({ updated: 0, unchanged: 2, notUpdated: 0 });
    expect(second.lockfile).toEqual(first.lockfile);
  });

  test("the classification is the one diff reports, and breaking changes are flagged but still updated", async () => {
    const before = drifted();
    const { report } = await planUpdate(before, undefined, recordedLedger(), false);
    for (const id of [AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR]) {
      const direct = await diffContract(before, id, recordedLedger());
      const item = itemOf(report.contracts, id);
      expect(item.diff?.changes).toEqual(direct.changes);
      expect(item.diff?.counts).toEqual(direct.counts);
      expect(item.diff?.unreferencedRemovals).toEqual(direct.unreferencedRemovals);
      expect(item.diff?.uses).toEqual(direct.uses);
    }
    expect(itemOf(report.contracts, SOROSWAP_AGGREGATOR)).toMatchObject({ outcome: "updated", flagged: true });
    expect(itemOf(report.contracts, AQUARIUS_ROUTER)).toMatchObject({ outcome: "updated", flagged: false });
    expect(report.summary.flagged).toBe(1);
    expect(report.exitCode).toBe(0);
  });

  test("each item carries its upgrade location and the report carries the statements", async () => {
    const { report } = await planUpdate(drifted(), undefined, recordedLedger(), true);
    const router = itemOf(report.contracts, AQUARIUS_ROUTER);
    expect(router.location).toMatchObject({ status: "found", event: { ledger: 65_663_788 } });
    expect(router.before.wasmHash).not.toBe(router.after?.wasmHash);
    expect(report.statement).toBe(PROPOSAL_STATEMENT);
    expect(report.scope).toBe(SCOPE_STATEMENT);
    expect(report.dryRun).toBe(true);
    expect(PROPOSAL_STATEMENT).toContain("proposes");
    expect(PROPOSAL_STATEMENT).toContain("a person decides");
  });

  test("naming contracts restricts the update, repeats are ignored, and a stranger is a usage error", async () => {
    const before = drifted();
    const { lockfile, report } = await planUpdate(before, [SOROSWAP_AGGREGATOR, SOROSWAP_AGGREGATOR], recordedLedger(), false);
    expect(report.contracts.map((item) => item.id)).toEqual([SOROSWAP_AGGREGATOR]);
    expect(entryOf(lockfile, AQUARIUS_ROUTER)).toEqual(entryOf(before, AQUARIUS_ROUTER));
    expect(entryOf(lockfile, SOROSWAP_AGGREGATOR).wasmHash).toBe(AGGREGATOR_HASH);
    const error = await failure(planUpdate(before, [syntheticContractId("stranger")], recordedLedger(), false));
    expect(error).toBeInstanceOf(ConfigError);
  });
});

describe("what is skipped, and what is not updated", () => {
  test("a clean contract is unchanged: no location is looked up and the entry is untouched", async () => {
    const clean = lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH, { label: "clean" })]);
    const ledger = recordedLedger();
    const { lockfile, report } = await planUpdate(clean, undefined, ledger, false);
    expect(report.contracts.map((item) => item.outcome)).toEqual(["unchanged"]);
    expect(lockfile).toEqual(clean);
    expect(ledger.eventCalls).toEqual([]);
    expect(ledger.transactionCalls).toEqual([]);
    expect(report.exitCode).toBe(0);
  });

  test("an incomplete contract is not updated and keeps its entry; the others are updated; the exit code is 3", async () => {
    const missing = pin(syntheticContractId("missing"), syntheticHash("missing"), { label: "missing", uses: ["f"] });
    const before = validateLockfile(lockfileOf([...drifted().contracts, missing]));
    const { lockfile, report } = await planUpdate(before, undefined, recordedLedger(), false);
    const item = itemOf(report.contracts, missing.id);
    expect(item.outcome).toBe("not-updated");
    expect(item.reasons.join(" ")).toContain("does not exist on the ledger");
    expect(item.after).toBeNull();
    expect(entryOf(lockfile, missing.id)).toEqual(missing);
    expect(report.summary).toMatchObject({ updated: 2, notUpdated: 1 });
    expect(report.exitCode).toBe(3);
    expect(entryOf(lockfile, AQUARIUS_ROUTER).wasmHash).toBe(ROUTER_HASH);
  });

  test("a provider that fails while locating the upgrade leaves that contract not updated, with the failure named", async () => {
    const before = drifted();
    const ledger = recordedLedger({ failEventsCall: new Map([[0, new RpcError("timeout", "no response")]]) });
    const { lockfile, report } = await planUpdate(before, [AQUARIUS_ROUTER], ledger, false);
    const item = itemOf(report.contracts, AQUARIUS_ROUTER);
    expect(item.outcome).toBe("not-updated");
    expect(item.reasons.join(" ")).toContain("could not be located (timeout)");
    expect(lockfile).toEqual(before);
    expect(report.exitCode).toBe(3);
  });

  test("a provider that fails while reading the accounts leaves the contract not updated", async () => {
    const ledger = recordedLedger({ failEntriesCall: new Map([[1, new RpcError("rate-limited", "429")]]) });
    const { report } = await planUpdate(drifted(), [AQUARIUS_ROUTER], ledger, false);
    expect(itemOf(report.contracts, AQUARIUS_ROUTER).outcome).toBe("not-updated");
  });

  test("a contract that became a Stellar Asset Contract has no Wasm to pin and is not updated", async () => {
    const before = lockfileOf([pin(USDC_SAC, ROUTER_HASH, { label: "usdc" })]);
    const { lockfile, report } = await planUpdate(before, undefined, recordedLedger(), false);
    const item = itemOf(report.contracts, USDC_SAC);
    expect(item.outcome).toBe("not-updated");
    expect(item.reasons.join(" ")).toContain("Stellar Asset Contract");
    expect(lockfile).toEqual(before);
    expect(report.exitCode).toBe(3);
  });

  test("a network that cannot be confirmed leaves every contract not updated", async () => {
    const ledger = recordedLedger({ failNetwork: new RpcError("network", "down") });
    const { report } = await planUpdate(drifted(), undefined, ledger, false);
    expect(report.contracts.map((item) => item.outcome)).toEqual(["not-updated", "not-updated"]);
    expect(report.exitCode).toBe(3);
  });

  test("a function in uses that the pinned interface lacks is a usage error before anything is rewritten", async () => {
    const before = drifted();
    const bad = lockfileOf(before.contracts.map((c) => (c.id === AQUARIUS_ROUTER ? { ...c, uses: ["not_a_function"] } : c)));
    expect(await failure(planUpdate(bad, undefined, recordedLedger(), false))).toBeInstanceOf(UsesError);
  });
});

describe("pins of other shapes", () => {
  test("a digest-only pin stays digest-only, and the report says no classification could be made", async () => {
    const aquarius = entryOf(named("diff-aquarius.json"), AQUARIUS_ROUTER);
    const digestOnly: ContractEntry = { ...aquarius, interface: { digest: aquarius.interface.digest } };
    const { lockfile, report } = await planUpdate(lockfileOf([digestOnly]), undefined, recordedLedger(), false);
    const item = itemOf(report.contracts, AQUARIUS_ROUTER);
    expect(item.outcome).toBe("updated");
    expect(item.diff?.status).toBe("incomplete");
    expect(item.diff?.reasons.join(" ")).toContain("pinned side unavailable");
    expect(item.flagged).toBe(false);
    expect(item.after?.snapshot).toBe(false);
    expect(entryOf(lockfile, AQUARIUS_ROUTER).interface).toEqual({ digest: snapshotFromWasm(stripped(ROUTER_HASH)).digest });
  });

  test("a repointed external tag is re-pinned with the new owner entry, and has no event", async () => {
    const owner = syntheticContractId("owner");
    const consumer = syntheticContractId("consumer");
    const newHash = syntheticHash("repointed");
    const code = stripped(ROUTER_HASH);
    const aquarius = entryOf(named("diff-aquarius.json"), AQUARIUS_ROUTER);
    const before = lockfileOf([
      {
        ...aquarius,
        id: consumer,
        label: "external",
        wasmHash: syntheticHash("tag before"),
        reach: { kind: "external", owner, tag: "stable", ownerEntry: { hash: syntheticHash("tag before"), lastModifiedLedger: 400 } },
      },
    ]);
    const ledger = new FakeLedger(
      [entryFor.instance(consumer, externalExecutable(owner, "stable"), 150), entryFor.tag(owner, "stable", newHash, 777), entryFor.codeWithBytes(newHash, code, 700)],
      { latestLedger: 1_000_000 },
    );
    const { lockfile, report } = await planUpdate(before, undefined, ledger, false);
    const item = itemOf(report.contracts, consumer);
    expect(item.outcome).toBe("updated");
    expect(item.location).toMatchObject({ status: "no-event", ownerEntryLedger: 777 });
    expect(entryOf(lockfile, consumer)).toMatchObject({
      wasmHash: newHash,
      reach: { kind: "external", owner, tag: "stable", ownerEntry: { hash: newHash, lastModifiedLedger: 777 } },
      codeLedgerHint: 700,
      instanceLedgerHint: 150,
      pinnedAt: 1_000_000,
      label: "external",
    });
    expect(ledger.eventCalls).toEqual([]);
  });
});
