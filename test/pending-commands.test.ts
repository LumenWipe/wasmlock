import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { addContract } from "../src/add.ts";
import { ConfigError } from "../src/config.ts";
import { codeKey } from "../src/ledger.ts";
import { emptyLockfile, parseLockfile, serializeLockfile, type Lockfile } from "../src/lockfile.ts";
import { planUpdate } from "../src/update.ts";
import { formatUpdateMarkdown, formatUpdateText } from "../src/update-report.ts";
import { parseRules } from "../src/rules.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { entryFor, hashVal, stored, syntheticContractId, syntheticHash, u64Val, variantKey, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { failure } from "./support/failure.ts";
import { AQUARIUS_ROUTER, entriesOf, pendingLedger, ROUTER_HASH, ROUTER_HASH_BEFORE, recordedLedger } from "./support/fixtures.ts";

const lockfileFixture = (name: string): Lockfile => parseLockfile(readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8"));
const stripped = (hash: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./fixtures/wasm/${hash}.stripped.wasm`, import.meta.url)));

describe("add --pending", () => {
  test("records the rule names, sorted and once, after validating them", async () => {
    const result = await addContract(emptyLockfile("mainnet"), recordedLedger(), {
      id: AQUARIUS_ROUTER,
      snapshot: true,
      force: false,
      pending: ["aquarius-timelock", "aquarius-timelock"],
    });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.pending).toEqual(["aquarius-timelock"]);
    expect(result.warnings).toEqual([]);
    expect(parseLockfile(serializeLockfile(result.lockfile)).contracts[0]?.pending).toEqual(["aquarius-timelock"]);
  });

  test("an unknown rule name is a usage error that names it, before any request", async () => {
    const ledger = recordedLedger();
    const error = await failure(addContract(emptyLockfile("mainnet"), ledger, { id: AQUARIUS_ROUTER, snapshot: true, force: false, pending: ["no-such-rule"] }));
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as ConfigError).message).toContain('"no-such-rule"');
    expect(ledger.requests).toEqual([]);
  });

  test("a user rule is accepted when the rules are passed", async () => {
    const rules = parseRules(
      JSON.stringify({ version: 1, rules: [{ name: "mine", keys: [{ name: "At", key: "UpgradeDeadline", type: "u64" }], fires: { key: "At", when: "nonzero" } }] }),
    );
    const result = await addContract(emptyLockfile("mainnet"), recordedLedger(), { id: AQUARIUS_ROUTER, snapshot: true, force: false, pending: ["mine"], rules });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.pending).toEqual(["mine"]);
  });

  test("keys that are not in the instance storage now warn, and the rule is recorded all the same", async () => {
    const id = syntheticContractId("no-keys");
    const hash = syntheticHash("no-keys code");
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash)), entryFor.codeWithBytes(hash, stripped(ROUTER_HASH))]);
    const result = await addContract(emptyLockfile("mainnet"), ledger, { id, snapshot: true, force: false, pending: ["aquarius-timelock"] });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.pending).toEqual(["aquarius-timelock"]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain('none of the keys of the pending rule "aquarius-timelock"');
    expect(result.warnings[0]).toContain("before a first commit");
  });

  test("a key that is present but cannot be read warns", async () => {
    const id = syntheticContractId("bad-key");
    const hash = syntheticHash("bad-key code");
    const storage = [stored(variantKey("UpgradeDeadline"), hashVal(syntheticHash("x")))];
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 100, 5_000_000, storage), entryFor.codeWithBytes(hash, stripped(ROUTER_HASH))]);
    const result = await addContract(emptyLockfile("mainnet"), ledger, { id, snapshot: true, force: false, pending: ["aquarius-timelock"] });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.warnings[0]).toContain("cannot be read from this contract now");
  });

  test("added while an upgrade is pending, the pin is the live code and not the candidate", async () => {
    const ledger = new FakeLedger(
      [...pendingLedger().pool.values()].map((entry) => (entry.key === codeKey(ROUTER_HASH_BEFORE) ? entryFor.codeWithBytes(ROUTER_HASH_BEFORE, stripped(ROUTER_HASH_BEFORE), entry.lastModifiedLedgerSeq, entry.liveUntilLedgerSeq) : entry)),
      { latestLedger: 65_560_340, closeTime: 1_795_087_743 },
    );
    const result = await addContract(emptyLockfile("mainnet"), ledger, { id: AQUARIUS_ROUTER, snapshot: true, force: false, pending: ["aquarius-timelock"] });
    if (result.status !== "added") throw new Error(JSON.stringify(result));
    expect(result.entry.wasmHash).toBe(ROUTER_HASH_BEFORE);
    expect(result.entry.interface.digest).toBe(snapshotFromWasm(stripped(ROUTER_HASH_BEFORE)).digest);
    expect(result.warnings).toEqual([]);
  });

  test("without --pending the entry has no pending field and nothing about rules is asked", async () => {
    const ledger = recordedLedger();
    const result = await addContract(emptyLockfile("mainnet"), ledger, { id: AQUARIUS_ROUTER, snapshot: true, force: false });
    if (result.status !== "added") throw new Error(result.status);
    expect(result.entry.pending).toBeUndefined();
    expect(ledger.requests).not.toContain("getLatestLedger");
  });
});

describe("update leaves a pending contract alone", () => {
  const lockfile = lockfileFixture("diff-aquarius-pending.json");

  test("it is listed as unchanged with a note, the lockfile is identical and pending is untouched", async () => {
    const plan = await planUpdate(lockfile, undefined, pendingLedger(), false);
    expect(plan.report.summary).toMatchObject({ total: 1, updated: 0, unchanged: 1, notUpdated: 0 });
    expect(plan.report.exitCode).toBe(0);
    const [item] = plan.report.contracts;
    expect(item?.outcome).toBe("unchanged");
    expect(item?.note).toContain("an upgrade is pending (rule aquarius-timelock, candidate");
    expect(item?.note).toContain("the pin is left as it is");
    expect(serializeLockfile(plan.lockfile)).toBe(serializeLockfile(lockfile));
    expect(plan.lockfile.contracts[0]?.pending).toEqual(["aquarius-timelock"]);
    expect(formatUpdateText(plan.report)).toContain("an upgrade is pending");
    expect(formatUpdateMarkdown(plan.report)).toContain("an upgrade is pending");
  });

  test("once the upgrade is applied the contract drifts and update re-pins it, keeping pending", async () => {
    const plan = await planUpdate(lockfile, undefined, recordedLedger(), true);
    const [item] = plan.report.contracts;
    expect(item?.outcome).toBe("updated");
    expect(item?.note).toBeUndefined();
    expect(item?.after?.wasmHash).toBe(ROUTER_HASH);
    expect(plan.lockfile.contracts[0]?.pending).toEqual(["aquarius-timelock"]);
  });

  test("a contract that is idle (no upgrade announced) is unchanged without a note", async () => {
    const idle = lockfileFixture("diff-aquarius-pending.json");
    const pinned: Lockfile = { ...idle, contracts: idle.contracts.map((c) => ({ ...c, wasmHash: ROUTER_HASH })) };
    const plan = await planUpdate(pinned, undefined, new FakeLedger(entriesOf("mainnet.json"), { latestLedger: 65_694_716, closeTime: 1_795_759_652 }), true);
    expect(plan.report.contracts[0]?.outcome).toBe("unchanged");
    expect(plan.report.contracts[0]?.note).toBeUndefined();
  });

  test("an unknown rule name is a usage error before any request", async () => {
    const ledger = pendingLedger();
    const broken: Lockfile = { ...lockfile, contracts: lockfile.contracts.map((c) => ({ ...c, pending: ["nope"] })) };
    expect(await failure(planUpdate(broken, undefined, ledger, true))).toBeInstanceOf(ConfigError);
    expect(ledger.requests).toEqual([]);
  });

  test("a user rule on update uses the rules it is given", async () => {
    const id = syntheticContractId("update-user");
    const hash = syntheticHash("update-user code");
    const rules = parseRules(
      JSON.stringify({ version: 1, rules: [{ name: "mine", keys: [{ name: "At", key: "At", type: "u64" }], fires: { key: "At", when: "present" } }] }),
    );
    const ledger = new FakeLedger([entryFor.instance(id, wasmExecutable(hash), 100, 5_000_000, [stored(variantKey("At"), u64Val(5n))]), entryFor.code(hash)]);
    const entry = { ...lockfile.contracts[0], id, wasmHash: hash, pending: ["mine"] } as Lockfile["contracts"][number];
    const plan = await planUpdate({ ...lockfile, contracts: [entry] }, undefined, ledger, true, rules);
    expect(plan.report.contracts[0]?.note).toContain("rule mine");
  });
});
