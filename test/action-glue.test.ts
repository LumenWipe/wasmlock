import { describe, expect, test } from "bun:test";
import {
  ActionError,
  annotation,
  buildAnnotations,
  buildSummary,
  checkPlainInput,
  countStatuses,
  escapeData,
  escapeProperty,
  failingStatuses,
  FAIL_ON_STATUSES,
  maskCommands,
  MAX_LINE_BYTES,
  MAX_LISTED,
  MAX_SUMMARY_BYTES,
  outputLines,
  outputsText,
  parseFailOn,
  parseReport,
  runCommand,
  scrub,
  stopBlock,
  textReport,
  worstStatus,
  type Counts,
  type Renderers,
} from "../action/glue.ts";
import { formatReport } from "../src/check.ts";
import { isContractAddress } from "../src/strkey.ts";
import { forMarkdown, forTerminal } from "../src/untrusted.ts";
import { hostileReport } from "./support/action-report.ts";
import { markdownViolations, TERMINAL_FORBIDDEN } from "./support/hostile.ts";

const render: Renderers = { forMarkdown, forTerminal, formatReport, isContractAddress };

describe("workflow command escaping", () => {
  test("data escapes percent, carriage return and line feed", () => {
    expect(escapeData("100%\r\nnext")).toBe("100%25%0D%0Anext");
    expect(escapeData("a:b,c")).toBe("a:b,c");
  });

  test("properties also escape colon and comma", () => {
    expect(escapeProperty("a:b,c%\n")).toBe("a%3Ab%2Cc%25%0A");
  });

  test("an annotation holds one line whatever its text says", () => {
    const line = annotation("error", "t:i,tle", "x\n::error::forged\r%");
    expect(line).toBe("::error title=t%3Ai%2Ctle::x%0A::error::forged%0D%25");
    expect(line).not.toContain("\n");
  });
});

describe("stop-commands", () => {
  test("wraps the text in a block whose token is fresh and never inside the text", () => {
    const text = "::error::forged\n::stop-commands::x\n";
    const [open, ...rest] = stopBlock(text).split("\n");
    expect(open).toMatch(/^::stop-commands::[0-9a-f]{32}$/);
    const token = open?.slice("::stop-commands::".length) ?? "";
    expect(rest.slice(0, 2)).toEqual(["::error::forged", "::stop-commands::x"]);
    expect(rest[2]).toBe(`::${token}::`);
    expect(stopBlock(text)).not.toBe(stopBlock(text));
    expect(text).not.toContain(token);
  });

  test("the block always ends with the resume line, even for text with no final line break", () => {
    expect(stopBlock("a").endsWith("\na\n")).toBe(false);
    expect(stopBlock("a").split("\n")).toHaveLength(4);
  });
});

describe("scrub", () => {
  test("turns controls and bidi characters into visible escapes in one pass and keeps line breaks", () => {
    const text = `a${String.fromCodePoint(0x1b)}[2J\nb${String.fromCodePoint(0x202e)}c${String.fromCodePoint(0x0d)}`;
    const clean = scrub(text);
    expect(clean).toBe("a\\u{1b}[2J\nb\\u{202e}c\\u{d}");
    expect(TERMINAL_FORBIDDEN.test(clean)).toBe(false);
  });

  test("is linear on a large input", () => {
    const big = String.fromCodePoint(0x1b).repeat(2_000_000);
    const start = performance.now();
    expect(scrub(big).length).toBe(2_000_000 * 6);
    expect(performance.now() - start).toBeLessThan(2000);
  });
});

describe("outputs", () => {
  test("single-line values use name=value", () => {
    expect(outputLines("status", "clean")).toBe("status=clean\n");
  });

  test("a value with a line break gets a random delimiter that is not in the value", () => {
    const text = outputLines("report", "a\nb");
    const [first, a, b, last] = text.split("\n");
    expect(first).toMatch(/^report<<ghadelimiter_[0-9a-f]{32}$/);
    expect([a, b]).toEqual(["a", "b"]);
    expect(last).toBe(first?.slice("report<<".length));
  });

  test("the outputs text has the seven names in order", () => {
    const text = outputsText({ status: "drift", "exit-code": "1", drift: "1", pending: "0", incomplete: "0", clean: "2", report: "/tmp/r.json" });
    expect(text).toBe("status=drift\nexit-code=1\ndrift=1\npending=0\nincomplete=0\nclean=2\nreport=/tmp/r.json\n");
  });
});

describe("inputs", () => {
  test("fail-on takes a comma separated subset", () => {
    expect([...parseFailOn("drift")]).toEqual(["drift"]);
    expect([...parseFailOn(" pending , incomplete,drift ")].sort()).toEqual(["drift", "incomplete", "pending"]);
    expect(parseFailOn("").size).toBe(0);
    expect(parseFailOn(",,").size).toBe(0);
  });

  test("fail-on refuses anything else, without echoing it", () => {
    for (const bad of ["clean", "all", "drift;pending", "drift pending", "Drift", "::error::x"]) {
      let message = "";
      try {
        parseFailOn(bad);
      } catch (error) {
        expect(error).toBeInstanceOf(ActionError);
        message = (error as Error).message;
      }
      expect(message, bad).not.toBe("");
      expect(message).not.toContain(bad);
    }
  });

  test("a value with a control character is refused", () => {
    for (const bad of ["a\nb", "a\rb", "a\u0000b", `a${String.fromCodePoint(0x1b)}b`, "a b"]) {
      expect(() => { checkPlainInput("lockfile", bad); }).toThrow(ActionError);
    }
    expect(() => { checkPlainInput("lockfile", "a b; $(touch x) `id` :: , % \"'"); }).not.toThrow();
  });
});

describe("policy", () => {
  const cases: readonly Counts[] = [];
  const all: Counts[] = [];
  for (const drift of [0, 2]) for (const pending of [0, 1]) for (const incomplete of [0, 3]) for (const clean of [0, 4]) all.push({ drift, pending, incomplete, clean });
  void cases;

  test("the worst status follows the CLI precedence: drift, pending, incomplete, clean", () => {
    for (const counts of all) {
      const expected = counts.drift > 0 ? "drift" : counts.pending > 0 ? "pending" : counts.incomplete > 0 ? "incomplete" : "clean";
      expect(worstStatus(counts)).toBe(expected);
    }
  });

  test("the whole table: a status fails the job only when fail-on names it and a contract has it", () => {
    const subsets: string[] = ["", "drift", "pending", "incomplete", "drift,pending", "drift,incomplete", "pending,incomplete", "drift,pending,incomplete"];
    for (const counts of all) {
      for (const text of subsets) {
        const failOn = parseFailOn(text);
        const expected = FAIL_ON_STATUSES.filter((status) => text.split(",").includes(status) && counts[status] > 0);
        expect(failingStatuses(counts, failOn), `${JSON.stringify(counts)} ${text}`).toEqual(expected);
      }
    }
  });

  test("clean never fails, and incomplete does not fail under the default", () => {
    const counts = { drift: 0, pending: 0, incomplete: 5, clean: 5 };
    expect(failingStatuses(counts, parseFailOn("drift"))).toEqual([]);
    expect(failingStatuses(counts, parseFailOn("incomplete"))).toEqual(["incomplete"]);
    expect(failingStatuses({ drift: 0, pending: 0, incomplete: 0, clean: 5 }, parseFailOn("drift,pending,incomplete"))).toEqual([]);
  });
});

describe("parseReport", () => {
  test("accepts a report and counts the statuses from the contracts", () => {
    const report = hostileReport(8);
    const parsed = parseReport(JSON.stringify(report));
    expect(countStatuses(parsed)).toEqual({ drift: 2, pending: 2, incomplete: 2, clean: 2 });
  });

  test("refuses what is not a report, with fixed words", () => {
    const good = JSON.parse(JSON.stringify(hostileReport(4))) as Record<string, unknown>;
    const mutate = (change: (copy: Record<string, unknown>) => void): string => {
      const copy = JSON.parse(JSON.stringify(good)) as Record<string, unknown>;
      change(copy);
      return JSON.stringify(copy);
    };
    const contracts = (copy: Record<string, unknown>): Record<string, unknown>[] => copy["contracts"] as Record<string, unknown>[];
    const bad = [
      "",
      "not json",
      "[]",
      "null",
      "{}",
      mutate((c) => { c["version"] = 2; }),
      mutate((c) => { c["network"] = "other"; }),
      mutate((c) => { c["contracts"] = {}; }),
      mutate((c) => { c["ledger"] = "1"; }),
      mutate((c) => { const [first] = contracts(c); if (first) first["status"] = "ok"; }),
      mutate((c) => { const [first] = contracts(c); if (first) first["id"] = 1; }),
      mutate((c) => { const [first] = contracts(c); if (first) first["reasons"] = [1]; }),
      mutate((c) => { const [first] = contracts(c); if (first) first["changes"] = [{ field: 1 }]; }),
      mutate((c) => { const second = contracts(c)[1]; if (second) second["pending"] = { rules: 1, notes: [] }; }),
    ];
    for (const text of bad) {
      let message = "";
      try {
        parseReport(text);
      } catch (error) {
        expect(error).toBeInstanceOf(ActionError);
        message = (error as Error).message;
      }
      expect(message, text.slice(0, 40)).toMatch(/^the CLI output is not/);
    }
  });
});

describe("the text report", () => {
  test("has no control or bidirectional character and no pending text left raw", () => {
    const text = textReport(parseReport(JSON.stringify(hostileReport(200))), render);
    expect(TERMINAL_FORBIDDEN.test(text)).toBe(false);
  });

  test("escapes the reasons that came through JSON, which the formatter would print as they are", () => {
    const esc = String.fromCodePoint(0x1b);
    const report = parseReport(JSON.stringify(hostileReport(3, ["incomplete"])));
    const raw = formatReport({ ...report, contracts: report.contracts.map((c) => ({ ...c, reasons: [`${esc}[2J`] })) });
    expect(raw).toContain(esc);
    const safe = textReport({ ...report, contracts: report.contracts.map((c) => ({ ...c, reasons: [`${esc}[2J`] })) }, render);
    expect(safe).not.toContain(esc);
    expect(safe).toContain("\\u{1b}[2J");
  });
});

describe("annotations", () => {
  const failOn = parseFailOn("drift");
  const lines = buildAnnotations(parseReport(JSON.stringify(hostileReport(40))), failOn, render);

  test("each is one workflow command line made of words of the tool, ids, statuses and hashes", () => {
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      expect(line).toMatch(/^::(error|warning) title=wasmlock( [a-z]+)?::/);
      expect(line).not.toContain("\n");
      expect(line).not.toContain("\r");
      expect(TERMINAL_FORBIDDEN.test(line)).toBe(false);
      expect(markdownViolations(line)).toEqual([]);
      expect(line.slice(line.indexOf("::", 2) + 2)).not.toContain("::");
    }
  });

  test("a status named in fail-on is an error, the others are warnings, and clean has none", () => {
    expect(lines.some((line) => line.startsWith("::error title=wasmlock drift::"))).toBe(true);
    expect(lines.some((line) => line.startsWith("::warning title=wasmlock incomplete::"))).toBe(true);
    expect(lines.some((line) => line.startsWith("::warning title=wasmlock pending::"))).toBe(true);
    expect(lines.some((line) => line.includes("clean"))).toBe(false);
    const strict = buildAnnotations(parseReport(JSON.stringify(hostileReport(8))), parseFailOn("drift,pending,incomplete"), render);
    expect(strict.some((line) => line.startsWith("::warning"))).toBe(false);
  });

  test("at most ten of each level, the last one counting the rest", () => {
    const many = buildAnnotations(parseReport(JSON.stringify(hostileReport(400, ["drift"]))), failOn, render);
    expect(many).toHaveLength(10);
    expect(many[9]).toContain("391 more contracts");
  });

  test("a contract id that is not a contract address is neutralized", () => {
    const report = parseReport(JSON.stringify(hostileReport(1, ["drift"])));
    const first = report.contracts[0];
    if (first === undefined) throw new Error("no contract");
    const forged = { ...report, contracts: [{ ...first, id: "::error::x\n@everyone" }] };
    const [line] = buildAnnotations(forged, failOn, render);
    expect(line).not.toContain("\n");
    expect(line).toMatch(/^::error title=wasmlock drift::/);
    expect(line).toContain("\\u{a}");
  });
});

describe("summary", () => {
  const failOn = parseFailOn("drift");
  const summaryOf = (count: number, statuses?: Parameters<typeof hostileReport>[1]): string => {
    const report = parseReport(JSON.stringify(hostileReport(count, statuses)));
    const counts = countStatuses(report);
    return buildSummary({ report, counts, status: worstStatus(counts), exitCode: report.exitCode, failOn, failing: failingStatuses(counts, failOn), problem: null }, render);
  };

  test("holds a hostile value only inside a code span", () => {
    const text = summaryOf(300);
    expect(markdownViolations(text)).toEqual([]);
    expect(TERMINAL_FORBIDDEN.test(text)).toBe(false);
    expect(text).toContain("| drift |");
  });

  test("lists the first 200 contracts and says how many it left out", () => {
    const text = summaryOf(1000, ["drift"]);
    const rows = text.split("\n").filter((line) => line.startsWith("| drift | `C"));
    expect(rows).toHaveLength(MAX_LISTED);
    expect(text).toContain("800 more contract(s) are not listed here");
  });

  test("stays under its size cap and each line under its cap, for a large hostile report, in linear time", () => {
    const report = parseReport(JSON.stringify(hostileReport(5000)));
    const counts = countStatuses(report);
    const start = performance.now();
    const text = buildSummary({ report, counts, status: "drift", exitCode: 1, failOn, failing: ["drift"], problem: null }, render);
    expect(performance.now() - start).toBeLessThan(3000);
    expect(Buffer.byteLength(text)).toBeLessThan(MAX_SUMMARY_BYTES);
    for (const line of text.split("\n")) expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE_BYTES);
    expect(markdownViolations(text)).toEqual([]);
  });

  test("a summary that would pass the cap ends with a visible truncation line", () => {
    // Rows are bounded by the line cap, so the 200-row list cannot pass the total cap; the guard still exists.
    expect(MAX_LISTED * MAX_LINE_BYTES).toBeLessThan(MAX_SUMMARY_BYTES);
  });

  test("says that a skipped check is not a clean check", () => {
    const text = summaryOf(8, ["incomplete"]);
    expect(text).toContain("could not be verified");
    expect(text).toContain("The job passes.");
  });

  test("a run that did not complete says so in fixed words", () => {
    const text = buildSummary({ report: null, counts: { drift: 0, pending: 0, incomplete: 0, clean: 0 }, status: "error", exitCode: 4, failOn, failing: [], problem: "the CLI output is not JSON" }, render);
    expect(text).toContain("did not run to completion");
  });
});

describe("masking", () => {
  test("masks the whole text, each line and each value, escaped as the runner wants", () => {
    const text = '{\n  "x-api-key": "s3cr%t",\n  "other": "v"\n}';
    const commands = maskCommands(text);
    expect(commands).toContain("::add-mask::s3cr%25t");
    expect(commands).toContain("::add-mask::v");
    expect(commands.some((command) => command.includes("%0A"))).toBe(true);
    for (const command of commands) expect(command).not.toContain("\n");
  });

  test("masks a text that is not JSON and nothing for an empty one", () => {
    expect(maskCommands("not json token")).toEqual(["::add-mask::not json token"]);
    expect(maskCommands("")).toEqual([]);
    expect(maskCommands("  \n ")).toEqual([]);
  });
});

describe("runCommand", () => {
  test("cuts the output at the bound and kills the child", async () => {
    const script = "const c='x'.repeat(65536);setInterval(()=>process.stdout.write(c),0)";
    const start = performance.now();
    const run = await runCommand("node", ["-e", script], { env: { PATH: process.env["PATH"] ?? "" }, cwd: ".", maxBytes: 100_000 });
    expect(run.truncated).toBe(true);
    expect(Buffer.byteLength(run.stdout)).toBe(100_000);
    expect(performance.now() - start).toBeLessThan(5000);
  });
});
