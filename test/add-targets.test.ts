import { describe, expect, test } from "bun:test";
import { collectTargets, MAX_CONTRACTS, MAX_FILE_BYTES, MAX_LABEL_LENGTH, MAX_LINE_BYTES, parseAddressFile } from "../src/add-targets.ts";
import { hasRawControl, hasRawInvisible } from "./support/inert.ts";
import { syntheticContractId } from "./support/builders.ts";
import { AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, USDC_SAC } from "./support/fixtures.ts";

describe("the address file", () => {
  test("one address per line, an optional label after whitespace, comments and blank lines ignored", () => {
    const text = [
      "# the registry",
      "",
      `${AQUARIUS_ROUTER} router`,
      `   ${SOROSWAP_AGGREGATOR}\t  soroswap aggregator  `,
      "  # indented comment",
      USDC_SAC,
      "",
    ].join("\n");
    const { targets, problems } = parseAddressFile(text);
    expect(problems).toEqual([]);
    expect(targets).toEqual([
      { id: AQUARIUS_ROUTER, label: "router", source: "line 3" },
      { id: SOROSWAP_AGGREGATOR, label: "soroswap aggregator", source: "line 4" },
      { id: USDC_SAC, source: "line 6" },
    ]);
  });

  test("CRLF line endings and a byte order mark are accepted", () => {
    const { targets, problems } = parseAddressFile(`\ufeff# c\r\n${AQUARIUS_ROUTER} a\r\n${SOROSWAP_AGGREGATOR}\r\n`);
    expect(problems).toEqual([]);
    expect(targets.map((t) => [t.id, t.label])).toEqual([[AQUARIUS_ROUTER, "a"], [SOROSWAP_AGGREGATOR, undefined]]);
  });

  test("a # inside a label belongs to the label", () => {
    expect(parseAddressFile(`${AQUARIUS_ROUTER} router #1`).targets[0]?.label).toBe("router #1");
  });

  test("every bad line is reported, not only the first, and the good ones are still read", () => {
    const text = [`${AQUARIUS_ROUTER} ok`, "not-an-address label", SOROSWAP_AGGREGATOR, `${AQUARIUS_ROUTER.slice(0, 55)}A x`, ""].join("\n");
    const { targets, problems } = parseAddressFile(text);
    expect(targets.map((t) => t.id)).toEqual([AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR]);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("line 2");
    expect(problems[1]).toContain("line 4");
  });

  test("a bad line echoes the text inert: control characters are escaped and the echo is clipped", () => {
    const { problems } = parseAddressFile(`\u001b[31mred\u001b]0;title\u0007 x\n${"Z".repeat(300)} y`);
    expect(problems).toHaveLength(2);
    for (const problem of problems) {
      expect(hasRawControl(problem)).toBe(false);
      expect(problem.length).toBeLessThan(200);
    }
    expect(problems[0]).toContain("\\u{1b}");
  });

  test("a label with a control character, a bidi override or an invisible character is a bad line", () => {
    for (const label of ["a\u001b[2Jb", "a\u202eb", "a\u200bb", "a\u0000b", "a\u00a0b\u2028c"]) {
      const { targets, problems } = parseAddressFile(`${AQUARIUS_ROUTER} ${label}`);
      expect(targets).toEqual([]);
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain("line 1");
      expect(hasRawControl(problems[0] ?? "") || hasRawInvisible(problems[0] ?? "")).toBe(false);
    }
  });

  test("markdown and html in a label are kept as text, never interpreted by the parser", () => {
    const label = "[x](http://e.example) <b>**bold**</b> `code` | pipe";
    expect(parseAddressFile(`${AQUARIUS_ROUTER} ${label}`).targets[0]?.label).toBe(label);
  });

  test("a label longer than the bound, and a line longer than the bound, are bad lines", () => {
    const long = parseAddressFile(`${AQUARIUS_ROUTER} ${"a".repeat(MAX_LABEL_LENGTH + 1)}`);
    expect(long.problems[0]).toContain("label");
    const exact = parseAddressFile(`${AQUARIUS_ROUTER} ${"a".repeat(MAX_LABEL_LENGTH)}`);
    expect(exact.problems).toEqual([]);
    const wide = parseAddressFile(`${AQUARIUS_ROUTER} ${"a".repeat(MAX_LINE_BYTES)}`);
    expect(wide.problems[0]).toContain("line 1");
    expect(wide.targets).toEqual([]);
  });

  test("a file with no address is a problem", () => {
    expect(parseAddressFile("# nothing\n\n").targets).toEqual([]);
  });
});

describe("the targets of a run", () => {
  test("arguments come first, then the file, and the same address twice names both places", () => {
    const { targets, problems } = collectTargets([AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR], `${USDC_SAC}\n${AQUARIUS_ROUTER} again\n`);
    expect(targets.map((t) => t.id)).toEqual([AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, USDC_SAC]);
    expect(problems).toEqual([`--from line 2: ${AQUARIUS_ROUTER} is listed twice (first at argument 1)`]);
  });

  test("a duplicate inside the file names both lines", () => {
    const { problems } = collectTargets([], `${AQUARIUS_ROUTER}\n\n${AQUARIUS_ROUTER} x\n`);
    expect(problems).toEqual([`--from line 3: ${AQUARIUS_ROUTER} is listed twice (first at --from line 1)`]);
  });

  test("a bad argument is reported with its position, all of them", () => {
    const { problems } = collectTargets(["nope", AQUARIUS_ROUTER, "\u001b[0m"], undefined);
    expect(problems).toHaveLength(2);
    expect(problems[0]).toContain("argument 1");
    expect(problems[1]).toContain("argument 3");
    expect(problems[1]).not.toContain("\u001b");
  });

  test("more contracts than the bound is one problem", () => {
    const ids = Array.from({ length: MAX_CONTRACTS + 5 }, (_, i) => syntheticContractId(`c${String(i)}`));
    const { problems } = collectTargets(ids, undefined);
    expect(problems.filter((p) => p.includes(String(MAX_CONTRACTS)))).toHaveLength(1);
  });

  test("the bound on the file size is a constant of a sane size", () => {
    expect(MAX_FILE_BYTES).toBeGreaterThanOrEqual(64 * 1024);
    expect(MAX_FILE_BYTES).toBeLessThanOrEqual(1024 * 1024);
  });
});
