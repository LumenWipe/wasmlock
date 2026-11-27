import { describe, expect, test } from "bun:test";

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
