import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { runCli, scratch } from "./support/cli.ts";
import { markdownViolations, TERMINAL_FORBIDDEN } from "./support/hostile.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";

const fixture = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;

let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer([fixture("rpc/hostile.json")]);
});
afterAll(async () => {
  await server.close();
});

const lock = { "wasmlock.json": "hostile.json" };

describe("the CLI over the hostile fixture", () => {
  test("check: drift, and the terminal gets no control or bidirectional character", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const result = await runCli(["check", "--rpc", server.url], dir);
      expect(result.code).toBe(1);
      expect(TERMINAL_FORBIDDEN.test(result.out)).toBe(false);
      expect(result.out).toContain("\\u{1b}[2J");
    } finally {
      dispose();
    }
  });

  test("diff text and md: inert", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const id = (JSON.parse(readFileSync(join(dir, "wasmlock.json"), "utf8")) as { contracts: { id: string }[] }).contracts[0]?.id ?? "";
      const text = await runCli(["diff", id, "--rpc", server.url], dir);
      expect(TERMINAL_FORBIDDEN.test(text.out)).toBe(false);
      const md = await runCli(["diff", id, "--format", "md", "--rpc", server.url], dir);
      expect(markdownViolations(md.out)).toEqual([]);
      expect(TERMINAL_FORBIDDEN.test(md.out)).toBe(false);
      const json = await runCli(["diff", id, "--format", "json", "--rpc", server.url], dir);
      expect(json.out).toContain("@everyone");
      expect(JSON.parse(json.out)).toMatchObject({ version: 1 });
    } finally {
      dispose();
    }
  });

  test("update writes a report that is inert, and report.json keeps the exact strings", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const result = await runCli(["update", "--report-dir", join(dir, "report"), "--rpc", server.url], dir);
      expect(result.code).toBe(0);
      expect(TERMINAL_FORBIDDEN.test(result.out)).toBe(false);
      const md = readFileSync(join(dir, "report", "report.md"), "utf8");
      expect(markdownViolations(md)).toEqual([]);
      expect(TERMINAL_FORBIDDEN.test(md)).toBe(false);
      expect(readFileSync(join(dir, "report", "report.json"), "utf8")).toContain("<img src=x onerror=alert(1)>");
    } finally {
      dispose();
    }
  });

  test("an error message that echoes a lockfile value is escaped on stderr", async () => {
    const { dir, dispose } = scratch(lock);
    try {
      const file = join(dir, "wasmlock.json");
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { contracts: { meta: { key: string; value: string }[] }[] };
      const key = `${String.fromCodePoint(0x1b)}[2J@everyone`;
      const [contract] = parsed.contracts;
      if (contract === undefined) throw new Error("no contract");
      contract.meta = [{ key, value: "1" }, { key, value: "2" }];
      writeFileSync(file, JSON.stringify(parsed));
      const result = await runCli(["validate", file], dir);
      expect(result.code).toBe(4);
      expect(TERMINAL_FORBIDDEN.test(result.err)).toBe(false);
      expect(result.err).toContain("\\u{1b}[2J@everyone");
    } finally {
      dispose();
    }
  });
});
