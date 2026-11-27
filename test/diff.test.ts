import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { NetworkMismatchError } from "../src/check.ts";
import { ConfigError } from "../src/config.ts";
import { diffContract, SCOPE_STATEMENT, type DiffReport } from "../src/diff.ts";
import { UsesError } from "../src/interface-diff.ts";
import { parseLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { MAX_WASM_BYTES } from "../src/wasm.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { RpcError, type RawLedgerEntry } from "../src/rpc.ts";
import { entryFor, hashOfCode, stellarAssetExecutable, syntheticContractId, syntheticHash, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { AQUARIUS_ROUTER, entriesOf, lockfileOf, pin, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";
import { customSection, fnEntry, importSection, metaBytes, metaEntry, module, specBytes, structEntry, u32, udt } from "./support/wasm.ts";

const lockfileFixture = (name: string): Lockfile => parseLockfile(readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8"));
const upgrades = entriesOf("diff-upgrades.json");
const LEDGER = 65_694_716;

function realLedger(): FakeLedger {
  return new FakeLedger(upgrades, { latestLedger: LEDGER });
}

async function failure(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}

const names = (report: DiffReport, change: string, area?: string): string[] =>
  report.changes.filter((c) => c.change === change && (area === undefined || c.area === area)).map((c) => (c.member === undefined ? c.name : `${c.name}.${c.member}`));

describe("real upgrade: Aquarius router (75 functions to 78)", () => {
  const lockfile = lockfileFixture("diff-aquarius.json");

  test("uses undeclared: three functions added, three codes added, ten types shaken out, nothing breaking", async () => {
    const report = await diffContract(lockfile, AQUARIUS_ROUTER, realLedger());
    expect(report.status).toBe("changed");
    expect(report.exitCode).toBe(0);
    expect(report.uses).toEqual({ declared: false, functions: null, source: "undeclared" });
    expect(lockfile.contracts[0]?.interface.snapshot?.functions).toHaveLength(75);
    expect(names(report, "added", "function")).toEqual(["get_reward_token", "get_reward_token_count", "swap_split"]);
    const swapSplit = report.changes.find((c) => c.name === "swap_split");
    expect(swapSplit?.message).toContain(
      "swap_split(user: address, stages: Vec<Vec<(Vec<(Vec<address>,BytesN<32>,address)>,u32)>>, token_in: address, token_out: address, in_amount: u128, out_min: u128) -> u128",
    );
    expect(report.changes.find((c) => c.name === "get_reward_token")?.message).toContain("get_reward_token(tokens: Vec<address>) -> Option<(u32,bool,u256)>");
    expect(report.changes.find((c) => c.name === "get_reward_token_count")?.message).toContain("get_reward_token_count() -> u32");
    expect(names(report, "code-added", "error")).toEqual([
      "LiquidityPoolRouterError.SwapSplitEndMismatch",
      "LiquidityPoolRouterError.SwapSplitInvalidShares",
      "LiquidityPoolRouterError.SwapSplitPlanTooLarge",
    ]);
    const added = report.changes.filter((c) => c.area === "error").map((c) => (c.new as { name: string; value: number }).value);
    expect(added.sort()).toEqual([327, 328, 329]);
    expect(report.changes.some((c) => c.change === "removed" && c.area === "function")).toBe(false);
    expect(report.changes.some((c) => c.area === "function" && c.change === "changed")).toBe(false);
    expect(report.changes.some((c) => c.area === "event")).toBe(false);
    expect(report.unreferencedRemovals.map((r) => `${r.name}:${r.kind}`)).toEqual([
      "GlobalRewardsConfig:struct",
      "LiquidityPoolData:struct",
      "LiquidityPoolRewardInfo:struct",
      "LiquidityPoolType:enum",
      "MathError:error",
      "PoolRewardConfig:struct",
      "PoolRewardData:struct",
      "RewardsError:error",
      "UserRewardData:struct",
      "WASMDataKey:union",
    ]);
    expect(report.counts.breaking + report.counts["potentially-breaking"]).toBe(0);
    expect(report.scope).toBe(SCOPE_STATEMENT);
  });

  test("meta: rssdkver 25.3.0 to 29.0.1 is flagged notable", async () => {
    const report = await diffContract(lockfile, AQUARIUS_ROUTER, realLedger());
    const sdk = report.changes.find((c) => c.area === "meta" && c.name === "rssdkver");
    expect(sdk?.notable).toBe(true);
    expect(String(sdk?.old)).toStartWith("25.3.0");
    expect(String(sdk?.new)).toStartWith("29.0.1");
  });

  test("host imports are compared by name and informational", async () => {
    const report = await diffContract(lockfile, AQUARIUS_ROUTER, realLedger());
    const imports = report.changes.filter((c) => c.area === "import");
    expect(imports.length).toBeGreaterThan(0);
    expect(imports.every((c) => c.classification === "informational")).toBe(true);
    expect(imports.some((c) => c.change === "added")).toBe(true);
    expect(imports.some((c) => c.change === "removed")).toBe(true);
  });

  test("uses swap_chained: the same non-breaking result", async () => {
    const report = await diffContract(lockfile, AQUARIUS_ROUTER, realLedger(), ["swap_chained"]);
    expect(report.exitCode).toBe(0);
    expect(report.uses.source).toBe("flag");
    expect(report.counts.breaking + report.counts["potentially-breaking"]).toBe(0);
  });

  test("a function the router does not have is a usage error that names it", async () => {
    const ledger = realLedger();
    const error = await failure(diffContract(lockfile, AQUARIUS_ROUTER, ledger, ["swap_exact_in"]));
    expect(error).toBeInstanceOf(UsesError);
    expect((error as Error).message).toContain("swap_exact_in");
    expect(ledger.calls).toHaveLength(0);
  });
});

describe("real upgrade: Soroswap aggregator (13 functions both, swap_exact_out changed)", () => {
  const lockfile = lockfileFixture("diff-soroswap.json");
  const run = (uses?: readonly string[]): Promise<DiffReport> => diffContract(lockfile, SOROSWAP_AGGREGATOR, realLedger(), uses);

  test("what changed: types, union case, error code and the Surplus event", async () => {
    const report = await run();
    expect(lockfile.contracts[0]?.interface.snapshot?.functions).toHaveLength(13);
    expect(names(report, "added", "type")).toEqual(["CurveHop", "RouteOut"]);
    expect(names(report, "case-added", "type")).toEqual(["Hop.Curve"]);
    expect(report.changes.find((c) => c.name === "Hop")?.message).toContain("Curve(CurveHop)");
    expect(names(report, "code-added", "error")).toEqual(["AggregatorError.ExcessiveInput"]);
    expect((report.changes.find((c) => c.change === "code-added")?.new as { value: number }).value).toBe(13);
    const surplus = report.changes.find((c) => c.area === "event");
    expect(surplus?.name).toBe("Surplus");
    expect(surplus?.change).toBe("added");
    expect(surplus?.classification).toBe("informational");
    expect(surplus?.new).toMatchObject({
      prefixTopics: ["surplus"],
      dataFormat: "map",
      params: [
        { name: "token", type: "address", location: "topic" },
        { name: "amount", type: "i128", location: "data" },
      ],
    });
    expect(report.unreferencedRemovals).toEqual([]);
    const changed = report.changes.filter((c) => c.area === "function");
    expect(changed.map((c) => c.name)).toEqual(["swap_exact_out"]);
    expect(changed[0]?.message).toContain("argument routes type Vec<Route> -> Vec<RouteOut>");
  });

  test("uses undeclared: potentially breaking, exit 1", async () => {
    const report = await run();
    expect(report.exitCode).toBe(1);
    expect(report.changes.find((c) => c.name === "swap_exact_out")?.classification).toBe("potentially-breaking");
  });

  test("uses swap_exact_out: breaking, exit 1", async () => {
    const report = await run(["swap_exact_out"]);
    expect(report.exitCode).toBe(1);
    expect(report.changes.find((c) => c.name === "swap_exact_out")?.classification).toBe("breaking");
  });

  test("uses swap_exact_in: the changed function is non-breaking, and Hop is reachable from it so the new case may break matchers", async () => {
    const report = await run(["swap_exact_in"]);
    expect(report.exitCode).toBe(0);
    expect(report.changes.find((c) => c.name === "swap_exact_out")?.classification).toBe("non-breaking");
    const hop = report.changes.find((c) => c.name === "Hop");
    expect(hop?.classification).toBe("may-break-matchers");
    expect(report.counts["may-break-matchers"]).toBe(1);
  });

  test("the lockfile's own uses is read, and --uses replaces it", async () => {
    const declared: Lockfile = { ...lockfile, contracts: lockfile.contracts.map((c) => ({ ...c, uses: ["swap_exact_in"] })) };
    expect((await diffContract(declared, SOROSWAP_AGGREGATOR, realLedger())).uses).toEqual({ declared: true, functions: ["swap_exact_in"], source: "lockfile" });
    const overridden = await diffContract(declared, SOROSWAP_AGGREGATOR, realLedger(), ["swap_exact_out"]);
    expect(overridden.uses.source).toBe("flag");
    expect(overridden.exitCode).toBe(1);
  });
});

/** SYNTHETIC cases: modules and ledgers built in the test. */
describe("synthetic contracts", () => {
  const id = syntheticContractId("diff-target");
  const spec = (...entries: Parameters<typeof specBytes>[0]): number[] => customSection("contractspecv0", specBytes(entries));
  const wasmV1 = module(spec(fnEntry("f", [["a", u32()]], [u32()]), structEntry("S", [["x", u32()]])), customSection("contractmetav0", metaBytes([metaEntry("rsver", "1")])), importSection([["l", "_"]]));

  function pinned(wasm: Uint8Array, hash: string, extra: Partial<ContractEntry> = {}): Lockfile {
    const live = snapshotFromWasm(wasm);
    return lockfileOf([pin(id, hash, { interface: { digest: live.digest, snapshot: live.snapshot }, meta: live.meta, imports: live.imports, ...extra })]);
  }
  /** The live contract runs `code`, whose hash is its SHA-256 (the tool checks it); `hash` only names a missing entry. */
  function ledger(hash: string, code: Uint8Array | null, extra: readonly RawLedgerEntry[] = []): FakeLedger {
    const live = code === null ? hash : hashOfCode(code);
    return new FakeLedger([entryFor.instance(id, wasmExecutable(live)), ...(code === null ? [] : [entryFor.codeWithBytes(live, code)]), ...extra]);
  }
  const OLD = syntheticHash("old");
  const NEW = syntheticHash("new");
  const SAME = hashOfCode(wasmV1);

  test("identical code on both sides: nothing changed and nothing breaking", async () => {
    const report = await diffContract(pinned(wasmV1, SAME), id, ledger(SAME, wasmV1));
    expect(report.status).toBe("unchanged");
    expect(report.changes).toEqual([]);
    expect(report.exitCode).toBe(0);
    expect(report.notes.join(" ")).toContain("code is unchanged");
  });
  test("a new hash with an identical interface: changed, no findings, and the report says the code can still differ", async () => {
    const report = await diffContract(pinned(wasmV1, OLD), id, ledger(NEW, wasmV1));
    expect(report.status).toBe("changed");
    expect(report.changes).toEqual([]);
    expect(report.exitCode).toBe(0);
    expect(report.notes.join(" ")).toContain("code itself can still differ");
  });
  test("unchanged hash needs no snapshot: a digest-only pin whose code did not move is exit 0", async () => {
    const lockfile = lockfileOf([pin(id, SAME)]);
    const report = await diffContract(lockfile, id, ledger(SAME, wasmV1));
    expect(report.status).toBe("unchanged");
    expect(report.exitCode).toBe(0);
  });
  test("a digest-only pin whose code moved: pinned side unavailable, exit 3", async () => {
    const report = await diffContract(lockfileOf([pin(id, OLD)]), id, ledger(NEW, wasmV1));
    expect(report.status).toBe("incomplete");
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("pinned side unavailable");
  });
  test("a live module with no contractspecv0 is incomplete, never no changes", async () => {
    const noSpec = module(customSection("contractmetav0", metaBytes([metaEntry("a", "b")])));
    const report = await diffContract(pinned(wasmV1, OLD), id, ledger(NEW, noSpec));
    expect(report.status).toBe("incomplete");
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("no contractspecv0");
    expect(report.changes).toEqual([]);
  });
  test("unparseable, oversized and undecodable code are incomplete with the reason", async () => {
    const cases: [Uint8Array, RegExp][] = [
      [Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), /bad magic/],
      [new Uint8Array(MAX_WASM_BYTES + 1), /byte limit/],
      [module(customSection("contractspecv0", [1, 2, 3])), /contractspecv0 does not decode/],
      [module(spec(fnEntry("f", [["a", udt("u32")]], []))), /not a usable type name/],
    ];
    for (const [code, pattern] of cases) {
      const report = await diffContract(pinned(wasmV1, OLD), id, ledger(NEW, code));
      expect(report.exitCode).toBe(3);
      expect(report.reasons.join(" ")).toMatch(pattern);
      expect(report.reasons.join(" ")).toContain("the live code cannot be read");
    }
  });
  test("a code entry that is missing, archived or unreadable is incomplete", async () => {
    expect((await diffContract(pinned(wasmV1, OLD), id, ledger(NEW, null))).reasons.join(" ")).toContain("does not exist on the ledger");
    const archived = new FakeLedger([entryFor.instance(id, wasmExecutable(SAME)), entryFor.codeWithBytes(SAME, wasmV1, 90, 10)], { latestLedger: 1_000 });
    expect((await diffContract(pinned(wasmV1, OLD), id, archived)).reasons.join(" ")).toContain("archived");
    const failing = new FakeLedger([], { failEntriesCall: new Map([[0, new RpcError("timeout", "slow")]]) });
    const report = await diffContract(pinned(wasmV1, OLD), id, failing);
    expect(report.exitCode).toBe(3);
  });
  test("a contract that is no longer Wasm has no code to diff", async () => {
    const sac = new FakeLedger([entryFor.instance(id, stellarAssetExecutable())]);
    const report = await diffContract(pinned(wasmV1, OLD), id, sac);
    expect(report.exitCode).toBe(3);
    expect(report.reasons.join(" ")).toContain("no longer runs Wasm");
  });
  test("a breaking change in a used function exits 1, with synthetic code", async () => {
    const wasmV2 = module(spec(fnEntry("f", [["a", u32()], ["b", u32()]], [u32()]), structEntry("S", [["x", u32()]])));
    const report = await diffContract(pinned(wasmV1, OLD, { uses: ["f"] }), id, ledger(NEW, wasmV2));
    expect(report.exitCode).toBe(1);
    expect(report.counts.breaking).toBe(1);
  });
  test("recorded meta and imports absent from the pin are noted, not compared", async () => {
    const lockfile = pinned(wasmV1, OLD);
    const bare: Lockfile = { ...lockfile, contracts: lockfile.contracts.map((c) => pin(c.id, c.wasmHash, { interface: c.interface })) };
    const report = await diffContract(bare, id, ledger(NEW, wasmV1));
    expect(report.notes.join(" ")).toContain("no meta");
    expect(report.notes.join(" ")).toContain("no host imports");
  });
  test("a contract the lockfile does not hold is a configuration error", async () => {
    expect(await failure(diffContract(pinned(wasmV1, OLD), syntheticContractId("other"), ledger(OLD, wasmV1)))).toBeInstanceOf(ConfigError);
  });
  test("an endpoint on another network is refused", async () => {
    const wrong = new FakeLedger([], { passphrase: "Test SDF Network ; September 2015" });
    expect(await failure(diffContract(pinned(wasmV1, OLD), id, wrong))).toBeInstanceOf(NetworkMismatchError);
  });
  test("an unreachable network is incomplete", async () => {
    const down = new FakeLedger([], { failNetwork: new RpcError("network", "down") });
    const report = await diffContract(pinned(wasmV1, OLD), id, down);
    expect(report.exitCode).toBe(3);
  });
  test("a code entry that holds another hash than its key is incomplete", async () => {
    const liar = new FakeLedger([
      entryFor.instance(id, wasmExecutable(NEW)),
      { ...entryFor.codeWithBytes(NEW, wasmV1), xdr: entryFor.codeWithBytes(OLD, wasmV1).xdr },
    ]);
    expect((await diffContract(pinned(wasmV1, OLD), id, liar)).reasons.join(" ")).toContain("another hash");
  });
});
