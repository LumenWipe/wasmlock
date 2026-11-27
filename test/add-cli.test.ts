import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseLockfile } from "../src/lockfile.ts";
import { runCli, scratch } from "./support/cli.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";
import { AQUARIUS_ROUTER, ROUTER_HASH, USDC_SAC } from "./support/fixtures.ts";

const fixtures = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const text = (path: string): string => readFileSync(path, "utf8");

let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer([fixtures("rpc/mainnet.json"), fixtures("rpc/diff-upgrades.json")]);
});
afterAll(async () => {
  await server.close();
});

const rpc = (): string[] => ["--rpc", server.url];

describe("wasmlock add, offline against the recorded router", () => {
  test("creates a lockfile for the network, atomically, with a valid entry", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--label", "router", "--uses", "swap_chained,get_pools", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`added ${AQUARIUS_ROUTER} (router)`);
      expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
      const lockfile = parseLockfile(text(join(dir, "wasmlock.json")));
      expect(lockfile.network).toBe("mainnet");
      expect(lockfile.contracts[0]).toMatchObject({ id: AQUARIUS_ROUTER, wasmHash: ROUTER_HASH, label: "router", uses: ["get_pools", "swap_chained"], reach: { kind: "wasm" } });
      expect(lockfile.contracts[0]?.interface.snapshot?.functions.length).toBe(78);
      expect((await runCli(["validate"], dir)).code).toBe(0);
      expect((await runCli(["check", ...rpc()], dir)).code).toBe(0);
    } finally {
      dispose();
    }
  });

  test("a new lockfile needs --network, and says so; nothing is written", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("--network");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("an existing lockfile for another network is a usage error", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "testnet-empty.json" });
    try {
      const before = text(join(dir, "wasmlock.json"));
      const result = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("does not match the lockfile");
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      // Without the flag the lockfile's own network wins, and the endpoint serves another: still a usage error.
      expect((await runCli(["add", AQUARIUS_ROUTER, ...rpc()], dir)).code).toBe(4);
    } finally {
      dispose();
    }
  });

  test("an existing id is refused without --force, replaced with it", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-aquarius.json" });
    try {
      const before = text(join(dir, "wasmlock.json"));
      const refused = await runCli(["add", AQUARIUS_ROUTER, ...rpc()], dir);
      expect(refused.code).toBe(4);
      expect(refused.err).toContain("--force");
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      const forced = await runCli(["add", AQUARIUS_ROUTER, "--force", ...rpc()], dir);
      expect(forced.code).toBe(0);
      expect(forced.out).toContain("replaced");
      expect(parseLockfile(text(join(dir, "wasmlock.json"))).contracts[0]?.wasmHash).toBe(ROUTER_HASH);
    } finally {
      dispose();
    }
  });

  test("--dry-run prints the entry and writes nothing", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--dry-run", ...rpc()], dir);
      expect(result.code).toBe(0);
      const entry = JSON.parse(result.out) as { id: string; wasmHash: string; interface: { snapshot?: unknown } };
      expect(entry).toMatchObject({ id: AQUARIUS_ROUTER, wasmHash: ROUTER_HASH });
      expect(entry.interface.snapshot).toBeDefined();
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("--no-snapshot stores the digest only and says what diff will do", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--no-snapshot", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(result.err).toContain("diff against this pin will report the pinned side unavailable");
      expect(parseLockfile(text(join(dir, "wasmlock.json"))).contracts[0]?.interface.snapshot).toBeUndefined();
      const diff = await runCli(["diff", AQUARIUS_ROUTER, ...rpc()], dir);
      expect(diff.code).toBe(0);
    } finally {
      dispose();
    }
  });

  test("--uses naming a function the contract lacks is a usage error naming it, and nothing is written", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--uses", "swap_chained,no_such_fn", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("no_such_fn");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("a Stellar Asset Contract is refused with exit 4 and nothing is written", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", USDC_SAC, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("Stellar Asset Contract");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("a contract that cannot be read completely is exit 3 and nothing is written", async () => {
    const { dir, dispose } = scratch();
    try {
      const unreachable = await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--rpc", "http://127.0.0.1:1", "--timeout", "500"], dir);
      expect(unreachable.code).toBe(3);
      const absent = await runCli(["add", "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM", "--network", "mainnet", ...rpc()], dir);
      expect(absent.code).toBe(3);
      expect(absent.err).toContain("nothing was written");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("bad arguments are exit 4: no id, two ids, a bad id, a bad network, a bad label, a bad uses name", async () => {
    const { dir, dispose } = scratch();
    try {
      const cases: string[][] = [
        [],
        [AQUARIUS_ROUTER, USDC_SAC],
        ["not-an-id"],
        [AQUARIUS_ROUTER, "--network", "other"],
        [AQUARIUS_ROUTER, "--network", "mainnet", "--label", "  "],
        [AQUARIUS_ROUTER, "--network", "mainnet", "--uses", "ok,not valid"],
        [AQUARIUS_ROUTER, "--network", "mainnet", "--timeout", "0"],
      ];
      for (const args of cases) {
        const result = await runCli(["add", ...args, ...rpc()], dir);
        expect({ args, code: result.code }).toEqual({ args, code: 4 });
      }
      expect(readdirSync(dir)).toEqual([]);
      writeFileSync(join(dir, "wasmlock.json"), "{}");
      expect((await runCli(["add", AQUARIUS_ROUTER, ...rpc()], dir)).code).toBe(4);
      expect(existsSync(join(dir, "wasmlock.json"))).toBe(true);
    } finally {
      dispose();
    }
  });
});
