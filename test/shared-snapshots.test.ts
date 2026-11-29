import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { addContracts } from "../src/add.ts";
import { checkLockfile } from "../src/check.ts";
import { diffContract } from "../src/diff.ts";
import { emptyLockfile, LockfileError, parseLockfile, serializeLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { interfaceDigest, type Snapshot } from "../src/snapshot.ts";
import { planUpdate } from "../src/update.ts";
import { FakeLedger } from "./support/fake.ts";
import { AQUARIUS_ROUTER, entriesOf, pin, recordedLedger, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";
import { syntheticContractId, syntheticHash } from "./support/builders.ts";

const text = (name: string): string => readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8");
const json = (name: string): Record<string, unknown> => JSON.parse(text(name)) as Record<string, unknown>;
const legacy = text("legacy.json");
const canonical = text("canonical.json");
const SECOND = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";

function issues(input: string): string[] {
  try {
    parseLockfile(input);
  } catch (error) {
    if (error instanceof LockfileError) return error.issues.map((i) => `${i.path}: ${i.message}`);
    throw error;
  }
  return [];
}

/** The canonical fixture as plain JSON, edited, as text. */
function edited(edit: (root: Record<string, unknown>, contracts: Record<string, unknown>[], table: Record<string, unknown>) => void, source = canonical): string {
  const root = JSON.parse(source) as Record<string, unknown>;
  edit(root, root["contracts"] as Record<string, unknown>[], (root["snapshots"] ?? {}) as Record<string, unknown>);
  return JSON.stringify(root);
}

const DIGEST = Object.keys(json("canonical.json")["snapshots"] as Record<string, unknown>)[0] ?? "";
if (!DIGEST.startsWith("sha256:")) throw new Error("fixture has no table");

describe("the shared snapshot table: reading", () => {
  test("the canonical fixture has one table entry for two contracts that share a digest", () => {
    const root = json("canonical.json");
    expect(Object.keys(root["snapshots"] as object)).toHaveLength(1);
    const lockfile = parseLockfile(canonical);
    expect(lockfile.contracts).toHaveLength(2);
    for (const entry of lockfile.contracts) expect(entry.interface.snapshot).toBeDefined();
    expect(lockfile.contracts[0]?.interface.snapshot).toBe(lockfile.contracts[1]?.interface.snapshot);
  });

  test("the canonical form round-trips to the identical bytes", () => {
    expect(serializeLockfile(parseLockfile(canonical))).toBe(canonical);
  });

  test("the legacy form still reads, and writing it migrates it to the canonical form", () => {
    expect(issues(legacy)).toEqual([]);
    expect(serializeLockfile(parseLockfile(legacy))).toBe(canonical);
    expect(legacy.length).toBeGreaterThan(canonical.length);
  });

  test("legacy and migrated read to the same value", () => {
    expect(parseLockfile(canonical)).toEqual(parseLockfile(legacy));
  });

  test("a file that mixes legacy and table entries is read", () => {
    const mixed = edited((root, contracts) => {
      const first = contracts.find((c) => c["id"] === AQUARIUS_ROUTER);
      const table = root["snapshots"] as Record<string, unknown>;
      // The router keeps its inline copy and the table is dropped; the other entry then has no snapshot of its own.
      (first?.["interface"] as Record<string, unknown>)["snapshot"] = table[DIGEST];
      delete root["snapshots"];
    });
    expect(issues(mixed)).toEqual([]);
    expect(parseLockfile(mixed)).toEqual(parseLockfile(canonical));
  });

  test("a digest-only entry with no table entry means no snapshot", () => {
    const bare = edited((root) => {
      delete root["snapshots"];
    });
    for (const entry of parseLockfile(bare).contracts) expect(entry.interface.snapshot).toBeUndefined();
    expect(JSON.parse(serializeLockfile(parseLockfile(bare)))).not.toHaveProperty("snapshots");
  });
});

describe("the shared snapshot table: malformed files are rejected", () => {
  test("a digest that does not match the snapshot under that key", () => {
    const bad = edited((root, contracts, table) => {
      const wrong = `sha256:${"1".repeat(64)}`;
      root["snapshots"] = { [wrong]: table[DIGEST] };
      for (const c of contracts) (c["interface"] as Record<string, unknown>)["digest"] = wrong;
    });
    expect(issues(bad)).toEqual([`$.snapshots["sha256:${"1".repeat(64)}"]: does not match its key: the digest of this snapshot is ${DIGEST}`]);
  });

  test("a snapshot edited without re-keying", () => {
    const bad = edited((_root, _contracts, table) => {
      const snap = table[DIGEST] as { functions: { name: string }[] };
      const first = snap.functions[0];
      if (first === undefined) throw new Error("fixture has no function");
      first.name = `${first.name}_x`;
    });
    expect(issues(bad)[0]).toContain("does not match its key");
  });

  test("an orphan: a table entry no contract references", () => {
    const bad = edited((_root, contracts) => {
      for (const c of contracts) (c["interface"] as Record<string, unknown>)["digest"] = `sha256:${"2".repeat(64)}`;
    });
    expect(issues(bad)).toEqual([`$.snapshots["${DIGEST}"]: is not referenced by any contract: remove it`]);
  });

  test("both an inline snapshot and a table entry for one entry", () => {
    const bad = edited((_root, contracts, table) => {
      (contracts[0]?.["interface"] as Record<string, unknown>)["snapshot"] = table[DIGEST];
    });
    expect(issues(bad)).toEqual(["$.contracts[0].interface.snapshot: is also stored under $.snapshots: keep one copy, the one in the table"]);
  });

  test("a key that is not a digest", () => {
    const bad = edited((_root, _contracts, table) => {
      table["not-a-digest"] = table[DIGEST];
    });
    expect(issues(bad)).toContain('$.snapshots["not-a-digest"]: the key must be sha256: followed by 64 lowercase hex characters');
  });

  test("more snapshots than contracts", () => {
    const bad = edited((root, _contracts, table) => {
      table[`sha256:${"3".repeat(64)}`] = table[DIGEST];
      table[`sha256:${"4".repeat(64)}`] = table[DIGEST];
      root["snapshots"] = table;
    });
    expect(issues(bad)[0]).toBe("$.snapshots: holds 3 snapshots for 2 contracts: at most one per contract");
  });

  test("a table that is not an object, a snapshot of the wrong shape, an unknown field", () => {
    expect(issues(edited((root) => (root["snapshots"] = []))) ).toEqual(["$.snapshots: must be an object"]);
    expect(issues(edited((_r, _c, table) => (table[DIGEST] = { functions: [] })))).toContain(`$.snapshots["${DIGEST}"].types: is required`);
    expect(issues(edited((root) => (root["extra"] = 1)))).toEqual(["$.extra: is not a known field"]);
    expect(issues(edited((_r, _c, table) => ((table[DIGEST] as Record<string, unknown>)["extra"] = 1)))).toEqual([`$.snapshots["${DIGEST}"].extra: is not a known field`]);
  });

  test("a repeated key in the table", () => {
    const body = canonical.replace('"snapshots": {', '"snapshots": {\n    "sha256:aa": 1,\n    "sha256:aa": 2,');
    expect(issues(body)).toEqual(["$.snapshots.sha256:aa: repeated key"]);
  });

  test("the same rules hold for the legacy form: a digest mismatch inline", () => {
    const bad = edited((_r, contracts) => {
      const iface = contracts.find((c) => c["id"] === AQUARIUS_ROUTER)?.["interface"] as Record<string, unknown>;
      iface["digest"] = `sha256:${"5".repeat(64)}`;
    }, legacy);
    expect(issues(bad)[0]).toContain("does not match the snapshot");
  });
});

/** Entries that share snapshots, with synthetic ids. */
function shared(): { entries: ContractEntry[]; snapshotA: Snapshot; snapshotB: Snapshot } {
  const base = parseLockfile(canonical).contracts[0] as ContractEntry;
  const snapshotA = base.interface.snapshot as Snapshot;
  const snapshotB: Snapshot = { ...snapshotA, functions: [...snapshotA.functions, { name: "extra", inputs: [], outputs: [] }] };
  const make = (label: string, snapshot: Snapshot): ContractEntry => ({
    ...pin(syntheticContractId(label), syntheticHash(label)),
    interface: { digest: interfaceDigest(snapshot), snapshot },
  });
  return { entries: [make("a1", snapshotA), make("a2", snapshotA), make("b1", snapshotB), make("a3", snapshotA)], snapshotA, snapshotB };
}
const lockOf = (contracts: ContractEntry[]): Lockfile => ({ ...emptyLockfile("mainnet"), contracts });

describe("writers: the canonical new form", () => {
  test("every stored snapshot goes in the table once and entries hold only the digest", () => {
    const { entries, snapshotA, snapshotB } = shared();
    const out = JSON.parse(serializeLockfile(lockOf(entries))) as { contracts: { interface: object }[]; snapshots: Record<string, unknown> };
    expect(Object.keys(out.snapshots).sort()).toEqual([interfaceDigest(snapshotA), interfaceDigest(snapshotB)].sort());
    for (const c of out.contracts) expect(Object.keys(c.interface)).toEqual(["digest"]);
  });

  test("the same set of contracts gives the same bytes in any order", () => {
    const { entries } = shared();
    const forward = serializeLockfile(lockOf(entries));
    expect(serializeLockfile(lockOf([...entries].reverse()))).toBe(forward);
    expect(serializeLockfile(lockOf([entries[2] as ContractEntry, entries[0] as ContractEntry, entries[3] as ContractEntry, entries[1] as ContractEntry]))).toBe(forward);
    expect(parseLockfile(forward).contracts).toHaveLength(4);
  });

  test("a table entry is dropped when no entry references its digest", () => {
    const { entries, snapshotB } = shared();
    const without = entries.filter((e) => e.interface.digest !== interfaceDigest(snapshotB));
    const out = JSON.parse(serializeLockfile(lockOf(without))) as { snapshots: Record<string, unknown> };
    expect(Object.keys(out.snapshots)).not.toContain(interfaceDigest(snapshotB));
    expect(Object.keys(out.snapshots)).toHaveLength(1);
  });

  test("--no-snapshot entries stay digest-only and add no table", () => {
    const { entries } = shared();
    const bare = entries.map((e) => ({ ...e, interface: { digest: e.interface.digest } }));
    const out = JSON.parse(serializeLockfile(lockOf(bare))) as Record<string, unknown>;
    expect(out).not.toHaveProperty("snapshots");
    for (const entry of parseLockfile(JSON.stringify(out)).contracts) expect(entry.interface.snapshot).toBeUndefined();
  });

  test("add writes the new form, in the same bytes whatever the order of the contracts", async () => {
    const run = async (ids: string[]): Promise<string> => {
      const result = await addContracts(emptyLockfile("mainnet"), recordedLedger(), { items: ids.map((id) => ({ id })), snapshot: true, force: false, allOrNothing: false });
      if (result.next === null) throw new Error("nothing written");
      return serializeLockfile(result.next);
    };
    const one = await run([AQUARIUS_ROUTER, SECOND]);
    expect(await run([SECOND, AQUARIUS_ROUTER])).toBe(one);
    const out = JSON.parse(one) as { contracts: { interface: object }[]; snapshots: object };
    expect(Object.keys(out.snapshots)).toHaveLength(2);
    for (const c of out.contracts) expect(Object.keys(c.interface)).toEqual(["digest"]);
    expect(issues(one)).toEqual([]);
  });

  test("a contract added to a legacy file migrates the whole file", async () => {
    const start = parseLockfile(legacy);
    const without = { ...start, contracts: start.contracts.filter((c) => c.id === AQUARIUS_ROUTER) };
    const result = await addContracts(without, recordedLedger(), { items: [{ id: SECOND }], snapshot: true, force: false, allOrNothing: false });
    const written = serializeLockfile(result.next as Lockfile);
    expect(JSON.parse(written) as object).toHaveProperty("snapshots");
    expect(written).not.toContain('"snapshot":');
  });
});

describe("update moves a contract between digests and drops orphans", () => {
  test("the old digest leaves the table and the new one enters it", async () => {
    const before = parseLockfile(serializeLockfile(parseLockfile(text("diff-soroswap.json"))));
    const oldDigest = before.contracts[0]?.interface.digest;
    const { lockfile } = await planUpdate(before, undefined, recordedLedger(), false);
    const written = JSON.parse(serializeLockfile(lockfile)) as { snapshots: Record<string, unknown>; contracts: { interface: { digest: string } }[] };
    const newDigest = written.contracts[0]?.interface.digest;
    expect(newDigest).not.toBe(oldDigest);
    expect(Object.keys(written.snapshots)).toEqual([newDigest as string]);
    expect(issues(JSON.stringify(written))).toEqual([]);
  });
});

describe("behavior is identical for a legacy file and its migrated form", () => {
  const migrate = (name: string): { old: Lockfile; migrated: Lockfile; bytes: string } => {
    const old = parseLockfile(text(name));
    const bytes = serializeLockfile(old);
    return { old, migrated: parseLockfile(bytes), bytes };
  };
  const ledger = (): FakeLedger => new FakeLedger(entriesOf("diff-upgrades.json"), { latestLedger: 65_694_716 });

  test("diff gives the same report", async () => {
    for (const [name, id] of [["diff-aquarius.json", AQUARIUS_ROUTER], ["diff-soroswap.json", SOROSWAP_AGGREGATOR]] as const) {
      const { old, migrated, bytes } = migrate(name);
      expect(bytes).toContain('"snapshots"');
      const a = await diffContract(old, id, ledger());
      const b = await diffContract(migrated, id, ledger());
      expect(b).toEqual(a);
      expect(a.changes.length).toBeGreaterThan(0);
    }
  });

  test("check gives the same report", async () => {
    const { old, migrated } = migrate("diff-aquarius.json");
    expect(await checkLockfile(migrated, ledger())).toEqual(await checkLockfile(old, ledger()));
  });

  test("update gives the same lockfile", async () => {
    const { old, migrated } = migrate("diff-aquarius.json");
    const a = await planUpdate(old, undefined, recordedLedger(), false);
    const b = await planUpdate(migrated, undefined, recordedLedger(), false);
    expect(serializeLockfile(b.lockfile)).toBe(serializeLockfile(a.lockfile));
    expect(b.report.summary).toEqual(a.report.summary);
  });
});
