import { describe, expect, test } from "bun:test";
import { EXIT, exitCodeOf, type Status } from "../src/exit.ts";

describe("exitCodeOf", () => {
  const cases: readonly [readonly Status[], 0 | 1 | 2 | 3][] = [
    [[], 0],
    [["clean"], 0],
    [["clean", "clean"], 0],
    [["drift"], 1],
    [["pending"], 2],
    [["incomplete"], 3],
    [["clean", "incomplete"], 3],
    [["clean", "pending"], 2],
    [["incomplete", "pending"], 2],
    [["pending", "incomplete"], 2],
    [["incomplete", "drift"], 1],
    [["pending", "drift"], 1],
    [["incomplete", "pending", "drift", "clean"], 1],
    [["clean", "clean", "incomplete", "clean"], 3],
  ];
  for (const [statuses, code] of cases) {
    test(`${statuses.join(",") || "no contracts"} exits ${String(code)}`, () => {
      expect(exitCodeOf(statuses)).toBe(code);
    });
  }

  test("incomplete is never 0, and 4 is reserved for usage errors", () => {
    expect(exitCodeOf(["incomplete"])).not.toBe(EXIT.clean);
    const all: Status[][] = [["clean"], ["drift"], ["pending"], ["incomplete"], ["clean", "drift"]];
    for (const statuses of all) expect(exitCodeOf(statuses)).not.toBe(EXIT.usage);
  });

  test("accepts any iterable", () => {
    expect(exitCodeOf(new Set<Status>(["pending"]))).toBe(2);
  });
});
