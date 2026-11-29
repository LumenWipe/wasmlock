import { describe, expect, test } from "bun:test";
import { addContract, addContracts, type AddManyOptions } from "../src/add.ts";
import { ConfigError } from "../src/config.ts";
import { NetworkMismatchError } from "../src/check.ts";
import { emptyLockfile, parseLockfile, serializeLockfile, type Lockfile } from "../src/lockfile.ts";
import { NETWORK_PASSPHRASES } from "../src/network.ts";
import { RpcError } from "../src/rpc.ts";
import { syntheticContractId, syntheticHash } from "./support/builders.ts";
import { failure } from "./support/failure.ts";
import { AGGREGATOR_HASH, AQUARIUS_ROUTER, lockfileOf, pin, recordedLedger, ROUTER_HASH, SOROSWAP_AGGREGATOR, USDC_SAC } from "./support/fixtures.ts";
import type { FakeLedger } from "./support/fake.ts";

const GONE = syntheticContractId("nothing here");
const many = (lockfile: Lockfile, ledger: FakeLedger, items: AddManyOptions["items"], options: Partial<AddManyOptions> = {}): ReturnType<typeof addContracts> =>
  addContracts(lockfile, ledger, { items, snapshot: true, force: false, allOrNothing: false, ...options });

describe("several contracts in one run", () => {
  test("every contract is pinned, in the order given, with the entry one add would build, in one lockfile", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER, label: "router" }, { id: SOROSWAP_AGGREGATOR }]);
    expect(result.outcomes.map((o) => o.status)).toEqual(["added", "added"]);
    expect(result.next).not.toBeNull();
    expect(result.next?.contracts.map((c) => c.id).sort()).toEqual([AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR].sort());
    const single = await addContract(emptyLockfile("mainnet"), recordedLedger(), { id: AQUARIUS_ROUTER, label: "router", snapshot: true, force: false });
    if (single.status !== "added") throw new Error(single.status);
    expect(result.next?.contracts.find((c) => c.id === AQUARIUS_ROUTER)).toEqual(single.entry);
    expect(result.next?.contracts.find((c) => c.id === SOROSWAP_AGGREGATOR)?.wasmHash).toBe(AGGREGATOR_HASH);
    expect(parseLockfile(serializeLockfile(result.next as Lockfile))).toEqual(result.next as Lockfile);
  });

  test("one RPC session: a single network check and a single read batch for all of them", async () => {
    const ledger = recordedLedger();
    await many(emptyLockfile("mainnet"), ledger, [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }, { id: USDC_SAC }]);
    expect(ledger.requests.filter((r) => r === "getNetwork")).toHaveLength(1);
    // Instances in the first call, code entries in the second: independent of the number of contracts.
    expect(ledger.calls.length).toBeLessThanOrEqual(3);
  });

  test("snapshot and pending apply to every contract of the run", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }], { snapshot: false, pending: ["aquarius-timelock"] });
    expect(result.outcomes.map((o) => o.status)).toEqual(["added", "added"]);
    for (const entry of result.next?.contracts ?? []) {
      expect(entry.interface.snapshot).toBeUndefined();
      expect(entry.pending).toEqual(["aquarius-timelock"]);
    }
    expect(result.notes).toHaveLength(1);
  });

  test("an unreadable contract among good ones: the others are pinned, the failure has its reason, nothing is hidden", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: GONE }, { id: SOROSWAP_AGGREGATOR }]);
    expect(result.outcomes.map((o) => o.status)).toEqual(["added", "failed", "added"]);
    const failed = result.outcomes[1];
    expect(failed?.status === "failed" ? failed.reasons.join(" ") : "").toContain("does not exist on the ledger");
    expect(result.next?.contracts.map((c) => c.id).sort()).toEqual([AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR].sort());
  });

  test("--all-or-nothing: one failure and nothing is to be written, the outcomes are still all reported", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: GONE }], { allOrNothing: true });
    expect(result.outcomes.map((o) => o.status)).toEqual(["added", "failed"]);
    expect(result.next).toBeNull();
    const clean = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }], { allOrNothing: true });
    expect(clean.next).not.toBeNull();
  });

  test("a provider that fails for one batch only fails the contracts of that batch", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger({ failEntriesCall: new Map([[1, new RpcError("server-error", "500")]]) }), [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }]);
    expect(result.outcomes.every((o) => o.status === "failed")).toBe(true);
    expect(result.next).toBeNull();
  });

  test("an id already pinned is skipped without force (before any read) and replaced with it, the others untouched", async () => {
    const other = pin(syntheticContractId("other pin"), syntheticHash("other"), { label: "keep me" });
    const existing = lockfileOf([pin(AQUARIUS_ROUTER, syntheticHash("stale"), { label: "stale" }), other]);
    const ledger = recordedLedger();
    const skipped = await many(existing, ledger, [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }]);
    expect(skipped.outcomes.map((o) => o.status)).toEqual(["skipped", "added"]);
    expect(skipped.next?.contracts.find((c) => c.id === AQUARIUS_ROUTER)?.wasmHash).toBe(syntheticHash("stale"));
    const only = recordedLedger();
    const none = await many(existing, only, [{ id: AQUARIUS_ROUTER }]);
    expect(none.outcomes.map((o) => o.status)).toEqual(["skipped"]);
    expect(none.next).toBeNull();
    expect(only.calls).toEqual([]);
    const forced = await many(existing, recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }], { force: true });
    expect(forced.outcomes.map((o) => o.status)).toEqual(["replaced", "added"]);
    expect(forced.next?.contracts).toHaveLength(3);
    expect(forced.next?.contracts.find((c) => c.id === other.id)).toEqual(other);
    expect(forced.next?.contracts.find((c) => c.id === AQUARIUS_ROUTER)?.wasmHash).toBe(ROUTER_HASH);
    expect(forced.next?.contracts.find((c) => c.id === AQUARIUS_ROUTER)?.label).toBeUndefined();
  });

  test("a Stellar Asset Contract is reported as not pinned and does not stop the others", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: USDC_SAC }, { id: AQUARIUS_ROUTER }]);
    expect(result.outcomes.map((o) => o.status)).toEqual(["stellar-asset", "added"]);
    expect(result.next?.contracts.map((c) => c.id)).toEqual([AQUARIUS_ROUTER]);
  });

  test("a function the contract does not export fails that contract only", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: SOROSWAP_AGGREGATOR }], { uses: ["swap_chained"] });
    expect(result.outcomes.map((o) => o.status)).toEqual(["added", "failed"]);
    const failed = result.outcomes[1];
    expect(failed?.status === "failed" ? failed.reasons.join(" ") : "").toContain("swap_chained");
  });

  test("an endpoint of another network is an error for the whole run, and the same address twice is refused", async () => {
    const other = recordedLedger({ passphrase: NETWORK_PASSPHRASES.testnet });
    expect(await failure(many(emptyLockfile("mainnet"), other, [{ id: AQUARIUS_ROUTER }]))).toBeInstanceOf(NetworkMismatchError);
    const twice = await failure(many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }, { id: AQUARIUS_ROUTER }]));
    expect(twice).toBeInstanceOf(ConfigError);
  });

  test("a warning for a rule is kept with the contract it belongs to", async () => {
    const result = await many(emptyLockfile("mainnet"), recordedLedger(), [{ id: AQUARIUS_ROUTER }], { pending: ["aquarius-timelock"] });
    const [outcome] = result.outcomes;
    expect(outcome?.status).toBe("added");
    expect(outcome?.status === "added" ? outcome.entry.pending : undefined).toEqual(["aquarius-timelock"]);
  });
});
