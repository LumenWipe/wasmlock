import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { parseLockfile, serializeLockfile, validateLockfile } from "../src/lockfile.ts";
import { SCOPE_STATEMENT } from "../src/diff.ts";
import { PROPOSAL_STATEMENT, type UpdateReport } from "../src/update.ts";
import { runCli, scratch } from "./support/cli.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";
import { AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";

const fixtures = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const text = (path: string): string => readFileSync(path, "utf8");
const EM_DASH = String.fromCharCode(0x2014);
const GHOST = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer([fixtures("rpc/diff-upgrades.json"), fixtures("rpc/upgrade-events.json")]);
});
afterAll(async () => {
  await server.close();
});

const rpc = (): string[] => ["--rpc", server.url];

describe("wasmlock update, offline against the recorded upgrades", () => {
  test("the Soroswap pin is rewritten exactly as the golden file, and the report is written beside it", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const result = await runCli(["update", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(text(join(dir, "wasmlock.json"))).toBe(text(fixtures("lockfile/update-soroswap.golden.json")));
      expect(readdirSync(dir).sort()).toEqual(["wasmlock-report", "wasmlock.json"]);
      expect(readdirSync(join(dir, "wasmlock-report")).sort()).toEqual(["report.json", "report.md"]);
      expect(result.out).toContain("1 updated, 0 unchanged, 0 not updated");
      expect(result.out).toContain("wrote ");
    } finally {
      dispose();
    }
  });

  test("report.json holds every field and report.md follows the fixed order with both statements", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      expect((await runCli(["update", "--report-dir", "out", ...rpc()], dir)).code).toBe(0);
      const report = JSON.parse(text(join(dir, "out", "report.json"))) as UpdateReport;
      expect(report).toMatchObject({ version: 1, network: "mainnet", dryRun: false, statement: PROPOSAL_STATEMENT, scope: SCOPE_STATEMENT, exitCode: 0 });
      const [item] = report.contracts;
      expect(item).toMatchObject({ outcome: "updated", flagged: true, label: "soroswap-aggregator" });
      expect(item?.diff?.changes.length).toBeGreaterThan(0);
      expect(item?.location).toMatchObject({ status: "found", event: { ledger: 65_628_395 } });

      const md = text(join(dir, "out", "report.md"));
      const order = ["# wasmlock update", "## Summary", "## Warnings", "## Interface diff", "## Provenance", "## Lockfile change", "## What a spec diff cannot tell you"].map((heading) => md.indexOf(heading));
      expect(order.every((position) => position >= 0)).toBe(true);
      expect([...order].sort((a, b) => a - b)).toEqual(order);
      expect(md.indexOf(PROPOSAL_STATEMENT)).toBeLessThan(md.indexOf("## Summary"));
      expect(md.trimEnd().endsWith(SCOPE_STATEMENT)).toBe(true);
      expect(md).toContain("| Contract | Label | Code hash | Ledger | Transaction |");
      expect(md).toContain("`437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190` -> `72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f`");
      expect(md).toContain("`a63e8e58a88623b4a22a0a4cab19c1514ebcc0d28702f04e384bc615e634ad33`");
      expect(md).toContain("> Warning:");
      expect(md).toContain("potentially-breaking");
      expect(md).toContain("as of the check, not as of the upgrade ledger");
      expect(md).toContain("only the event's contract id identifies what changed");
      expect(md).toContain("`label`, `uses` and `pending` are not changed.");
      // Only the two fixed statements, which deny it, mention safety at all.
      expect(md.replace(PROPOSAL_STATEMENT, "").replace(SCOPE_STATEMENT, "")).not.toMatch(/\bsafe/i);
      expect(md).not.toContain(EM_DASH);
    } finally {
      dispose();
    }
  });

  test("--dry-run writes nothing and says so", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const before = text(join(dir, "wasmlock.json"));
      const result = await runCli(["update", "--dry-run", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain("1 updated");
      expect(result.out).toContain("dry run: nothing was written");
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
    } finally {
      dispose();
    }
  });

  test("--format json prints the report and still writes the files", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-aquarius.json" });
    try {
      const result = await runCli(["update", "--format", "json", ...rpc()], dir);
      expect(result.code).toBe(0);
      const report = JSON.parse(result.out) as UpdateReport;
      expect(report.summary).toMatchObject({ updated: 1, flagged: 0 });
      expect(existsSync(join(dir, "wasmlock-report", "report.md"))).toBe(true);
      expect(report.contracts[0]?.location).toMatchObject({ status: "found" });
    } finally {
      dispose();
    }
  });

  test("the update is canonical, leaves no temporary file, and check reads it as clean", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-aquarius.json" });
    try {
      await runCli(["update", ...rpc()], dir);
      const after = text(join(dir, "wasmlock.json"));
      expect(serializeLockfile(validateLockfile(JSON.parse(after)))).toBe(after);
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      expect(readdirSync(join(dir, "wasmlock-report")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      expect((await runCli(["check", ...rpc()], dir)).code).toBe(0);
    } finally {
      dispose();
    }
  });

  test("when the report cannot be written the lockfile is left as it was, never re-pinned without its report", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      // A directory where report.json belongs makes the rename of the report fail.
      mkdirSync(join(dir, "out", "report.json"), { recursive: true });
      const before = text(join(dir, "wasmlock.json"));
      const result = await runCli(["update", "--report-dir", "out", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      expect(readdirSync(dir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
      expect(readdirSync(join(dir, "out")).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("a lockfile with nothing drifted is skipped: exit 0, nothing written, no report directory", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      expect((await runCli(["update", ...rpc()], dir)).code).toBe(0);
      const after = text(join(dir, "wasmlock.json"));
      rmSync(join(dir, "wasmlock-report"), { recursive: true, force: true });
      const second = await runCli(["update", ...rpc()], dir);
      expect(second.code).toBe(0);
      expect(second.out).toContain("0 updated, 1 unchanged, 0 not updated");
      expect(second.out).toContain("nothing was written");
      expect(text(join(dir, "wasmlock.json"))).toBe(after);
      expect(existsSync(join(dir, "wasmlock-report"))).toBe(false);
    } finally {
      dispose();
    }
  });

  test("a contract that cannot be read completely is not updated and the exit code is 3; the others are updated", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const file = JSON.parse(text(join(dir, "wasmlock.json"))) as { contracts: Record<string, unknown>[] };
      const ghost = { ...(file.contracts[0] ?? {}), id: GHOST, label: "ghost" };
      writeFileSync(join(dir, "ghost.json"), JSON.stringify({ ...file, contracts: [...file.contracts, ghost] }));
      const result = await runCli(["update", "--lockfile", "ghost.json", ...rpc()], dir);
      expect(result.code).toBe(3);
      expect(result.out).toContain(`not updated  ${GHOST}`);
      const after = parseLockfile(text(join(dir, "ghost.json")));
      expect(after.contracts.find((c) => c.id === SOROSWAP_AGGREGATOR)?.wasmHash).toBe("72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f");
      expect(after.contracts.find((c) => c.label === "ghost")?.wasmHash).toBe(String(file.contracts[0]?.["wasmHash"]));
    } finally {
      dispose();
    }
  });

  test("an unreachable provider is exit 3 and nothing is written", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const before = text(join(dir, "wasmlock.json"));
      const result = await runCli(["update", "--rpc", "http://127.0.0.1:1", "--timeout", "500"], dir);
      expect(result.code).toBe(3);
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
    } finally {
      dispose();
    }
  });

  test("naming a contract updates only it; naming one that is not pinned is a usage error", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-aquarius.json" });
    try {
      const stranger = await runCli(["update", SOROSWAP_AGGREGATOR, ...rpc()], dir);
      expect(stranger.code).toBe(4);
      expect(stranger.err).toContain("does not hold");
      const named = await runCli(["update", AQUARIUS_ROUTER, ...rpc()], dir);
      expect(named.code).toBe(0);
      expect(named.out).toContain("1 updated");
    } finally {
      dispose();
    }
  });

  test("update never exits 1, even when the interface change is breaking", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json" });
    try {
      const result = await runCli(["update", "--dry-run", ...rpc()], dir);
      expect(result.out).toContain("flagged for review");
      expect(result.code).toBe(0);
    } finally {
      dispose();
    }
  });

  test("usage, lockfile and configuration errors are exit 4 and write nothing", async () => {
    const { dir, dispose } = scratch({ "wasmlock.json": "diff-soroswap.json", "testnet.json": "testnet-empty.json" });
    try {
      const before = text(join(dir, "wasmlock.json"));
      writeFileSync(join(dir, "report-file"), "i am a file");
      const bad = JSON.parse(before) as { contracts: { uses?: string[] }[] };
      if (bad.contracts[0] !== undefined) bad.contracts[0].uses = ["no_such_function"];
      writeFileSync(join(dir, "bad-uses.json"), JSON.stringify(bad));
      const cases: string[][] = [
        ["--lockfile", "missing.json"],
        ["--lockfile", "testnet.json"],
        ["--network", "testnet"],
        ["--network", "other"],
        ["--format", "md"],
        ["--timeout", "0"],
        ["--report-dir", "report-file"],
        ["--lockfile", "bad-uses.json"],
        ["not-a-contract-id"],
        ["--no-such-flag"],
      ];
      for (const args of cases) {
        const result = await runCli(["update", ...args, ...rpc()], dir);
        expect({ args, code: result.code }).toEqual({ args, code: 4 });
      }
      expect(text(join(dir, "wasmlock.json"))).toBe(before);
      expect(existsSync(join(dir, "wasmlock-report"))).toBe(false);
    } finally {
      dispose();
    }
  });
});
