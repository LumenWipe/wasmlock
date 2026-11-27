import { describe, expect, test } from "bun:test";
import { EXEMPT, findViolations, trackedTextFiles } from "../scripts/guard-names.ts";

const org = ["Lumen", "Wipe"].join("");
const dash = String.fromCharCode(0x2014);
const files = (entries: Record<string, string>): ReadonlyMap<string, string> => new Map(Object.entries(entries));

describe("guard", () => {
  test("allows the repository URL and nothing else of the organization", () => {
    expect(findViolations(files({ "README.md": `see https://github.com/${org}/wasmlock#readme\n` }))).toEqual([]);
    expect(findViolations(files({ "README.md": `https://github.com/${org}/other\n` }))).toHaveLength(1);
    expect(findViolations(files({ "src/a.ts": `// built for ${org.toUpperCase()}\n` }))).toEqual([
      { file: "src/a.ts", line: 1, label: "organization name" },
    ]);
    expect(findViolations(files({ "a.md": `x\n${org.toLowerCase()}.com\n` }))[0]?.line).toBe(2);
  });

  test("allows the uses reference to the action and nothing else of the organization", () => {
    expect(findViolations(files({ "examples/check.yml": `      - uses: ${org}/wasmlock@${"0".repeat(40)} # v1.0.0\n` }))).toEqual([]);
    expect(findViolations(files({ "examples/check.yml": `      - uses: ${org}/other@${"0".repeat(40)}\n` }))).toHaveLength(1);
  });

  test("scans the action, its glue and the examples", () => {
    const scanned = [...trackedTextFiles().keys()];
    expect(scanned).toContain("action.yml");
    expect(scanned.some((file) => file.startsWith("action/"))).toBe(true);
    expect(scanned.some((file) => file.startsWith("examples/"))).toBe(true);
    expect(scanned).toContain(".github/zizmor.yml");
  });

  test("flags em dashes and attribution", () => {
    expect(findViolations(files({ "a.md": `a ${dash} b` }))).toHaveLength(1);
    expect(findViolations(files({ "a.md": ["Co-Authored", "-By: someone"].join("") }))).toHaveLength(1);
    expect(findViolations(files({ "a.md": ["Gener", "ated with a tool"].join("") }))).toHaveLength(1);
  });

  test("does not read the notices file, whose license texts are the authors' own", () => {
    expect(EXEMPT.has("THIRD_PARTY_NOTICES.txt")).toBe(true);
    expect(EXEMPT.has("README.md")).toBe(false);
  });

  test("requires the package name", () => {
    expect(findViolations(files({ "package.json": '{"name":"wasmlock"}' }))).toEqual([]);
    expect(findViolations(files({ "package.json": '{"name":"other"}' }))).toHaveLength(1);
  });
});
