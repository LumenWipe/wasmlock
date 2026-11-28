import { describe, expect, test } from "bun:test";
import { xdr } from "@stellar/stellar-sdk/base";
import { checkLockfile, formatReport, NetworkMismatchError, type CheckReport, type ContractResult } from "../src/check.ts";
import { instanceKey, tagKey } from "../src/ledger.ts";
import { LockfileError, parseLockfile, serializeLockfile } from "../src/lockfile.ts";
import { NETWORK_PASSPHRASES } from "../src/network.ts";
import { createRpcTransport, RpcError, type FetchLike, type RawLedgerEntry } from "../src/rpc.ts";
import { entryFor, externalExecutable, rawEntry, syntheticContractId, syntheticHash, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import {
  AGGREGATOR_HASH,
  AQUARIUS_ROUTER,
  entriesOf,
  lockfileOf,
  pin,
  ROUTER_HASH,
  ROUTER_HASH_BEFORE,
  SOROSWAP_AGGREGATOR,
  USDC_SAC,
} from "./support/fixtures.ts";

const MAINNET_LEDGER = 65_694_716;
const recorded = entriesOf("mainnet.json");

function mainnet(extra: readonly RawLedgerEntry[] = [], options: ConstructorParameters<typeof FakeLedger>[1] = {}): FakeLedger {
  return new FakeLedger([...recorded, ...extra], { latestLedger: MAINNET_LEDGER, ...options });
}

function only(report: CheckReport): ContractResult {
  const [first] = report.contracts;
  if (report.contracts.length !== 1 || first === undefined) throw new Error("expected one contract");
  return first;
}

describe("recorded mainnet entries", () => {
  test("pins that match the ledger are clean, in one call", async () => {
    const ledger = mainnet();
    const report = await checkLockfile(
      lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH), pin(SOROSWAP_AGGREGATOR, AGGREGATOR_HASH)]),
      ledger,
    );
    expect(report.contracts.map((c) => c.status)).toEqual(["clean", "clean"]);
    expect(report.exitCode).toBe(0);
    expect(report.ledger).toBe(MAINNET_LEDGER);
    expect(ledger.calls).toHaveLength(1);
    const router = report.contracts.find((c) => c.id === AQUARIUS_ROUTER);
    expect(router?.entries.instance).toEqual({ lastModifiedLedgerSeq: 65_675_330, liveUntilLedgerSeq: 68_478_105 });
    expect(router?.entries.code).toEqual({ lastModifiedLedgerSeq: 65_526_037, liveUntilLedgerSeq: 68_636_450 });
  });

  test("drift by hash reports the old and the new hash", async () => {
    const ledger = mainnet();
    const report = await checkLockfile(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH_BEFORE)]), ledger);
    const result = only(report);
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "wasmHash", old: ROUTER_HASH_BEFORE, new: ROUTER_HASH }]);
    expect(report.exitCode).toBe(1);
    expect(ledger.calls).toHaveLength(2);
  });

  test("a Stellar Asset Contract pinned as Wasm is drift by reach change", async () => {
    const result = only(await checkLockfile(lockfileOf([pin(USDC_SAC, ROUTER_HASH)]), mainnet()));
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "reach.kind", old: "wasm", new: "stellar-asset" }]);
    expect(result.live).toEqual({ reach: { kind: "stellar-asset" }, wasmHash: null });
  });

  test("a Wasm contract pinned as external is drift by reach change", async () => {
    const owner = syntheticContractId("owner");
    const contract = pin(AQUARIUS_ROUTER, ROUTER_HASH, {
      reach: { kind: "external", owner, tag: "t", ownerEntry: { hash: ROUTER_HASH, lastModifiedLedger: 1 } },
    });
    const result = only(await checkLockfile(lockfileOf([contract]), mainnet()));
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "reach.kind", old: "external", new: "wasm" }]);
  });
});

describe("external references (synthetic)", () => {
  const consumer = syntheticContractId("consumer");
  const owner = syntheticContractId("owner");
  const otherOwner = syntheticContractId("other owner");
  const hash = syntheticHash("a");
  const hash2 = syntheticHash("b");
  const external = (o = owner, tag = "tag-1", h = hash) =>
    pin(consumer, h, { reach: { kind: "external", owner: o, tag, ownerEntry: { hash: h, lastModifiedLedger: 1 } } });
  const world = (liveOwner = owner, liveTag = "tag-1", tagHash = hash): FakeLedger =>
    new FakeLedger([
      entryFor.instance(consumer, externalExecutable(liveOwner, liveTag)),
      entryFor.tag(liveOwner, liveTag, tagHash),
      entryFor.code(hash),
      entryFor.code(hash2),
    ]);

  test("clean when owner, tag and the tag entry's hash all hold, in one call", async () => {
    const ledger = world();
    const result = only(await checkLockfile(lockfileOf([external()]), ledger));
    expect(result.status).toBe("clean");
    expect(result.entries.ownerEntry).not.toBeNull();
    expect(ledger.calls).toHaveLength(1);
  });

  test("drift when the owner's tag entry is repointed to another hash", async () => {
    const result = only(await checkLockfile(lockfileOf([external()]), world(owner, "tag-1", hash2)));
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "wasmHash", old: hash, new: hash2 }]);
  });

  test("drift when the owner changed", async () => {
    const result = only(await checkLockfile(lockfileOf([external()]), world(otherOwner)));
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "reach.owner", old: owner, new: otherOwner }]);
  });

  test("drift when the tag changed", async () => {
    const result = only(await checkLockfile(lockfileOf([external()]), world(owner, "tag-2")));
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "reach.tag", old: "tag-1", new: "tag-2" }]);
  });

  test("drift when the owner changed even if its tag entry cannot be read", async () => {
    const ledger = new FakeLedger([entryFor.instance(consumer, externalExecutable(otherOwner, "tag-1")), entryFor.code(hash)]);
    const result = only(await checkLockfile(lockfileOf([external()]), ledger));
    expect(result.status).toBe("drift");
    expect(result.live?.wasmHash).toBeNull();
  });

  test("incomplete when owner and tag hold but the tag entry is gone", async () => {
    const ledger = new FakeLedger([entryFor.instance(consumer, externalExecutable(owner, "tag-1")), entryFor.code(hash)]);
    const result = only(await checkLockfile(lockfileOf([external()]), ledger));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join()).toContain("tag entry does not exist");
  });

  test("incomplete when the tag entry expired", async () => {
    const expired = rawEntry(tagKey(owner, "tag-1"), entryFor.tag(owner, "tag-1", hash).xdr, 5, 500);
    const ledger = new FakeLedger(
      [entryFor.instance(consumer, externalExecutable(owner, "tag-1")), expired, entryFor.code(hash)],
      { latestLedger: 1000 },
    );
    const result = only(await checkLockfile(lockfileOf([external()]), ledger));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join()).toContain("expired at ledger 500");
  });

  test("a Wasm pin whose contract became an external reference is drift by reach change", async () => {
    const result = only(await checkLockfile(lockfileOf([pin(consumer, hash)]), world()));
    expect(result.status).toBe("drift");
    expect(result.changes.map((c) => c.field)).toEqual(["reach.kind"]);
    expect(result.live?.reach).toEqual({ kind: "external", owner, tag: "tag-1" });
  });

  test("the recorded synthetic fixture decodes and checks clean", async () => {
    const fixture = entriesOf("synthetic-external.json");
    const c = syntheticContractId("external consumer");
    const o = syntheticContractId("external owner");
    const h = syntheticHash("owner tag");
    const contract = pin(c, h, { reach: { kind: "external", owner: o, tag: "synthetic-tag", ownerEntry: { hash: h, lastModifiedLedger: 1 } } });
    const result = only(await checkLockfile(lockfileOf([contract]), new FakeLedger(fixture, { latestLedger: 65_100_000 })));
    expect(result.status).toBe("clean");
    expect(fixture.map((e) => e.key)).toContain(instanceKey(c));
  });
});

describe("incomplete", () => {
  const id = syntheticContractId("subject");
  const hash = syntheticHash("subject");
  const subject = (): ReturnType<typeof lockfileOf> => lockfileOf([pin(id, hash)]);

  test("a contract that no longer exists is incomplete, never clean", async () => {
    const result = only(await checkLockfile(subject(), new FakeLedger([])));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join()).toContain("contract instance does not exist");
  });

  test("an expired instance is incomplete", async () => {
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 5, 500), entryFor.code(hash)], { latestLedger: 501 });
    const result = only(await checkLockfile(subject(), ledger));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join()).toContain("expired at ledger 500");
  });

  test("an instance live until exactly the latest ledger is still live", async () => {
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 5, 500), entryFor.code(hash, 5, 500)], { latestLedger: 500 });
    expect(only(await checkLockfile(subject(), ledger)).status).toBe("clean");
  });

  test("a missing or expired code entry for a matching hash is incomplete", async () => {
    const missing = only(await checkLockfile(subject(), new FakeLedger([entryFor.instance(id, wasmExecutable(hash))])));
    expect(missing.status).toBe("incomplete");
    expect(missing.reasons.join()).toContain("code entry does not exist");
    const expiredLedger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash)), entryFor.code(hash, 5, 10)], { latestLedger: 11 });
    const expired = only(await checkLockfile(subject(), expiredLedger));
    expect(expired.status).toBe("incomplete");
    expect(expired.reasons.join()).toContain("archived");
  });

  test("drift is still drift when the new code entry is not readable", async () => {
    const other = syntheticHash("other");
    const result = only(await checkLockfile(subject(), new FakeLedger([entryFor.instance(id, wasmExecutable(other))])));
    expect(result.status).toBe("drift");
  });

  test("an executable arm that is not understood is incomplete", async () => {
    const account = xdr.ScAddress.scAddressTypeAccount(xdr.PublicKey.publicKeyTypeEd25519(Buffer.alloc(32, 1)));
    const executable = xdr.ContractExecutable.contractExecutableExternalRef(
      new xdr.ContractExecutableExternalRef({ executableOwner: account, tag: "t" }),
    );
    const result = only(await checkLockfile(subject(), new FakeLedger([entryFor.instance(id, executable)])));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join()).toContain("not understood");
  });

  test("an instance entry that is not valid XDR is incomplete", async () => {
    const ledger = new FakeLedger([rawEntry(instanceKey(id), "AAAA", 1, 5_000_000)]);
    const result = only(await checkLockfile(subject(), ledger));
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join()).toContain("malformed");
  });

  test("a code entry that holds another hash than its key is incomplete", async () => {
    const wrong = rawEntry(entryFor.code(hash).key, entryFor.code(syntheticHash("liar")).xdr, 1, 5_000_000);
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash)), wrong]);
    const result = only(await checkLockfile(subject(), ledger));
    expect(result.status).toBe("incomplete");
  });

  test("an entry without a TTL is incomplete", async () => {
    const noTtl: RawLedgerEntry = { key: instanceKey(id), xdr: entryFor.instance(id, wasmExecutable(hash)).xdr, lastModifiedLedgerSeq: 1 };
    const result = only(await checkLockfile(subject(), new FakeLedger([noTtl, entryFor.code(hash)])));
    expect(result.status).toBe("incomplete");
  });

  test("a failed call makes only the contracts in it incomplete", async () => {
    const a = syntheticContractId("a");
    const b = syntheticContractId("b");
    const ids = [a, b].sort();
    const ledger = new FakeLedger(
      [entryFor.instance(a, wasmExecutable(hash)), entryFor.instance(b, wasmExecutable(hash)), entryFor.code(hash)],
      { failEntriesCall: new Map([[0, new RpcError("server-error", "boom")]]) },
    );
    const report = await checkLockfile(lockfileOf(ids.map((x) => pin(x, hash))), ledger);
    expect(report.contracts.every((c) => c.status === "incomplete")).toBe(true);
    expect(report.exitCode).toBe(3);
    expect(report.ledger).toBeNull();
  });
});

describe("failures of the real transport map to incomplete", () => {
  const id = syntheticContractId("subject");
  const hash = syntheticHash("subject");

  function over(entriesStep: () => Response | Error): ReturnType<typeof createRpcTransport> {
    const fetchImpl: FetchLike = (_url, init) => {
      const body = JSON.parse(init.body as string) as { id: number; method: string };
      if (body.method === "getNetwork") {
        return Promise.resolve(new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { passphrase: NETWORK_PASSPHRASES.mainnet } })));
      }
      const step = entriesStep();
      return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
    };
    return createRpcTransport({ url: "https://rpc.example", fetch: fetchImpl, sleep: () => Promise.resolve(), timeoutMs: 20 });
  }

  const cases: readonly [string, () => Response | Error, string][] = [
    ["timeout", () => Object.assign(new Error("t"), { name: "TimeoutError" }), "timeout"],
    ["429 after the retry", () => new Response("", { status: 429 }), "rate-limited"],
    ["5xx", () => new Response("", { status: 502 }), "server-error"],
    ["malformed response", () => new Response("<html>"), "malformed"],
    ["a JSON-RPC error", () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: 1, message: "x" } })), "rpc-error"],
  ];
  for (const [name, step, kind] of cases) {
    test(name, async () => {
      const report = await checkLockfile(lockfileOf([pin(id, hash)]), over(step));
      const result = only(report);
      expect(result.status).toBe("incomplete");
      expect(result.reasons.join()).toContain(kind);
      expect(report.exitCode).toBe(3);
    });
  }

  test("a provider that cannot confirm the network makes everything incomplete", async () => {
    const ledger = new FakeLedger([], { failNetwork: new RpcError("timeout", "no answer") });
    const report = await checkLockfile(lockfileOf([pin(id, hash)]), ledger);
    expect(only(report).status).toBe("incomplete");
    expect(ledger.calls).toHaveLength(0);
  });
});

describe("network passphrase", () => {
  test("a mismatch is a NetworkMismatchError and nothing is read", async () => {
    const ledger = new FakeLedger([], { passphrase: NETWORK_PASSPHRASES.testnet });
    let caught: unknown;
    try {
      await checkLockfile(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH)]), ledger);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(NetworkMismatchError);
    expect(ledger.calls).toHaveLength(0);
  });

  test("testnet lockfile against a testnet endpoint passes the check", async () => {
    const ledger = new FakeLedger([], { passphrase: NETWORK_PASSPHRASES.testnet });
    const report = await checkLockfile(lockfileOf([], "testnet"), ledger);
    expect(report.network).toBe("testnet");
  });
});

describe("batching", () => {
  const hash = syntheticHash("shared");
  const many = (n: number): { ledger: FakeLedger; lockfile: ReturnType<typeof lockfileOf> } => {
    const ids = Array.from({ length: n }, (_, i) => syntheticContractId(`bulk ${String(i)}`));
    return {
      ledger: new FakeLedger([...ids.map((id) => entryFor.instance(id, wasmExecutable(hash))), entryFor.code(hash)]),
      lockfile: lockfileOf(ids.map((id) => pin(id, hash))),
    };
  };

  test("199 contracts and a shared code entry fit one call (200 keys)", async () => {
    const { ledger, lockfile } = many(199);
    const report = await checkLockfile(lockfile, ledger);
    expect(ledger.calls).toHaveLength(1);
    expect(ledger.calls[0]).toHaveLength(200);
    expect(report.summary.clean).toBe(199);
  });

  test("200 contracts and a shared code entry (201 keys) take two calls", async () => {
    const { ledger, lockfile } = many(200);
    const report = await checkLockfile(lockfile, ledger);
    expect(ledger.calls.map((c) => c.length)).toEqual([200, 1]);
    expect(report.summary.clean).toBe(200);
  });

  test("never one call per contract", async () => {
    const { ledger, lockfile } = many(450);
    await checkLockfile(lockfile, ledger);
    expect(ledger.calls).toHaveLength(3);
  });
});

describe("report", () => {
  test("drift is listed first in text, with old and new values and a summary", async () => {
    const report = await checkLockfile(
      lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH_BEFORE), pin(SOROSWAP_AGGREGATOR, AGGREGATOR_HASH), pin(syntheticContractId("gone"), syntheticHash("gone"))]),
      mainnet(),
    );
    const text = formatReport(report);
    const lines = text.split("\n");
    expect(lines[0]?.startsWith("drift  ")).toBe(true);
    expect(text).toContain(`wasmHash: ${ROUTER_HASH_BEFORE} -> ${ROUTER_HASH}`);
    expect(text.indexOf("drift  ")).toBeLessThan(text.indexOf("incomplete  "));
    expect(text.indexOf("incomplete  ")).toBeLessThan(text.indexOf("clean  "));
    expect(text).toContain("3 contract(s) on mainnet: 1 clean, 1 drift, 1 incomplete, 0 pending (ledger 65694716)");
    expect(report.exitCode).toBe(1);
  });

  test("the JSON carries every contract with its status, values, ledger and a summary", async () => {
    const report = await checkLockfile(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH_BEFORE), pin(SOROSWAP_AGGREGATOR, AGGREGATOR_HASH)]), mainnet());
    const json = JSON.parse(JSON.stringify(report)) as Record<string, unknown>;
    expect(Object.keys(json).sort()).toEqual(["contracts", "exitCode", "ledger", "network", "summary", "version"]);
    expect(json["summary"]).toEqual({ total: 2, clean: 1, drift: 1, pending: 0, incomplete: 0 });
    expect(json["ledger"]).toBe(MAINNET_LEDGER);
    const drift = (json["contracts"] as Record<string, unknown>[]).find((c) => c["status"] === "drift");
    expect(drift).toEqual({
      id: AQUARIUS_ROUTER,
      label: null,
      status: "drift",
      archived: false,
      pinned: { reach: { kind: "wasm" }, wasmHash: ROUTER_HASH_BEFORE },
      live: { reach: { kind: "wasm" }, wasmHash: ROUTER_HASH },
      changes: [{ field: "wasmHash", old: ROUTER_HASH_BEFORE, new: ROUTER_HASH }],
      reasons: [],
      entries: {
        instance: { lastModifiedLedgerSeq: 65_675_330, liveUntilLedgerSeq: 68_478_105 },
        code: { lastModifiedLedgerSeq: 65_526_037, liveUntilLedgerSeq: 68_636_450 },
        ownerEntry: null,
      },
    });
  });

  test("an empty lockfile checks clean with nothing read", async () => {
    const ledger = mainnet();
    const report = await checkLockfile(lockfileOf([]), ledger);
    expect(report.exitCode).toBe(0);
    expect(ledger.calls).toHaveLength(0);
  });
});

describe("the endpoint is never read from the lockfile", () => {
  const base = serializeLockfile(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH)]));

  test("an rpc or endpoint field at the top level or on a contract is refused by the schema", () => {
    for (const field of ["rpc", "rpcUrl", "endpoint"]) {
      const top = JSON.parse(base) as Record<string, unknown>;
      top[field] = "https://evil.example";
      expect(() => parseLockfile(JSON.stringify(top))).toThrow(LockfileError);
      const nested = JSON.parse(base) as { contracts: Record<string, unknown>[] };
      const [first] = nested.contracts;
      if (first === undefined) throw new Error("no contract");
      first[field] = "https://evil.example";
      expect(() => parseLockfile(JSON.stringify(nested))).toThrow(LockfileError);
    }
  });
});
