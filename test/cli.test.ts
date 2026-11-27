import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";

const CLI = new URL("../src/cli.ts", import.meta.url).pathname;
const FIXTURE = new URL("./fixtures/lockfile/canonical.json", import.meta.url).pathname;

function run(...args: string[]): { code: number; out: string; err: string } {
  const result = Bun.spawnSync(["bun", CLI, ...args]);
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() };
}

describe("cli", () => {
  test("validate accepts the fixture", () => {
    const r = run("validate", FIXTURE);
    expect(r.code).toBe(0);
    expect(r.out).toBe("ok: 2 contract(s) on mainnet\n");
  });
  test("validate exits 4 on a missing or invalid file", () => {
    expect(run("validate", "/nonexistent/wasmlock.json").code).toBe(4);
    expect(run("validate", CLI).code).toBe(4);
  });
  test("unknown commands exit 4, bare invocation prints usage", () => {
    expect(run("frobnicate").code).toBe(4);
    expect(run().code).toBe(0);
  });
});

describe("check", () => {
  const MAINNET = new URL("./fixtures/rpc/mainnet.json", import.meta.url).pathname;
  const CLEAN = new URL("./fixtures/lockfile/live-pins.json", import.meta.url).pathname;
  const DRIFTED = new URL("./fixtures/lockfile/live-pins-drifted.json", import.meta.url).pathname;
  const TESTNET_LOCKFILE = new URL("./fixtures/lockfile/testnet-empty.json", import.meta.url).pathname;

  let server: ReplayServer;
  beforeAll(async () => {
    server = await startReplayServer([MAINNET]);
  });
  afterAll(async () => {
    await server.close();
  });

  async function check(args: string[], env: Record<string, string | undefined> = {}): Promise<{ code: number; out: string; err: string }> {
    const merged: Record<string, string | undefined> = { ...process.env, WASMLOCK_RPC_URL: undefined, WASMLOCK_RPC_HEADERS: undefined, ...env };
    const child = Bun.spawn(["bun", CLI, "check", ...args], { env: merged, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out, err };
  }

  test("exit 0 when every pin holds", async () => {
    const r = await check(["--lockfile", CLEAN, "--rpc", server.url]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("2 clean, 0 drift");
  });

  test("exit 1 on drift, with the JSON report on stdout", async () => {
    const r = await check(["--lockfile", DRIFTED, "--rpc", server.url, "--json"]);
    expect(r.code).toBe(1);
    const report = JSON.parse(r.out) as { exitCode: number; summary: { drift: number }; ledger: number };
    expect(report.exitCode).toBe(1);
    expect(report.summary.drift).toBe(1);
    expect(report.ledger).toBe(65_694_716);
  });

  test("the endpoint comes from WASMLOCK_RPC_URL, and the flag beats it", async () => {
    expect((await check(["--lockfile", CLEAN], { WASMLOCK_RPC_URL: server.url })).code).toBe(0);
    const dead = "http://127.0.0.1:1";
    expect((await check(["--lockfile", CLEAN, "--rpc", server.url], { WASMLOCK_RPC_URL: dead })).code).toBe(0);
  });

  test("exit 3 when the provider cannot be reached", async () => {
    const r = await check(["--lockfile", CLEAN, "--rpc", "http://127.0.0.1:1", "--timeout", "500"]);
    expect(r.code).toBe(3);
    expect(r.out).toContain("incomplete");
  });

  test("exit 4 on a network mismatch, a bad flag, a bad variable or a missing lockfile", async () => {
    expect((await check(["--lockfile", TESTNET_LOCKFILE, "--rpc", server.url])).code).toBe(4);
    expect((await check(["--lockfile", CLEAN, "--network", "testnet", "--rpc", server.url])).code).toBe(4);
    expect((await check(["--lockfile", CLEAN, "--network", "other", "--rpc", server.url])).code).toBe(4);
    expect((await check(["--lockfile", CLEAN, "--timeout", "0", "--rpc", server.url])).code).toBe(4);
    expect((await check(["--lockfile", CLEAN, "--bogus"])).code).toBe(4);
    expect((await check(["--lockfile", CLEAN, "--rpc", "http://rpc.example"])).code).toBe(4);
    expect((await check(["--lockfile", CLEAN, "--rpc", server.url], { WASMLOCK_RPC_HEADERS: "nope" })).code).toBe(4);
    expect((await check(["--lockfile", "/nonexistent/wasmlock.json", "--rpc", server.url])).code).toBe(4);
  });

  test("matching --network is accepted", async () => {
    expect((await check(["--lockfile", CLEAN, "--network", "mainnet", "--rpc", server.url])).code).toBe(0);
  });
});
