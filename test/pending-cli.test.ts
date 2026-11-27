import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { CheckReport } from "../src/check.ts";
import type { DiffReport } from "../src/diff.ts";
import { parseLockfile } from "../src/lockfile.ts";
import { runCli, scratch } from "./support/cli.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";
import { AQUARIUS_ROUTER, ROUTER_DEADLINE, ROUTER_HASH, ROUTER_HASH_BEFORE, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";

const fixtures = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const text = (path: string): string => readFileSync(path, "utf8");

let pending: ReplayServer;
let upgrades: ReplayServer;
beforeAll(async () => {
  // The reconstructed pending state, and the recorded mainnet entries with the upgraded code.
  pending = await startReplayServer([fixtures("rpc/pending-aquarius.json")]);
  upgrades = await startReplayServer([fixtures("rpc/mainnet.json"), fixtures("rpc/diff-upgrades.json")]);
});
afterAll(async () => {
  await pending.close();
  await upgrades.close();
});

const lock = { "wasmlock.json": "diff-aquarius-pending.json" };

describe("wasmlock check, end to end against the reconstructed pending state", () => {
  test("exit 2, text lists the candidate, the deadline and the statement", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const result = await runCli(["check", "--rpc", pending.url], dir);
      expect(result.code).toBe(2);
      expect(result.out).toContain(`pending  ${AQUARIUS_ROUTER} (aquarius-router)`);
      expect(result.out).toContain(`candidate code hash ${ROUTER_HASH}`);
      expect(result.out).toContain(`deadline ${String(ROUTER_DEADLINE)}`);
      expect(result.out).toContain("This is a signal, not a guarantee.");
      expect(result.out).toContain("1 pending");
    } finally {
      dispose();
    }
  });

  test("--json has the pending state of the contract", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const result = await runCli(["check", "--json", "--rpc", pending.url], dir);
      expect(result.code).toBe(2);
      const report = JSON.parse(result.out) as CheckReport;
      expect(report.exitCode).toBe(2);
      expect(report.summary.pending).toBe(1);
      const [contract] = report.contracts;
      expect(contract?.pending?.rules[0]).toMatchObject({ rule: "aquarius-timelock", state: "pending", candidateHash: ROUTER_HASH, deadline: ROUTER_DEADLINE, canBeAppliedNow: false });
      expect(contract?.pending?.statement).toContain("signal, not a guarantee");
    } finally {
      dispose();
    }
  });

  test("the idle router (recorded) is clean, exit 0", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "live-pins.json" });
    try {
      const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
      const withRule = { ...lockfile, contracts: lockfile.contracts.map((c) => (c.id === AQUARIUS_ROUTER ? { ...c, pending: ["aquarius-timelock"] } : c)) };
      writeFileSync(join(dir, "wasmlock.json"), JSON.stringify(withRule));
      const result = await runCli(["check", "--rpc", upgrades.url], dir);
      expect(result.code).toBe(0);
      expect(result.out).not.toContain("note:");
    } finally {
      dispose();
    }
  });

  test("an unknown rule name in the lockfile is a usage error (4) that names it", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
      writeFileSync(join(dir, "wasmlock.json"), JSON.stringify({ ...lockfile, contracts: lockfile.contracts.map((c) => ({ ...c, pending: ["no-such-rule"] })) }));
      const result = await runCli(["check", "--rpc", pending.url], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain('"no-such-rule"');
      expect(result.out).toBe("");
    } finally {
      dispose();
    }
  });

  test("the lockfile cannot carry a path or an endpoint: such a field or name is refused", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
      const mutations: ((c: object) => object)[] = [
        (c: object) => ({ ...c, rules: "../elsewhere.json" }),
        (c: object) => ({ ...c, rpc: "https://example.com" }),
        (c: object) => ({ ...c, pending: ["../elsewhere.json"] }),
        (c: object) => ({ ...c, pending: ["https://example.com"] }),
      ];
      for (const mutate of mutations) {
        writeFileSync(join(dir, "wasmlock.json"), JSON.stringify({ ...lockfile, contracts: lockfile.contracts.map(mutate) }));
        const result = await runCli(["check", "--rpc", pending.url], dir);
        expect(result.code).toBe(4);
      }
      writeFileSync(join(dir, "wasmlock.json"), JSON.stringify({ ...lockfile, rules: "wasmlock.rules.json" }));
      expect((await runCli(["check", "--rpc", pending.url], dir)).code).toBe(4);
    } finally {
      dispose();
    }
  });
});

describe("a project rules file", () => {
  const rulesFile = (name: string): string =>
    JSON.stringify({
      version: 1,
      rules: [
        {
          name,
          keys: [
            { name: "At", key: "UpgradeDeadline", type: "u64" },
            { name: "Next", key: "FutureWASM", type: "hash" },
          ],
          candidate: "Next",
          deadline: "At",
          fires: { key: "At", when: "nonzero" },
        },
      ],
    });
  const named = (dir: string, rule: string): void => {
    const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
    writeFileSync(join(dir, "wasmlock.json"), JSON.stringify({ ...lockfile, contracts: lockfile.contracts.map((c) => ({ ...c, pending: [rule] })) }));
  };

  test("wasmlock.rules.json next to the lockfile is found by check", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      named(dir, "my-timelock");
      expect((await runCli(["check", "--rpc", pending.url], dir)).code).toBe(4);
      writeFileSync(join(dir, "wasmlock.rules.json"), rulesFile("my-timelock"));
      const result = await runCli(["check", "--rpc", pending.url], dir);
      expect(result.code).toBe(2);
      expect(result.out).toContain("rule my-timelock");
    } finally {
      dispose();
    }
  });

  test("--rules names another file, on check and on diff --pending", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      named(dir, "my-timelock");
      writeFileSync(join(dir, "elsewhere.json"), rulesFile("my-timelock"));
      expect((await runCli(["check", "--rules", "elsewhere.json", "--rpc", pending.url], dir)).code).toBe(2);
      expect((await runCli(["diff", "--pending", "--rules", "elsewhere.json", "--rpc", pending.url], dir)).code).toBe(0);
      expect((await runCli(["check", "--rules", "missing.json", "--rpc", pending.url], dir)).code).toBe(4);
    } finally {
      dispose();
    }
  });

  test("an invalid rules file, or one that reuses a preset name, is a usage error that says what is wrong", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      writeFileSync(join(dir, "wasmlock.rules.json"), rulesFile("aquarius-timelock"));
      const reuse = await runCli(["check", "--rpc", pending.url], dir);
      expect(reuse.code).toBe(4);
      expect(reuse.err).toContain("built-in preset");
      writeFileSync(join(dir, "wasmlock.rules.json"), "{ nope");
      const broken = await runCli(["check", "--rpc", pending.url], dir);
      expect(broken.code).toBe(4);
      expect(broken.err).toContain("not valid JSON");
    } finally {
      dispose();
    }
  });
});

describe("wasmlock diff --pending, end to end", () => {
  test("text: the candidate, three functions added, exit 0", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const result = await runCli(["diff", "--pending", AQUARIUS_ROUTER, "--rpc", pending.url], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`candidate ${ROUTER_HASH}`);
      expect(result.out).toContain(`pinned ${ROUTER_HASH_BEFORE}`);
      expect(result.out).toContain("function added: swap_split");
      expect(result.out).toContain("LiquidityPoolRouterError: code SwapSplitEndMismatch=328 added");
    } finally {
      dispose();
    }
  });

  test("json and md, and the contract may be left out", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const json = await runCli(["diff", "--pending", "--format", "json", "--rpc", pending.url], dir);
      expect(json.code).toBe(0);
      const report = JSON.parse(json.out) as DiffReport;
      expect(report.candidateHash).toBe(ROUTER_HASH);
      expect(report.counts.informational).toBeGreaterThan(0);
      expect(report.unreferencedRemovals).toHaveLength(10);
      const md = await runCli(["diff", "--pending", AQUARIUS_ROUTER, "--format", "md", "--rpc", pending.url], dir);
      expect(md.out).toContain("Candidate code hash (pending upgrade, compared with the pin)");
    } finally {
      dispose();
    }
  });

  test("a contract that is not pending exits 0 and says so", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "live-pins.json" });
    try {
      const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
      writeFileSync(join(dir, "wasmlock.json"), JSON.stringify({ ...lockfile, contracts: lockfile.contracts.map((c) => (c.id === AQUARIUS_ROUTER ? { ...c, pending: ["aquarius-timelock"] } : c)) }));
      const result = await runCli(["diff", "--pending", AQUARIUS_ROUTER, "--rpc", upgrades.url], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain("no upgrade is pending");
    } finally {
      dispose();
    }
  });

  test("a contract that already drifted exits 3; one with no rules is a usage error", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const idle = await runCli(["diff", "--pending", AQUARIUS_ROUTER, "--rpc", upgrades.url], dir);
      // The pin is the old hash and the recorded router runs the new one: drift, not pending.
      expect(idle.code).toBe(3);
      expect(idle.out).toContain("already runs code other than the pin");
      const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
      writeFileSync(join(dir, "wasmlock.json"), JSON.stringify({ ...lockfile, contracts: lockfile.contracts.map((c) => ({ ...c, pending: undefined })) }));
      const none = await runCli(["diff", "--pending", AQUARIUS_ROUTER, "--rpc", pending.url], dir);
      expect(none.code).toBe(4);
      expect(none.err).toContain("names no pending rules");
    } finally {
      dispose();
    }
  });

  test("plain diff still needs a contract", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const result = await runCli(["diff", "--rpc", pending.url], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("exactly one contract");
    } finally {
      dispose();
    }
  });
});

describe("wasmlock add --pending and update, end to end", () => {
  test("add --pending records the rule and prints no warning when the keys are there", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--pending", "aquarius-timelock", "--rpc", upgrades.url], dir);
      expect(result.code).toBe(0);
      expect(result.err).not.toContain("warning");
      expect(parseLockfile(text(join(dir, "wasmlock.json"))).contracts[0]?.pending).toEqual(["aquarius-timelock"]);
    } finally {
      dispose();
    }
  });

  test("add --pending warns when none of the keys is in the instance, and still adds", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", SOROSWAP_AGGREGATOR, "--network", "mainnet", "--pending", "aquarius-timelock", "--rpc", upgrades.url], dir);
      expect(result.code).toBe(0);
      expect(result.err).toContain('warning: none of the keys of the pending rule "aquarius-timelock"');
      expect(parseLockfile(text(join(dir, "wasmlock.json"))).contracts[0]?.pending).toEqual(["aquarius-timelock"]);
    } finally {
      dispose();
    }
  });

  test("add --pending with an unknown or malformed name is a usage error and writes nothing", async () => {
    const { dir, dispose } = scratch();
    try {
      const unknown = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--pending", "no-such-rule", "--rpc", upgrades.url], dir);
      expect(unknown.code).toBe(4);
      expect(unknown.err).toContain('"no-such-rule"');
      const malformed = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--pending", "Bad Name", "--rpc", upgrades.url], dir);
      expect(malformed.code).toBe(4);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("update leaves a pending contract and its lockfile alone and says why", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const before = text(join(dir, "wasmlock.json"));
      const result = await runCli(["update", "--rpc", pending.url], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`unchanged  ${AQUARIUS_ROUTER}`);
      expect(result.out).toContain("an upgrade is pending");
      expect(result.out).toContain("nothing was written");
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
    } finally {
      dispose();
    }
  });
});
