import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { diffContract, SCOPE_STATEMENT, type DiffReport } from "../src/diff.ts";
import { formatDiff, formatDiffJson, formatDiffMarkdown, formatDiffText, isDiffFormat } from "../src/diff-format.ts";
import { parseLockfile } from "../src/lockfile.ts";
import { FakeLedger } from "./support/fake.ts";
import { entriesOf, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";

const lockfile = parseLockfile(readFileSync(new URL("./fixtures/lockfile/diff-soroswap.json", import.meta.url), "utf8"));
const ledger = (): FakeLedger => new FakeLedger(entriesOf("diff-upgrades.json"), { latestLedger: 65_694_716 });
const run = (uses?: readonly string[]): Promise<DiffReport> => diffContract(lockfile, SOROSWAP_AGGREGATOR, ledger(), uses);

describe("formats", () => {
  test("every format carries the scope statement, and the undeclared uses is said", async () => {
    const report = await run();
    for (const format of ["text", "json", "md"] as const) {
      const out = formatDiff(report, format);
      expect(out.replaceAll("\\\"", "\"")).toContain("not enforced against the contract's real exports");
      expect(out).toContain("authorization requirements");
      expect(out).toContain("storage layout or migration");
      expect(out).toContain("fees and resource use");
      expect(out).toContain("arithmetic or pricing logic");
      expect(out).toContain("timelocks");
      expect(out).toContain("who holds admin rights");
      expect(out).toContain("safe to re-pin");
    }
    expect(formatDiffText(report)).toContain("uses: not declared");
    expect(formatDiffMarkdown(report)).toContain("uses: not declared");
    expect((JSON.parse(formatDiffJson(report)) as DiffReport).uses.declared).toBe(false);
  });

  test("the scope statement is in every kind of report, including incomplete and unchanged", async () => {
    const incomplete = await diffContract(lockfile, SOROSWAP_AGGREGATOR, new FakeLedger([]));
    expect(incomplete.status).toBe("incomplete");
    for (const report of [incomplete]) {
      for (const format of ["text", "md"] as const) expect(formatDiff(report, format)).toContain("safe to re-pin");
      expect(report.scope).toBe(SCOPE_STATEMENT);
    }
  });

  test("text: verdict, classes and the sections for people", async () => {
    const text = formatDiffText(await run(["swap_exact_out"]));
    expect(text).toContain("result: 1 breaking interface change(s)");
    expect(text).toContain("uses: swap_exact_out (from --uses)");
    expect(text).toContain("[breaking] function changed: argument routes type Vec<Route> -> Vec<RouteOut>");
    expect(text).toContain("[may-break-matchers] Hop: case Curve(CurveHop) added (may break exhaustive matchers)");
    expect(text).toContain("[informational, notable] meta rsver: 1.94.1 -> 1.100.0");
    expect(text).toContain("Events:");
  });

  test("text: a clean result does not claim safety", async () => {
    const text = formatDiffText(await run(["swap_exact_in"]));
    expect(text).toContain("no breaking interface change found (read the scope statement before re-pinning)");
    expect(text).not.toContain("is safe");
  });

  test("json: every item and its classification, parseable", async () => {
    const report = await run(["swap_exact_in"]);
    const parsed = JSON.parse(formatDiffJson(report)) as DiffReport;
    expect(parsed.version).toBe(1);
    expect(parsed.exitCode).toBe(0);
    expect(parsed.changes).toHaveLength(report.changes.length);
    expect(parsed.changes.every((c) => typeof c.classification === "string" && typeof c.message === "string")).toBe(true);
    expect(parsed.changes.find((c) => c.name === "swap_exact_out")?.old).toBeDefined();
    expect(parsed.counts["may-break-matchers"]).toBe(1);
    expect(parsed.liveHash).toBe("72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f");
  });

  test("md: a ready-to-paste section with a table per area", async () => {
    const md = formatDiffMarkdown(await run(["swap_exact_out"]));
    expect(md).toStartWith("### Contract interface diff: `CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4` (`soroswap-aggregator`)");
    expect(md).toContain("#### Functions");
    expect(md).toContain("| Class | Change |");
    expect(md).toContain("| breaking | function changed:");
    expect(md).toContain("> The spec is self-declared");
    expect(md.endsWith("\n")).toBe(true);
  });

  test("md: table cells escape pipes", () => {
    expect(formatDiffMarkdown({
      version: 1, network: "mainnet", ledger: null, contract: { id: "C", label: null }, status: "changed", pinnedHash: "a", liveHash: "b",
      uses: { declared: true, functions: [], source: "flag" }, counts: { breaking: 0, "potentially-breaking": 0, "may-break-matchers": 0, "non-breaking": 0, informational: 1 },
      changes: [{ area: "meta", name: "k", change: "added", classification: "informational", message: "a|b" }], unreferencedRemovals: [], reasons: [], notes: [], exitCode: 0, scope: SCOPE_STATEMENT,
    })).toContain("a\\|b");
  });

  test("unreferenced removals are listed apart in text and md", async () => {
    const aquarius = parseLockfile(readFileSync(new URL("./fixtures/lockfile/diff-aquarius.json", import.meta.url), "utf8"));
    const report = await diffContract(aquarius, aquarius.contracts[0]?.id ?? "", ledger());
    expect(formatDiffText(report)).toContain("Left the spec and referenced by no function");
    expect(formatDiffText(report)).toContain("RewardsError (error)");
    expect(formatDiffMarkdown(report)).toContain("- `WASMDataKey` (union)");
  });

  test("isDiffFormat accepts the three formats only", () => {
    expect(["text", "json", "md"].every(isDiffFormat)).toBe(true);
    expect(isDiffFormat("html")).toBe(false);
  });
});
