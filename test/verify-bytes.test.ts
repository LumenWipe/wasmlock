import * as nodeCrypto from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { diffContract, type DiffReport } from "../src/diff.ts";
import { diffPending } from "../src/diff-pending.ts";
import { parseLockfile, validateLockfile, type Lockfile } from "../src/lockfile.ts";
import { addContract } from "../src/add.ts";
import * as spec from "../src/spec.ts";
import { planUpdate } from "../src/update.ts";
import { parseRules } from "../src/rules.ts";
import { codeEntryWithBytesXdr, entryFor, hashOfCode, hashVal, stored, syntheticContractId, u64Val, variantKey, wasmExecutable } from "./support/builders.ts";
import { runCli, scratch } from "./support/cli.ts";
import { FakeLedger } from "./support/fake.ts";
import { AQUARIUS_ROUTER, entriesOf, lockfileOf, realWasm, ROUTER_HASH, ROUTER_HASH_BEFORE, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";
import { customSection, fnEntry, importSection, metaBytes, metaEntry, module, specBytes, u32 } from "./support/wasm.ts";

const AGGREGATOR_OLD = "437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190";
const AGGREGATOR_NEW = "72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f";
const REASON = "the code the provider returned does not hash to the requested hash";
const fixtures = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const lockfileFixture = (name: string): Lockfile => parseLockfile(readFileSync(fixtures(`lockfile/${name}`), "utf8"));
const LEDGER = 65_694_716;

/** The ledger of the recorded upgrades with the code entry of `hash` replaced by one that serves `bytes` under it. */
function lyingLedger(hash: string, bytes: Uint8Array): FakeLedger {
  const entries = entriesOf("diff-upgrades.json").map((entry) =>
    entry.key === entryFor.code(hash).key ? entryFor.codeWithBytes(hash, bytes, entry.lastModifiedLedgerSeq, entry.liveUntilLedgerSeq) : entry,
  );
  return new FakeLedger(entries, { latestLedger: LEDGER });
}
const incomplete = (report: DiffReport): void => {
  expect(report.status).toBe("incomplete");
  expect(report.exitCode).toBe(3);
  expect(report.changes).toEqual([]);
  expect(report.reasons.join(" ")).toContain(REASON);
};

describe("the code bytes are verified against the hash they were requested under", () => {
  test("the real fixtures pass: every committed Wasm hashes to its name", () => {
    for (const hash of [ROUTER_HASH, ROUTER_HASH_BEFORE, AGGREGATOR_OLD, AGGREGATOR_NEW]) expect(hashOfCode(realWasm(hash))).toBe(hash);
  });

  test("diff: the old code served under the new hash is incomplete, never a diff", async () => {
    incomplete(await diffContract(lockfileFixture("diff-aquarius.json"), AQUARIUS_ROUTER, lyingLedger(ROUTER_HASH, realWasm(ROUTER_HASH_BEFORE))));
    incomplete(await diffContract(lockfileFixture("diff-soroswap.json"), SOROSWAP_AGGREGATOR, lyingLedger(AGGREGATOR_NEW, realWasm(AGGREGATOR_OLD))));
  });

  test("diff: the new code served under the old hash is incomplete (the contract runs the old hash, the pin is another)", async () => {
    const lockfile = lockfileFixture("diff-soroswap.json");
    const [pinned] = lockfile.contracts;
    if (pinned === undefined) throw new Error("no contract");
    const moved: Lockfile = { ...lockfile, contracts: [{ ...pinned, wasmHash: AGGREGATOR_NEW }] };
    const reverse = new FakeLedger([entryFor.instance(SOROSWAP_AGGREGATOR, wasmExecutable(AGGREGATOR_OLD)), entryFor.codeWithBytes(AGGREGATOR_OLD, realWasm(AGGREGATOR_NEW))]);
    incomplete(await diffContract(moved, SOROSWAP_AGGREGATOR, reverse));
  });

  test("diff: empty bytes and bytes one byte off are incomplete", async () => {
    const off = realWasm(ROUTER_HASH).slice();
    off[off.length - 1] = (off[off.length - 1] ?? 0) ^ 1;
    for (const bytes of [new Uint8Array(), off, realWasm(ROUTER_HASH).subarray(0, 100)]) {
      incomplete(await diffContract(lockfileFixture("diff-aquarius.json"), AQUARIUS_ROUTER, lyingLedger(ROUTER_HASH, bytes)));
    }
  });

  test("bytes under the wrong hash are not parsed: a valid module and an unparseable one give the same reason, and the parser never runs", async () => {
    const parse = spyOn(spec, "snapshotFromWasm");
    try {
      const valid = module(customSection("contractspecv0", specBytes([fnEntry("f", [["a", u32()]], [u32()])])), customSection("contractmetav0", metaBytes([metaEntry("rsver", "1")])), importSection([["l", "_"]]));
      for (const bytes of [valid, Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8])]) {
        const report = await diffContract(lockfileFixture("diff-aquarius.json"), AQUARIUS_ROUTER, lyingLedger(ROUTER_HASH, bytes));
        incomplete(report);
        expect(report.reasons.join(" ")).not.toContain("bad magic");
      }
      expect(parse).not.toHaveBeenCalled();
      const ok = await diffContract(lockfileFixture("diff-aquarius.json"), AQUARIUS_ROUTER, new FakeLedger(entriesOf("diff-upgrades.json"), { latestLedger: LEDGER }));
      expect(ok.status).toBe("changed");
      expect(parse).toHaveBeenCalledTimes(1);
    } finally {
      parse.mockRestore();
    }
  });

  test("the bytes are hashed once per code entry read: a run over 200 contracts hashes each entry once", async () => {
    const wasm = realWasm(ROUTER_HASH);
    const ids = Array.from({ length: 200 }, (_, index) => syntheticContractId(`bulk ${String(index)}`));
    const entries = [...ids.map((id) => entryFor.instance(id, wasmExecutable(ROUTER_HASH), 100, 70_000_000)), entryFor.codeWithBytes(ROUTER_HASH, wasm, 90, 70_000_000)];
    const real = nodeCrypto.createHash;
    const hashedCode: number[] = [];
    const hashing = spyOn(nodeCrypto, "createHash").mockImplementation((algorithm: string) => {
      const hash = real(algorithm);
      const update = hash.update.bind(hash);
      hash.update = ((data: nodeCrypto.BinaryLike): nodeCrypto.Hash => {
        if (typeof data !== "string") hashedCode.push(data.byteLength);
        return update(data);
      }) as typeof hash.update;
      return hash;
    });
    try {
      const pin = lockfileFixture("diff-aquarius.json").contracts[0];
      if (pin === undefined) throw new Error("no contract");
      const lockfile = validateLockfile(lockfileOf(ids.map((id) => ({ ...pin, id }))));
      const ledger = new FakeLedger(entries, { latestLedger: LEDGER });
      for (const id of ids) {
        const report = await diffContract(lockfile, id, ledger);
        expect([report.status, report.reasons]).toEqual(["changed", []]);
      }
      // Each of the 200 reads of the code entry hashes its bytes once, and nothing else hashes bytes.
      expect(hashedCode).toHaveLength(200);
      expect(hashedCode.every((length) => length === wasm.length)).toBe(true);
    } finally {
      hashing.mockRestore();
    }
  });

  test("diff --pending: a candidate whose bytes hash to another hash is incomplete", async () => {
    const id = syntheticContractId("pending liar");
    const rules = parseRules(
      JSON.stringify({ version: 1, rules: [{ name: "q", keys: [{ name: "At", key: "Q", type: "u64" }, { name: "Next", key: "N", type: "hash" }], candidate: "Next", fires: { key: "At", when: "nonzero" } }] }),
    );
    const base = lockfileFixture("diff-aquarius.json").contracts[0];
    if (base === undefined) throw new Error("no contract");
    const lockfile = lockfileOf([{ ...base, id, pending: ["q"] }]);
    const storage = [stored(variantKey("Q"), u64Val(5n)), stored(variantKey("N"), hashVal(ROUTER_HASH))];
    const parse = spyOn(spec, "snapshotFromWasm");
    try {
      for (const bytes of [realWasm(ROUTER_HASH_BEFORE), new Uint8Array()]) {
        const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(ROUTER_HASH_BEFORE), 100, 5_000_000, storage), entryFor.code(ROUTER_HASH_BEFORE), entryFor.codeWithBytes(ROUTER_HASH, bytes)], { closeTime: 100 });
        const outcome = await diffPending(lockfile, id, ledger, undefined, rules);
        if (outcome.kind !== "report") throw new Error("expected a report");
        incomplete(outcome.report);
      }
      expect(parse).not.toHaveBeenCalled();
    } finally {
      parse.mockRestore();
    }
  });

  test("add: bytes that hash to another hash are incomplete and no entry is made", async () => {
    const id = syntheticContractId("add liar");
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(ROUTER_HASH)), entryFor.codeWithBytes(ROUTER_HASH, realWasm(ROUTER_HASH_BEFORE))]);
    const result = await addContract(lockfileOf([]), ledger, { id, snapshot: true, force: false });
    expect(result.status).toBe("incomplete");
    expect(result.status === "incomplete" ? result.reasons.join(" ") : "").toContain(REASON);
  });

  test("update: the pin of a contract whose code does not hash to its hash is not rewritten", async () => {
    const lockfile = lockfileFixture("diff-aquarius.json");
    const { lockfile: next, report } = await planUpdate(lockfile, undefined, lyingLedger(ROUTER_HASH, realWasm(ROUTER_HASH_BEFORE)), false);
    expect(report.exitCode).toBe(3);
    expect(report.contracts[0]?.outcome).toBe("not-updated");
    expect(report.contracts[0]?.reasons.join(" ")).toContain(REASON);
    expect(next).toEqual(lockfile);
  });
});

describe("the same, through the CLI against a provider that lies", () => {
  let dir: string;
  let server: ReplayServer;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "wasmlock-lie-"));
    const source = JSON.parse(readFileSync(fixtures("rpc/diff-upgrades.json"), "utf8")) as { exchanges: { request: { method: string }; response: { result: { entries?: { key: string; xdr: string }[] } } }[] };
    const key = entryFor.code(AGGREGATOR_NEW).key;
    for (const exchange of source.exchanges) {
      for (const entry of exchange.response.result.entries ?? []) {
        if (entry.key === key) entry.xdr = codeEntryWithBytesXdr(AGGREGATOR_NEW, realWasm(AGGREGATOR_OLD));
      }
    }
    writeFileSync(join(dir, "lying.json"), JSON.stringify(source));
    server = await startReplayServer([join(dir, "lying.json"), fixtures("rpc/upgrade-events.json")]);
  });
  afterAll(async () => {
    await server.close();
  });

  test("diff exits 3 with the reason", async () => {
    const { dir: work, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const result = await runCli(["diff", SOROSWAP_AGGREGATOR, "--rpc", server.url], work);
      expect(result.code).toBe(3);
      expect(result.out + result.err).toContain(REASON);
    } finally {
      dispose();
    }
  }, 60_000);

  test("update exits 3, writes nothing and leaves the lockfile byte-identical", async () => {
    const { dir: work, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const result = await runCli(["update", "--rpc", server.url], work);
      expect(result.code).toBe(3);
      expect(readFileSync(join(work, "wasmlock.json"), "utf8")).toBe(readFileSync(fixtures("lockfile/diff-soroswap.json"), "utf8"));
      expect(existsSync(join(work, "wasmlock-report"))).toBe(false);
      expect(readdirSync(work)).toEqual(["wasmlock.json"]);
      expect(result.out + result.err).toContain(REASON);
    } finally {
      dispose();
    }
  }, 60_000);

  test("add exits 3 and writes nothing", async () => {
    const { dir: work, dispose } = scratch();
    try {
      const result = await runCli(["add", SOROSWAP_AGGREGATOR, "--network", "mainnet", "--rpc", server.url], work);
      expect(result.code).toBe(3);
      expect(readdirSync(work)).toEqual([]);
      expect(result.out + result.err).toContain(REASON);
    } finally {
      dispose();
    }
  }, 60_000);
});
