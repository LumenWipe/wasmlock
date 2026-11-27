import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { parseLockfile, validateLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { planUpdate, type UpdateReport } from "../src/update.ts";
import { formatUpdateJson, formatUpdateMarkdown, formatUpdateText, isUpdateFormat } from "../src/update-report.ts";
import { syntheticContractId, syntheticHash } from "./support/builders.ts";
import { AQUARIUS_ROUTER, lockfileOf, pin, recordedLedger, ROUTER_HASH } from "./support/fixtures.ts";

const named = (name: string): ContractEntry => {
  const entry = parseLockfile(readFileSync(new URL(`./fixtures/lockfile/${name}`, import.meta.url), "utf8")).contracts[0];
  if (entry === undefined) throw new Error("empty fixture");
  return entry;
};
const plan = async (lockfile: Lockfile, options: Parameters<typeof recordedLedger>[0] = {}): Promise<UpdateReport> => (await planUpdate(lockfile, undefined, recordedLedger(options), false)).report;

describe("the markdown report", () => {
  test("lists unchanged and not-updated contracts under the summary, and updated ones only in the table", async () => {
    const clean = pin(syntheticContractId("clean"), syntheticHash("clean"), { label: "clean one" });
    const missing = pin(syntheticContractId("missing"), syntheticHash("missing"), { label: "missing one" });
    const report = await plan(validateLockfile(lockfileOf([named("diff-aquarius.json"), clean, missing])));
    const md = formatUpdateMarkdown(report);
    const summary = md.slice(md.indexOf("## Summary"), md.indexOf("## Warnings"));
    expect(summary).toContain(AQUARIUS_ROUTER);
    expect(summary).toContain("Not updated:");
    expect(summary).toContain("missing one");
    expect(summary).toContain("does not exist on the ledger");
    expect(summary.split("\n").filter((line) => line.startsWith("| `"))).toHaveLength(1);
  });

  test("a clean contract is listed as unchanged", async () => {
    const report = await plan(lockfileOf([pin(AQUARIUS_ROUTER, ROUTER_HASH)]));
    expect(report.summary).toMatchObject({ updated: 0, unchanged: 1 });
    expect(formatUpdateMarkdown(report)).toContain(`Unchanged: \`${AQUARIUS_ROUTER}\`.`);
  });

  test("with nothing flagged there is no banner, and the warnings section says None", async () => {
    const md = formatUpdateMarkdown(await plan(lockfileOf([named("diff-aquarius.json")])));
    expect(md).not.toContain("> Warning:");
    expect(md).toContain("## Warnings\n\nNone.");
  });

  test("an unavailable location is a warning, with the hints of the pin, and says no transaction was guessed", async () => {
    const report = await plan(lockfileOf([named("diff-aquarius.json")]), { events: [] });
    const md = formatUpdateMarkdown(report);
    expect(md).toContain("the upgrade transaction is unavailable");
    expect(md).toContain("Upgrade location: unavailable.");
    expect(md).toContain("Ledger hints from the pin: instance 65000000, code 64577662.");
    expect(md).toContain("| unavailable | unavailable |");
    expect(report.contracts[0]?.outcome).toBe("updated");
  });

  test("a digest-only pin gets a no-classification warning", async () => {
    const entry = named("diff-aquarius.json");
    const md = formatUpdateMarkdown(await plan(lockfileOf([{ ...entry, interface: { digest: entry.interface.digest } }])));
    expect(md).toContain("no interface classification (pinned side unavailable");
    expect(md).toContain("| interface stored as | digest only | digest only |");
  });

  test("table cells are escaped so a label cannot break the table", async () => {
    const entry = { ...named("diff-aquarius.json"), label: "a | b" };
    const md = formatUpdateMarkdown(await plan(lockfileOf([entry])));
    expect(md).toContain("| `a \\| b` |");
  });
});

describe("the console and json formats", () => {
  test("text lists updated, then not updated, then unchanged, and ends with the proposal statement", async () => {
    const missing = pin(syntheticContractId("missing"), syntheticHash("missing"));
    const clean = pin(AQUARIUS_ROUTER, ROUTER_HASH);
    const report = await plan(validateLockfile(lockfileOf([named("diff-soroswap.json"), missing, clean])));
    const text = formatUpdateText(report);
    const lines = text.split("\n");
    const at = (prefix: string): number => lines.findIndex((line) => line.startsWith(prefix));
    expect(at("updated")).toBeLessThan(at("not updated"));
    expect(at("not updated")).toBeLessThan(at("unchanged"));
    expect(text).toContain("3 contracts: 1 updated, 1 unchanged, 1 not updated");
    expect(text).toContain("(flagged for review)");
    expect(text).toContain(`upgrade at ledger 65628395, transaction a63e8e58`);
    expect(lines[lines.length - 2]).toBe(report.statement);
  });

  test("text says when the upgrade has no event or no location", async () => {
    const text = formatUpdateText(await plan(lockfileOf([named("diff-aquarius.json")]), { events: [] }));
    expect(text).toContain("upgrade location unavailable: no upgrade event");
  });

  test("json is the report, with sorted structure intact", async () => {
    const report = await plan(lockfileOf([named("diff-aquarius.json")]));
    expect(JSON.parse(formatUpdateJson(report))).toEqual(JSON.parse(JSON.stringify(report)));
    expect(formatUpdateJson(report).endsWith("\n")).toBe(true);
  });

  test("the formats are text and json only", () => {
    expect(isUpdateFormat("text")).toBe(true);
    expect(isUpdateFormat("json")).toBe(true);
    expect(isUpdateFormat("md")).toBe(false);
  });
});
