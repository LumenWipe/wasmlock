import { describe, expect, test } from "bun:test";
import { addContract } from "../src/add.ts";
import { checkLockfile, formatReport, type ContractResult } from "../src/check.ts";
import { diffContract } from "../src/diff.ts";
import { emptyLockfile, LockfileError, parseLockfile, serializeLockfile, validateLockfile } from "../src/lockfile.ts";
import { planUpdate } from "../src/update.ts";
import { entryFor, syntheticContractId, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { lockfileOf, pin, realWasm, ROUTER_HASH, ROUTER_HASH_BEFORE } from "./support/fixtures.ts";

/** What the RPC returns for an entry that was evicted: the data is there and the live-until ledger is 0. */
const ARCHIVED = 0;
const LIVE = 100_000_000;
const LATEST = 65_000_000;
const id = syntheticContractId("archived pool");

interface Options {
  /** The live-until ledger of the instance entry, or null for an entry the RPC does not return. */
  readonly instance?: number | null;
  readonly code?: number | null;
  readonly hash?: string;
}

function ledgerOf(options: Options = {}): FakeLedger {
  const hash = options.hash ?? ROUTER_HASH;
  const entries = [];
  if (options.instance !== null) entries.push(entryFor.instance(id, wasmExecutable(hash), 100, options.instance ?? ARCHIVED));
  if (options.code !== null) entries.push(entryFor.codeWithBytes(hash, realWasm(hash), 90, options.code ?? ARCHIVED));
  return new FakeLedger(entries, { latestLedger: LATEST });
}

const only = (results: readonly ContractResult[]): ContractResult => {
  const [first] = results;
  if (results.length !== 1 || first === undefined) throw new Error("expected one contract");
  return first;
};

async function pinned(ledger: FakeLedger) {
  const result = await addContract(emptyLockfile("mainnet"), ledger, { id, snapshot: true, force: false });
  if (result.status !== "added") throw new Error(`not added: ${result.status}`);
  return result;
}

describe("add", () => {
  test("pins an archived instance and an archived code entry, and records it", async () => {
    const result = await pinned(ledgerOf());
    expect(result.entry.wasmHash).toBe(ROUTER_HASH);
    expect(result.entry.archivedWhenPinned).toBe(true);
    expect(result.entry.pinnedAt).toBe(LATEST);
    expect(parseLockfile(serializeLockfile(result.lockfile)).contracts[0]?.archivedWhenPinned).toBe(true);
  });

  test("pins when only the instance is archived, or only the code", async () => {
    expect((await pinned(ledgerOf({ code: LIVE }))).entry.archivedWhenPinned).toBe(true);
    expect((await pinned(ledgerOf({ instance: LIVE }))).entry.archivedWhenPinned).toBe(true);
  });

  test("a live contract records nothing: the field is absent, not false", async () => {
    const result = await pinned(ledgerOf({ instance: LIVE, code: LIVE }));
    expect("archivedWhenPinned" in result.entry).toBe(false);
    expect(serializeLockfile(result.lockfile)).not.toContain("archived");
  });

  test("an entry the RPC does not return is still incomplete", async () => {
    for (const ledger of [ledgerOf({ instance: null }), ledgerOf({ code: null })]) {
      const result = await addContract(emptyLockfile("mainnet"), ledger, { id, snapshot: true, force: false });
      expect(result.status).toBe("incomplete");
      expect(result.status === "incomplete" ? result.reasons.join(" ") : "").toContain("does not exist on the ledger");
    }
  });

  test("an entry with a ledger number below the read ledger is still refused, and the message prints the number it read", async () => {
    const result = await addContract(emptyLockfile("mainnet"), ledgerOf({ instance: 500 }), { id, snapshot: true, force: false });
    expect(result.status).toBe("incomplete");
    expect(result.status === "incomplete" ? result.reasons.join(" ") : "").toContain(`expired at ledger 500 (read at ledger ${String(LATEST)})`);
  });
});

describe("check", () => {
  test("a pin made while archived is clean and flagged, with exit 0", async () => {
    const { lockfile } = await pinned(ledgerOf());
    const report = await checkLockfile(lockfile, ledgerOf());
    const result = only(report.contracts);
    expect(result.status).toBe("clean");
    expect(result.archived).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(result.entries.instance?.liveUntilLedgerSeq).toBe(0);
  });

  test("a contract pinned live and archived now is clean and flagged, not failed", async () => {
    const { lockfile } = await pinned(ledgerOf({ instance: LIVE, code: LIVE }));
    const report = await checkLockfile(lockfile, ledgerOf());
    expect(only(report.contracts)).toMatchObject({ status: "clean", archived: true });
    expect(report.exitCode).toBe(0);
  });

  test("a live contract is not flagged", async () => {
    const live = ledgerOf({ instance: LIVE, code: LIVE });
    const { lockfile } = await pinned(live);
    expect(only((await checkLockfile(lockfile, live)).contracts).archived).toBe(false);
  });

  test("only the code entry archived flags the contract too", async () => {
    const { lockfile } = await pinned(ledgerOf());
    expect(only((await checkLockfile(lockfile, ledgerOf({ instance: LIVE }))).contracts).archived).toBe(true);
  });

  test("a hash change after the entries are restored is drift", async () => {
    const stale = lockfileOf([pin(id, ROUTER_HASH_BEFORE)]);
    const report = await checkLockfile(stale, ledgerOf());
    const result = only(report.contracts);
    expect(result.status).toBe("drift");
    expect(result.changes).toEqual([{ field: "wasmHash", old: ROUTER_HASH_BEFORE, new: ROUTER_HASH }]);
    expect(report.exitCode).toBe(1);
  });

  test("a missing entry is incomplete with exit 3, never clean", async () => {
    const { lockfile } = await pinned(ledgerOf());
    for (const ledger of [ledgerOf({ instance: null }), ledgerOf({ code: null })]) {
      const report = await checkLockfile(lockfile, ledger);
      expect(only(report.contracts).status).toBe("incomplete");
      expect(report.exitCode).toBe(3);
    }
  });

  test("an entry with a ledger number below the read ledger stays incomplete and the text says that number", async () => {
    const { lockfile } = await pinned(ledgerOf());
    const report = await checkLockfile(lockfile, ledgerOf({ instance: 500 }));
    expect(report.exitCode).toBe(3);
    expect(only(report.contracts).reasons.join(" ")).toContain("expired at ledger 500");
  });

  test("no message ever says it expired at ledger 0", async () => {
    const { lockfile } = await pinned(ledgerOf());
    const reports = [await checkLockfile(lockfile, ledgerOf()), await checkLockfile(lockfile, ledgerOf({ code: null }))];
    for (const report of reports) expect(JSON.stringify(report) + formatReport(report)).not.toContain("ledger 0");
  });

  test("the text report names the archived state under the status line, and not for a live contract", async () => {
    const { lockfile } = await pinned(ledgerOf());
    const text = formatReport(await checkLockfile(lockfile, ledgerOf()));
    expect(text).toContain(`clean  ${id}\n  archived: `);
    const live = ledgerOf({ instance: LIVE, code: LIVE });
    expect(formatReport(await checkLockfile((await pinned(live)).lockfile, live))).not.toContain("archived");
  });

  test("the JSON report carries archived for every contract", async () => {
    const { lockfile } = await pinned(ledgerOf());
    const json: unknown = JSON.parse(JSON.stringify(await checkLockfile(lockfile, ledgerOf())));
    expect(json).toMatchObject({ contracts: [{ id, status: "clean", archived: true }] });
  });
});

describe("diff and update", () => {
  test("diff reads archived code the same way", async () => {
    const { lockfile } = await pinned(ledgerOf());
    const report = await diffContract(lockfile, id, ledgerOf());
    expect(report.exitCode).toBe(0);
  });

  test("diff of a drifted archived contract compares the archived code", async () => {
    const { lockfile } = await pinned(ledgerOf({ hash: ROUTER_HASH_BEFORE }));
    const report = await diffContract(lockfile, id, ledgerOf());
    expect(report.reasons).toEqual([]);
    expect(report.liveHash).toBe(ROUTER_HASH);
  });

  test("update re-pins a drifted contract whose new code is archived, and records it", async () => {
    const { lockfile } = await pinned(ledgerOf({ hash: ROUTER_HASH_BEFORE, instance: LIVE, code: LIVE }));
    expect(lockfile.contracts[0]?.archivedWhenPinned).toBeUndefined();
    const { lockfile: next, report } = await planUpdate(lockfile, undefined, ledgerOf(), false);
    expect(report.summary.updated).toBe(1);
    expect(next.contracts[0]).toMatchObject({ wasmHash: ROUTER_HASH, archivedWhenPinned: true });
  });

  test("update re-pins to live code and drops the record", async () => {
    const { lockfile } = await pinned(ledgerOf({ hash: ROUTER_HASH_BEFORE }));
    expect(lockfile.contracts[0]?.archivedWhenPinned).toBe(true);
    const live = ledgerOf({ instance: LIVE, code: LIVE });
    const { lockfile: next } = await planUpdate(lockfile, undefined, live, false);
    expect(next.contracts[0]?.wasmHash).toBe(ROUTER_HASH);
    expect(next.contracts[0]?.archivedWhenPinned).toBeUndefined();
  });
});

describe("the validator", () => {
  async function base(): Promise<{ root: Record<string, unknown>; contract: Record<string, unknown> }> {
    const root = JSON.parse(serializeLockfile((await pinned(ledgerOf())).lockfile)) as Record<string, unknown>;
    const contract = (root["contracts"] as Record<string, unknown>[])[0];
    if (contract === undefined) throw new Error("no contract");
    return { root, contract };
  }
  const issues = (text: string): string[] => {
    try {
      parseLockfile(text);
    } catch (error) {
      if (error instanceof LockfileError) return error.issues.map((issue) => `${issue.path}: ${issue.message}`);
      throw error;
    }
    return [];
  };

  test("accepts true", async () => {
    const { root } = await base();
    expect(issues(JSON.stringify(root))).toEqual([]);
    expect(validateLockfile(root).contracts[0]?.archivedWhenPinned).toBe(true);
  });

  test("rejects false and any other value, so there is one canonical form", async () => {
    for (const value of [false, "true", 1, null, [], {}]) {
      const { root, contract } = await base();
      contract["archivedWhenPinned"] = value;
      expect(issues(JSON.stringify(root))).toEqual(["$.contracts[0].archivedWhenPinned: must be true when present; leave it out for a contract that was live"]);
    }
  });

  test("still rejects an unknown field next to it", async () => {
    const { root, contract } = await base();
    contract["archived"] = true;
    expect(issues(JSON.stringify(root))).toEqual(["$.contracts[0].archived: is not a known field"]);
  });

  test("a version 1 file without the field stays valid and round trips unchanged", () => {
    const text = serializeLockfile(lockfileOf([pin(id, ROUTER_HASH)]));
    expect(text).not.toContain("archivedWhenPinned");
    expect(serializeLockfile(parseLockfile(text))).toBe(text);
  });
});
