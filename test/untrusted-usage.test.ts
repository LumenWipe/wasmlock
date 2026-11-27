import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";

/**
 * A formatter must take every string a contract, a lockfile edit or an RPC provider controls
 * through the renderers of `src/untrusted.ts`. This reads the formatter sources and fails for a
 * line that reads such a field without going through one of them. A line that is safe for another
 * reason is listed in `TRUSTED_LINES` with the reason.
 */

const FORMATTERS = ["src/diff-format.ts", "src/update-report.ts", "src/check-format.ts"] as const;

/** The fields that can hold text from a contract, a provider or an edited lockfile. */
const RISKY = /\.(message|reasons?|notes?|label|values|old|new|tag|owner|name|functionName|closedAt|id|kind|hash|createdAt|functions|statement)\b|\b(value|reason|note)\b/;

const RENDERERS = /\b(forTerminal|forMarkdown|textForTerminal|textForMarkdown|messageForTerminal|messageForMarkdown|reasonsMd|render|code)\(/;

/** Lines that read a risky-looking field and are safe, by the reason given. */
const TRUSTED_LINES: ReadonlyMap<string, string> = new Map([
  ["report.contract.id", "a contract address, validated as a strkey"],
  ["item.id", "a contract address, validated as a strkey"],
  ["contract.id", "a contract address, validated as a strkey"],
  ["report.statement", "a fixed statement"],
  ["state.statement", "a fixed statement"],
  ["removal.kind", "one of four fixed words"],
  ["event.txHash", "validated as 64 hex characters"],
  ["step.txHash", "validated as 64 hex characters"],
  ["pin.wasmHash", "a hash"],
  ["after?.wasmHash", "a hash"],
  ["before.wasmHash", "a hash"],
  ["info.hash", "a hash"],
  ["info.source", "a strkey"],
  ["info.operationSource", "a strkey"],
  ["feeBump.feeSource", "a strkey"],
  ["item.address", "a strkey"],
  ["account.address", "a strkey"],
  ["signer.key", "a strkey"],
  ["item.kind", "one of three fixed words"],
  ["contract.live.reach", "passed to describeReach, which renders the tag"],
  ["info.createdAt", "an ISO time the tool formatted itself"],
  ["call.contractId", "a strkey"],
  ["call.type", "an XDR enumeration name"],
  ["pin.interfaceDigest", "a digest"],
  ["location.event", "only numbers and a hash are read from it"],
  ["outcome.rule", "a rule name, validated against a fixed pattern"],
  ["outcome.candidateHash", "a hash"],
  ["change.field", "one of four fixed words"],
  ["step.from.hash", "a hash, validated as hex"],
  ["step.to.hash", "a hash, validated as hex"],
  ["report.pinnedHash", "a hash"],
  ["report.liveHash", "a hash"],
  ["report.candidateHash", "a hash"],
  ["uses.source", "one of three fixed words"],
  ["account.roles", "fixed words"],
  ["change.classification", "one of five fixed words"],
  ["info.nesting", "a fixed note"],
  ["row.label", "a fixed column name"],
]);

function riskyReads(source: string): { readonly line: string; readonly number: number }[] {
  const out: { line: string; number: number }[] = [];
  source.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (line.startsWith("//") || line.startsWith("*") || line.startsWith("/*") || line.startsWith("import ") || line.startsWith("export type")) return;
    if (!RISKY.test(line)) return;
    if (!line.includes("`") && !line.includes("lines.push") && !line.includes("out.push")) return;
    if (RENDERERS.test(line)) return;
    const reads = [...line.matchAll(/[A-Za-z_?.]+\.(?:message|reasons?|notes?|label|values|old|new|tag|owner|name|functionName|closedAt|id|kind|hash|createdAt|functions|statement)\b/g)].map((match) => match[0]);
    if (reads.length === 0 && !/\b(value|reason|note)\b/.test(line)) return;
    if (reads.length > 0 && reads.every((read) => [...TRUSTED_LINES.keys()].some((trusted) => read.endsWith(trusted)))) return;
    out.push({ line, number: index + 1 });
  });
  return out;
}

describe("formatters read untrusted fields only through the renderers", () => {
  for (const file of FORMATTERS) {
    test(file, () => {
      const source = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
      expect(riskyReads(source)).toEqual([]);
    });
  }

  test("the check catches a formatter that interpolates a message or a reason as it is", () => {
    const bad = ["lines.push(`  [${tag(change)}] ${change.message}`);", "lines.push(`  ${reason}`);", "const label = ` (${report.contract.label})`;", "lines.push(`note: ${item.note}`);"];
    for (const line of bad) expect(riskyReads(line)).toHaveLength(1);
    expect(riskyReads("lines.push(`  ${textForTerminal(reason)}`);")).toEqual([]);
  });

  test("an error message that echoes a ledger or provider value is built with compose, and nothing else", () => {
    const sources = ["check", "diff", "diff-pending", "entry", "update"].map((name) => ({ name, text: readFileSync(new URL(`../src/${name}.ts`, import.meta.url), "utf8") }));
    for (const { name, text } of sources) {
      text.split("\n").forEach((line, index) => {
        if (/\$\{[^}]*\berror\.message\}/.test(line) || /\$\{[^}]*\.error\.message\}/.test(line)) {
          expect([name, index + 1, line.includes("compose(") && line.includes("untrusted(")]).toEqual([name, index + 1, true]);
        }
      });
    }
  });
});
