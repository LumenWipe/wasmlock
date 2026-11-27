import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { addContract } from "../src/add.ts";
import { ConfigError } from "../src/config.ts";
import { NetworkMismatchError } from "../src/check.ts";
import { UsesError } from "../src/interface-diff.ts";
import { emptyLockfile, parseLockfile, serializeLockfile, validateLockfile, type Lockfile } from "../src/lockfile.ts";
import { NETWORK_PASSPHRASES } from "../src/network.ts";
import { RpcError } from "../src/rpc.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { entryFor, externalExecutable, syntheticContractId, syntheticHash, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { failure } from "./support/failure.ts";
import { AQUARIUS_ROUTER, lockfileOf, pin, recordedLedger, ROUTER_HASH, USDC_SAC } from "./support/fixtures.ts";
import { customSection, fnEntry, importSection, metaBytes, metaEntry, module, specBytes, u32 } from "./support/wasm.ts";

const stripped = (hash: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./fixtures/wasm/${hash}.stripped.wasm`, import.meta.url)));
const add = (lockfile: Lockfile, ledger: FakeLedger, options: Partial<Parameters<typeof addContract>[2]> = {}): ReturnType<typeof addContract> =>
  addContract(lockfile, ledger, { id: AQUARIUS_ROUTER, snapshot: true, force: false, ...options });

describe("a wasm contract (the recorded Aquarius router)", () => {
  test("the entry holds every value the ledger gave, passes the validator and its digest is the snapshot's", async () => {
    const ledger = recordedLedger();
    const result = await add(emptyLockfile("mainnet"), ledger);
    if (result.status !== "added") throw new Error(result.status);
    const { entry } = result;
    const wasm = snapshotFromWasm(stripped(ROUTER_HASH));
    expect(entry.id).toBe(AQUARIUS_ROUTER);
    expect(entry.reach).toEqual({ kind: "wasm" });
    expect(entry.wasmHash).toBe(ROUTER_HASH);
    expect(entry.codeLedgerHint).toBe(65_526_037);
    expect(entry.instanceLedgerHint).toBe(65_675_330);
    expect(entry.pinnedAt).toBe((await ledger.getLatestLedger()).sequence);
    expect(entry.interface.digest).toBe(wasm.digest);
    expect(entry.interface.snapshot).toEqual(wasm.snapshot);
    expect(entry.meta).toEqual(wasm.meta);
    expect(entry.imports).toEqual(wasm.imports);
    expect(entry.label).toBeUndefined();
    expect(entry.uses).toBeUndefined();
    expect(result.replaced).toBe(false);
    expect(result.notes).toEqual([]);
    // The written text parses back to the same lockfile through the validator.
    expect(parseLockfile(serializeLockfile(result.lockfile))).toEqual(result.lockfile);
    expect(validateLockfile(result.lockfile).contracts).toHaveLength(1);
  });

  test("reads the live state once and takes nothing it did not read", async () => {
    const ledger = recordedLedger();
    await add(emptyLockfile("mainnet"), ledger);
    expect(ledger.calls.length).toBeLessThanOrEqual(2);
  });

  test("label and uses are stored, uses sorted and without repeats", async () => {
    const result = await add(emptyLockfile("mainnet"), recordedLedger(), { label: "router", uses: ["swap_chained", "get_pools", "swap_chained"] });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.label).toBe("router");
    expect(result.entry.uses).toEqual(["get_pools", "swap_chained"]);
  });

  test("a function the contract does not export is a usage error that names it, and nothing is built", async () => {
    const error = await failure(add(emptyLockfile("mainnet"), recordedLedger(), { uses: ["swap_chained", "swap_exact_in"] }));
    expect(error).toBeInstanceOf(UsesError);
    expect((error as Error).message).toContain("swap_exact_in");
    expect((error as Error).message).not.toContain("swap_chained,");
  });

  test("no snapshot stores the digest only, with the same digest, and says what diff will do", async () => {
    const result = await add(emptyLockfile("mainnet"), recordedLedger(), { snapshot: false });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.interface).toEqual({ digest: snapshotFromWasm(stripped(ROUTER_HASH)).digest });
    expect(result.notes.join(" ")).toContain("diff against this pin will report the pinned side unavailable");
  });

  test("an existing entry is an error without force, and replaced with it, other entries untouched", async () => {
    const other = pin(syntheticContractId("other pin"), syntheticHash("other"), { label: "keep me" });
    const existing = lockfileOf([pin(AQUARIUS_ROUTER, syntheticHash("stale"), { label: "stale", uses: ["x"] }), other]);
    const error = await failure(add(existing, recordedLedger()));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain("--force");
    const result = await add(existing, recordedLedger(), { force: true });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.replaced).toBe(true);
    expect(result.lockfile.contracts).toHaveLength(2);
    expect(result.lockfile.contracts.find((c) => c.id === other.id)).toEqual(other);
    const replaced = result.lockfile.contracts.find((c) => c.id === AQUARIUS_ROUTER);
    expect(replaced?.wasmHash).toBe(ROUTER_HASH);
    expect(replaced?.label).toBeUndefined();
    expect(replaced?.uses).toBeUndefined();
  });

  test("an existing id is refused before the ledger is read", async () => {
    const ledger = recordedLedger();
    await failure(add(lockfileOf([pin(AQUARIUS_ROUTER, syntheticHash("stale"))]), ledger));
    expect(ledger.calls).toEqual([]);
  });

  test("an endpoint of another network is a usage error", async () => {
    const ledger = recordedLedger({ passphrase: NETWORK_PASSPHRASES.testnet });
    expect(await failure(add(emptyLockfile("mainnet"), ledger))).toBeInstanceOf(NetworkMismatchError);
  });
});

describe("what cannot be pinned", () => {
  test("a Stellar Asset Contract has no Wasm and is refused", async () => {
    expect(await add(emptyLockfile("mainnet"), recordedLedger(), { id: USDC_SAC })).toEqual({ status: "stellar-asset" });
  });

  test("a contract that does not exist is incomplete with the reason, nothing invented", async () => {
    const result = await add(emptyLockfile("mainnet"), recordedLedger(), { id: syntheticContractId("nothing here") });
    expect(result.status).toBe("incomplete");
    expect(result.status === "incomplete" ? result.reasons.join(" ") : "").toContain("does not exist on the ledger");
  });

  test("an unreadable provider is incomplete, whatever fails", async () => {
    for (const failing of [
      { failEntriesCall: new Map([[0, new RpcError("timeout", "slow")]]) },
      { failEntriesCall: new Map([[1, new RpcError("server-error", "500")]]) },
      { failNetwork: new RpcError("network", "down") },
    ]) {
      const result = await add(emptyLockfile("mainnet"), recordedLedger(failing));
      expect(result.status).toBe("incomplete");
    }
  });

  test("a code entry that is missing or archived is incomplete", async () => {
    const id = syntheticContractId("code gone");
    const hash = syntheticHash("code gone");
    const missing = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 5)], { latestLedger: 1_000 });
    expect(await add(emptyLockfile("mainnet"), missing, { id })).toMatchObject({ status: "incomplete" });
    const archived = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 5), entryFor.codeWithBytes(hash, stripped(ROUTER_HASH), 4, 10)], { latestLedger: 1_000 });
    const result = await add(emptyLockfile("mainnet"), archived, { id });
    expect(result.status).toBe("incomplete");
    expect(result.status === "incomplete" ? result.reasons.join(" ") : "").toContain("archived");
  });

  test("code that is not a readable contract is incomplete, never a pin without an interface", async () => {
    const id = syntheticContractId("bad code");
    const hash = syntheticHash("bad code");
    const broken = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 5), entryFor.codeWithBytes(hash, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]), 4)], { latestLedger: 1_000 });
    const result = await add(emptyLockfile("mainnet"), broken, { id });
    expect(result.status).toBe("incomplete");
    expect(result.status === "incomplete" ? result.reasons.join(" ") : "").toContain("the live code cannot be read");
  });
});

describe("an external reference (synthetic)", () => {
  test("pins the owner and tag with the hash the tag entry holds and the tag entry's ledger", async () => {
    const consumer = syntheticContractId("consumer");
    const owner = syntheticContractId("owner");
    const spec = customSection("contractspecv0", specBytes([fnEntry("f", [["a", u32()]], [u32()])]));
    const code = module(spec, customSection("contractmetav0", metaBytes([metaEntry("rsver", "1")])), importSection([["l", "_"]]));
    const hash = syntheticHash("owner tag hash");
    const ledger = new FakeLedger(
      [entryFor.instance(consumer, externalExecutable(owner, "stable"), 150), entryFor.tag(owner, "stable", hash, 777), entryFor.codeWithBytes(hash, code, 700)],
      { latestLedger: 1_000_000 },
    );
    const result = await add(emptyLockfile("mainnet"), ledger, { id: consumer });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.reach).toEqual({ kind: "external", owner, tag: "stable", ownerEntry: { hash, lastModifiedLedger: 777 } });
    expect(result.entry.wasmHash).toBe(hash);
    expect(result.entry.codeLedgerHint).toBe(700);
    expect(result.entry.instanceLedgerHint).toBe(150);
    expect(result.entry.pinnedAt).toBe(1_000_000);
    expect(result.entry.interface.digest).toBe(snapshotFromWasm(code).digest);
  });
});
