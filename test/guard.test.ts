import { describe, expect, test } from "bun:test";
import { findViolations } from "../scripts/guard-names.ts";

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

  test("flags em dashes and attribution", () => {
    expect(findViolations(files({ "a.md": `a ${dash} b` }))).toHaveLength(1);
    expect(findViolations(files({ "a.md": ["Co-Authored", "-By: someone"].join("") }))).toHaveLength(1);
    expect(findViolations(files({ "a.md": ["Gener", "ated with a tool"].join("") }))).toHaveLength(1);
  });

  test("requires the package name", () => {
    expect(findViolations(files({ "package.json": '{"name":"wasmlock"}' }))).toEqual([]);
    expect(findViolations(files({ "package.json": '{"name":"other"}' }))).toHaveLength(1);
  });
});
