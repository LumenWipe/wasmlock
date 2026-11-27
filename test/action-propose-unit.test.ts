import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { ActionError } from "../action/glue.ts";
import { branchName, comparable, displayNames, fitBody, MAX_BODY, parseProposeInputs, reduceLabel, resolveLockfile, RULES_FILE_NAME } from "../action/propose.ts";
import { RULES_FILE_NAME as CLI_RULES_FILE_NAME } from "../src/rules.ts";
import { hostileReport, HOSTILE_TEXT } from "./support/action-report.ts";
import { disposeAll, tempDir } from "./support/propose.ts";

afterEach(disposeAll);

describe("the label of a title", () => {
  test("is reduced to letters, digits, spaces, dots, underscores and hyphens, at most 40 characters", () => {
    expect(reduceLabel("aquarius-router")).toBe("aquarius-router");
    expect(reduceLabel("My Pool v2.1_final")).toBe("My Pool v2.1_final");
    expect(reduceLabel("@everyone [x](https://example.invalid) `a` #12 | <b>")).toBe("everyone xhttpsexample.invalid a 12 b");
    expect(reduceLabel("::error::forged\n::stop-commands::x")).toBe("errorforgedstop-commandsx");
    expect(reduceLabel("a".repeat(100))).toHaveLength(40);
    expect(reduceLabel(`${"a".repeat(39)} b`)).toBe("a".repeat(39));
    expect(reduceLabel("  lots   of    space  ")).toBe("lots of space");
    expect(reduceLabel(`${String.fromCodePoint(0x202e)}${String.fromCodePoint(0x200b)}!!!`)).toBe("");
    expect(reduceLabel(null)).toBe("");
    for (const text of HOSTILE_TEXT) expect(reduceLabel(text), text).toMatch(/^[A-Za-z0-9 ._-]{0,40}$/);
  });

  test("a hostile label of a million characters is reduced in linear time", () => {
    const start = performance.now();
    expect(reduceLabel("!@#".repeat(400_000))).toBe("");
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("falls back to the short id when empty, and when two contracts would share it", () => {
    const report = hostileReport(4, ["drift"]);
    const [a, b, c, d] = report.contracts;
    if (a === undefined || b === undefined || c === undefined || d === undefined) throw new Error("contracts");
    const named = displayNames({ ...report, contracts: [{ ...a, label: "same" }, { ...b, label: "same" }, { ...c, label: "!!!" }, { ...d, label: "unique" }] });
    expect(named.get(a.id)).toBe(a.id.slice(0, 8));
    expect(named.get(b.id)).toBe(b.id.slice(0, 8));
    expect(named.get(c.id)).toBe(c.id.slice(0, 8));
    expect(named.get(d.id)).toBe("unique");
  });
});

describe("a description", () => {
  const notice = "The report was cut here";

  test("under the cap is kept as it is", () => {
    expect(fitBody("short", "\n\ntail")).toBe("short\n\ntail");
    expect(fitBody("x".repeat(MAX_BODY - 5), "12345")).toHaveLength(MAX_BODY);
  });

  test("over the cap is cut on a line boundary, says so, and keeps the last line", () => {
    const lines = Array.from({ length: 20_000 }, (_, i) => `| row ${String(i).padStart(6, "0")} | \`code ${String(i)}\` |`);
    const main = `${lines.join("\n")}\n`;
    expect(main.length).toBeGreaterThan(100_000);
    const tail = "\n\n---\n\nThis changes only the entry of this contract in `wasmlock.json` on `main`.\n";
    const out = fitBody(main, tail);
    expect(out.length).toBeLessThanOrEqual(MAX_BODY);
    expect(out.length).toBeLessThan(65_536);
    expect(out).toContain(notice);
    expect(out.endsWith(tail)).toBe(true);
    const kept = out.slice(0, out.indexOf("\n\n> The report was cut"));
    for (const line of kept.split("\n")) expect(line, "only whole lines remain").toMatch(/^\| row \d{6} \| `code \d+` \|$/);
    expect(kept.split("\n").at(-1)).toBe(lines[kept.split("\n").length - 1]);
  });

  test("a single line longer than the cap leaves only the notice and the tail", () => {
    const out = fitBody("x".repeat(500_000), "\ntail\n");
    expect(out.length).toBeLessThan(MAX_BODY);
    expect(out).toContain(notice);
    expect(out).toEndWith("\ntail\n");
    expect(out).not.toContain("xxxx");
  });

  test("several MiB are handled in linear time", () => {
    const text = "a line of the report\n".repeat(300_000);
    const start = performance.now();
    expect(fitBody(text).length).toBeLessThanOrEqual(MAX_BODY);
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("two bodies that differ only in the ledger number of their network line are the same", () => {
    const a = "x\n\nNetwork: mainnet, read at ledger 100.\n\n- Network: testnet, ledger 5\nrest";
    const b = "x\n\nNetwork: mainnet, read at ledger 999999.\n\n- Network: testnet, ledger 6\nrest";
    expect(comparable(a)).toBe(comparable(b));
    expect(comparable("a\r\nb")).toBe(comparable("a\nb"));
    expect(comparable("Network: mainnet, read at ledger 1.\nother 1")).not.toBe(comparable("Network: mainnet, read at ledger 1.\nother 2"));
    expect(comparable("Note: Network: mainnet, ledger 1")).not.toBe(comparable("Note: Network: mainnet, ledger 2"));
  });
});

describe("the branch name", () => {
  const id = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";
  const hash = "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107";

  test("is the prefix, the network, 8 characters of the id in lower case and 8 of the hash", () => {
    expect(branchName("wasmlock/", "mainnet", id, hash)).toBe("wasmlock/mainnet-cbqdhnbf-2f8e7d7f");
    expect(branchName("bots/", "testnet", id, hash)).toBe("bots/testnet-cbqdhnbf-2f8e7d7f");
  });

  test("refuses anything outside lower case letters, digits and hyphens", () => {
    expect(() => branchName("wasmlock/", "mainnet", "CB.DHNBF", hash)).toThrow(ActionError);
    expect(() => branchName("wasmlock/", "mainnet", id, "GGGGGGGG")).toThrow(ActionError);
    expect(() => branchName("wasmlock/", "main net", id, hash)).toThrow(ActionError);
    expect(() => branchName("wasmlock/", "mainnet", "CBQD/NBF", hash)).toThrow(ActionError);
    expect(() => branchName("wasmlock/", "mainnet", id, "../../x1")).toThrow(ActionError);
  });
});

describe("the propose inputs", () => {
  test("defaults and a full set", () => {
    expect(parseProposeInputs({})).toEqual({ prefix: "wasmlock/", baseBranch: "", labels: [], prLimit: 5, pendingIssues: true });
    expect(parseProposeInputs({ WASMLOCK_ACTION_LABELS: " a , b,, c d ", WASMLOCK_ACTION_PR_LIMIT: "100", WASMLOCK_ACTION_PENDING_ISSUES: "false", WASMLOCK_ACTION_BASE_BRANCH: "release/1", WASMLOCK_ACTION_BRANCH_PREFIX: "x.y/" })).toEqual({
      prefix: "x.y/",
      baseBranch: "release/1",
      labels: ["a", "b", "c d"],
      prLimit: 100,
      pendingIssues: false,
    });
  });

  test("refuses what is not in the documented form, with a message that does not echo the value", () => {
    for (const env of [
      { WASMLOCK_ACTION_BRANCH_PREFIX: "wasmlock" },
      { WASMLOCK_ACTION_BRANCH_PREFIX: "../" },
      { WASMLOCK_ACTION_PR_LIMIT: "-1" },
      { WASMLOCK_ACTION_PR_LIMIT: "101" },
      { WASMLOCK_ACTION_PR_LIMIT: "five" },
      { WASMLOCK_ACTION_PENDING_ISSUES: "yes" },
      { WASMLOCK_ACTION_LABELS: "a\nb" },
      { WASMLOCK_ACTION_LABELS: "x".repeat(51) },
      { WASMLOCK_ACTION_LABELS: Array.from({ length: 11 }, (_, i) => `l${String(i)}`).join(",") },
      { WASMLOCK_ACTION_BASE_BRANCH: "a b" },
    ]) {
      expect(() => parseProposeInputs(env), JSON.stringify(env)).toThrow(ActionError);
      try {
        parseProposeInputs(env);
      } catch (error) {
        expect((error as Error).message).not.toContain("five");
      }
    }
  });

  test("the rules file name is the CLI's", () => {
    expect(RULES_FILE_NAME).toBe(CLI_RULES_FILE_NAME);
  });
});

describe("the lockfile path", () => {
  const setup = (): { ws: string; outside: string } => {
    const root = tempDir();
    const ws = join(root, "ws");
    const outside = join(root, "outside");
    mkdirSync(join(ws, "sub", "deeper"), { recursive: true });
    mkdirSync(outside);
    writeFileSync(join(ws, "wasmlock.json"), "{}");
    writeFileSync(join(ws, "sub", "deeper", "lock.json"), "{}");
    writeFileSync(join(outside, "lock.json"), "{}");
    return { ws, outside };
  };

  test("resolves relative to the working directory inside the workspace and gives the repository path with forward slashes", () => {
    const { ws } = setup();
    expect(resolveLockfile(ws, ".", "wasmlock.json").repoPath).toBe("wasmlock.json");
    expect(resolveLockfile(ws, "sub", "deeper/lock.json").repoPath).toBe("sub/deeper/lock.json");
    expect(resolveLockfile(ws, ".", "sub/../wasmlock.json").repoPath).toBe("wasmlock.json");
    expect(resolveLockfile(ws, "", "").repoPath).toBe("wasmlock.json");
    expect(resolveLockfile(ws, ".", join(ws, "wasmlock.json")).repoPath).toBe("wasmlock.json");
  });

  test("a path that leaves the workspace is refused, however it is spelled", () => {
    const { ws, outside } = setup();
    for (const [dir, lock] of [[".", "../outside/lock.json"], ["sub", "../../outside/lock.json"], [".", join(outside, "lock.json")], ["..", "outside/lock.json"], [".", ".."], [".", "."]] as const) {
      expect(() => resolveLockfile(ws, dir, lock), `${dir} ${lock}`).toThrow(ActionError);
    }
  });

  test("a symbolic link is refused, whether the file or a directory on the way is the link", () => {
    const { ws, outside } = setup();
    symlinkSync(join(outside, "lock.json"), join(ws, "link.json"));
    symlinkSync(outside, join(ws, "linkdir"));
    symlinkSync(join(ws, "wasmlock.json"), join(ws, "inside.json"));
    symlinkSync(join(ws, "sub"), join(ws, "insidedir"));
    for (const lock of ["link.json", "linkdir/lock.json", "inside.json", "insidedir/deeper/lock.json"]) {
      expect(() => resolveLockfile(ws, ".", lock), lock).toThrow(ActionError);
    }
  });

  test("a missing file, an unset workspace and a path with a character that is not accepted are refused", () => {
    const { ws } = setup();
    expect(() => resolveLockfile(ws, ".", "absent.json")).toThrow("cannot be read");
    expect(() => resolveLockfile("", ".", "wasmlock.json")).toThrow("GITHUB_WORKSPACE");
    writeFileSync(join(ws, "has space.json"), "{}");
    writeFileSync(join(ws, "tick`.json"), "{}");
    mkdirSync(join(ws, ".git"));
    writeFileSync(join(ws, ".git", "config"), "{}");
    for (const lock of ["has space.json", "tick`.json", ".git/config"]) expect(() => resolveLockfile(ws, ".", lock), lock).toThrow(ActionError);
  });
});
