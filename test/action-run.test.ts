import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { MAX_CLI_BYTES, MAX_SUMMARY_BYTES } from "../action/glue.ts";
import { fixturePath, parseOutputs, runGlue, type GlueResult } from "./support/action.ts";
import { FAKE_CLI, HOSTILE_TEXT, hostileReport } from "./support/action-report.ts";
import { builtPackage, fakePackage } from "./support/package.ts";
import { markdownViolations, TERMINAL_FORBIDDEN } from "./support/hostile.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";

/**
 * The glue run as the action runs it: `node action/main.ts` against the built package, with the
 * offline replay server as the RPC endpoint, or against a stand-in CLI that prints what a test
 * needs. No network.
 */

let pkg: string;
let mainnet: ReplayServer;
let pending: ReplayServer;
let hostile: ReplayServer;
let closed: string;
const scratch: string[] = [];

beforeAll(async () => {
  pkg = builtPackage();
  mainnet = await startReplayServer([fixturePath("rpc/mainnet.json")]);
  pending = await startReplayServer([fixturePath("rpc/pending-aquarius.json")]);
  hostile = await startReplayServer([fixturePath("rpc/hostile.json")]);
  const dead = await startReplayServer([fixturePath("rpc/mainnet.json")]);
  closed = dead.url;
  await dead.close();
}, 120_000);

afterAll(async () => {
  await Promise.all([mainnet.close(), pending.close(), hostile.close()]);
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const dir = (): string => {
  const made = mkdtempSync(join(tmpdir(), "wasmlock-run-"));
  scratch.push(made);
  return made;
};

const lock = (name: string): string => fixturePath(`lockfile/${name}`);

async function glue(extra: Record<string, string>, cwd?: string): Promise<GlueResult> {
  return runGlue({ WASMLOCK_ACTION_PACKAGE_DIR: pkg, ...extra }, cwd);
}

const SCENARIOS = {
  clean: () => ({ WASMLOCK_ACTION_LOCKFILE: lock("live-pins.json"), WASMLOCK_ACTION_RPC: mainnet.url }),
  drift: () => ({ WASMLOCK_ACTION_LOCKFILE: lock("live-pins-drifted.json"), WASMLOCK_ACTION_RPC: mainnet.url }),
  pending: () => ({ WASMLOCK_ACTION_LOCKFILE: lock("diff-aquarius-pending.json"), WASMLOCK_ACTION_RPC: pending.url }),
  incomplete: () => ({ WASMLOCK_ACTION_LOCKFILE: lock("live-pins.json"), WASMLOCK_ACTION_RPC: closed }),
};

/** The exit policy: what each scenario does under each fail-on, as the README states it. */
const TABLE: readonly { scenario: keyof typeof SCENARIOS; status: string; exit: number; failOn: string | undefined; fails: boolean }[] = [
  { scenario: "clean", status: "clean", exit: 0, failOn: undefined, fails: false },
  { scenario: "clean", status: "clean", exit: 0, failOn: "drift,pending,incomplete", fails: false },
  { scenario: "drift", status: "drift", exit: 1, failOn: undefined, fails: true },
  { scenario: "drift", status: "drift", exit: 1, failOn: "pending", fails: false },
  { scenario: "drift", status: "drift", exit: 1, failOn: "pending,incomplete", fails: false },
  { scenario: "drift", status: "drift", exit: 1, failOn: "", fails: false },
  { scenario: "pending", status: "pending", exit: 2, failOn: undefined, fails: false },
  { scenario: "pending", status: "pending", exit: 2, failOn: "pending", fails: true },
  { scenario: "pending", status: "pending", exit: 2, failOn: "drift,incomplete", fails: false },
  { scenario: "incomplete", status: "incomplete", exit: 3, failOn: undefined, fails: false },
  { scenario: "incomplete", status: "incomplete", exit: 3, failOn: "incomplete", fails: true },
  { scenario: "incomplete", status: "incomplete", exit: 3, failOn: "drift,pending", fails: false },
];

describe("the exit policy against the built CLI", () => {
  for (const row of TABLE) {
    test(`${row.scenario} with fail-on ${row.failOn === undefined ? "(default)" : JSON.stringify(row.failOn)} ${row.fails ? "fails" : "passes"}`, async () => {
      const result = await glue({ ...SCENARIOS[row.scenario](), ...(row.failOn === undefined ? {} : { WASMLOCK_ACTION_FAIL_ON: row.failOn }) });
      try {
        const outputs = parseOutputs(result.outputs);
        expect(outputs["status"]).toBe(row.status);
        expect(outputs["exit-code"]).toBe(String(row.exit));
        expect(result.code).toBe(row.fails ? 1 : 0);
        expect(Number(outputs[row.status])).toBeGreaterThan(0);
        // An unchecked status never reads as clean.
        if (row.status === "incomplete") {
          expect(result.stdout).toContain(row.fails ? "::error title=wasmlock incomplete::" : "::warning title=wasmlock incomplete::");
          expect(result.summary).toContain("could not be verified");
          expect(outputs["clean"]).toBe("0");
        }
        if (row.status === "drift") expect(result.stdout).toContain(row.fails ? "::error title=wasmlock drift::" : "::warning title=wasmlock drift::");
        if (row.status === "clean") expect(result.stdout).not.toMatch(/^::(error|warning)/m);
      } finally {
        result.dispose();
      }
    }, 60_000);
  }
});

describe("outputs and the report file", () => {
  test("the output file has exactly the expected lines, and the report is the CLI's JSON", async () => {
    const result = await glue({ ...SCENARIOS.drift() });
    try {
      const lines = result.outputs.split("\n");
      expect(lines.pop()).toBe("");
      expect(lines.map((line) => line.split("=")[0])).toEqual(["status", "exit-code", "drift", "pending", "incomplete", "clean", "archived", "report"]);
      const outputs = parseOutputs(result.outputs);
      expect(outputs).toMatchObject({ status: "drift", "exit-code": "1", drift: "1", pending: "0", incomplete: "0", clean: "1", archived: "0" });
      const path = outputs["report"] ?? "";
      expect(path.startsWith(result.temp)).toBe(true);
      expect(path).toMatch(/wasmlock-report-[0-9a-f]{16}\.json$/);
      const report = JSON.parse(readFileSync(path, "utf8")) as { exitCode: number; summary: { drift: number } };
      expect(report).toMatchObject({ exitCode: 1, summary: { drift: 1 } });
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("archived contracts are counted in the output and named in the summary, and the exit policy does not change", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const base = hostileReport(3, ["clean"]);
    const report = { ...base, contracts: base.contracts.map((contract, index) => ({ ...contract, archived: index !== 1 })) };
    const file = join(dir(), "report.json");
    writeFileSync(file, JSON.stringify(report));
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_OUTPUT: file, FAKE_CLI_EXIT: "0", WASMLOCK_ACTION_FAIL_ON: "drift,pending,incomplete" });
    try {
      expect(result.code).toBe(0);
      expect(parseOutputs(result.outputs)).toMatchObject({ status: "clean", "exit-code": "0", clean: "3", archived: "2" });
      expect(result.summary).toContain("2 contract(s) were archived when read");
      for (const index of [0, 2]) expect(result.summary).toContain(`\`${base.contracts[index]?.id ?? ""}\``);
      expect(result.summary).not.toContain(`\`${base.contracts[1]?.id ?? ""}\``);
      expect(markdownViolations(result.summary)).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a report without the archived field, from an older CLI, counts none", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const base = hostileReport(2, ["clean"]);
    const file = join(dir(), "report.json");
    writeFileSync(file, JSON.stringify({ ...base, contracts: base.contracts.map((contract) => Object.fromEntries(Object.entries(contract).filter(([key]) => key !== "archived"))) }));
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_OUTPUT: file, FAKE_CLI_EXIT: "0" });
    try {
      expect(parseOutputs(result.outputs)).toMatchObject({ status: "clean", archived: "0" });
      expect(result.summary).not.toContain("archived");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a report whose archived field is not a boolean is refused", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const base = hostileReport(1, ["clean"]);
    const file = join(dir(), "report.json");
    writeFileSync(file, JSON.stringify({ ...base, contracts: base.contracts.map((contract) => ({ ...contract, archived: "yes" })) }));
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_OUTPUT: file, FAKE_CLI_EXIT: "0" });
    try {
      expect(result.code).toBe(1);
      expect(parseOutputs(result.outputs)).toMatchObject({ status: "error" });
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("the working directory is where a relative lockfile is read", async () => {
    const cwd = dir();
    writeFileSync(join(cwd, "wasmlock.json"), readFileSync(lock("live-pins.json")));
    const result = await glue({ WASMLOCK_ACTION_RPC: mainnet.url, WASMLOCK_ACTION_WORKING_DIRECTORY: cwd });
    try {
      expect(parseOutputs(result.outputs)["status"]).toBe("clean");
      expect(result.code).toBe(0);
    } finally {
      result.dispose();
    }
  }, 60_000);
});

describe("errors", () => {
  test("a missing lockfile is a CLI exit 4 and always fails, whatever fail-on says", async () => {
    for (const failOn of ["drift", ""]) {
      const result = await glue({ WASMLOCK_ACTION_LOCKFILE: join(dir(), "absent.json"), WASMLOCK_ACTION_RPC: mainnet.url, WASMLOCK_ACTION_FAIL_ON: failOn });
      try {
        expect(result.code).toBe(1);
        expect(parseOutputs(result.outputs)).toMatchObject({ status: "error", "exit-code": "4", drift: "0", report: "" });
        expect(result.stdout).toContain("::error title=wasmlock::the CLI reported a usage, lockfile or configuration error (exit code 4)");
        expect(result.summary).toContain("did not run to completion");
      } finally {
        result.dispose();
      }
    }
  }, 60_000);

  test("a bad fail-on fails before the CLI runs, without echoing the value", async () => {
    const result = await glue({ ...SCENARIOS.clean(), WASMLOCK_ACTION_FAIL_ON: "::error::forged" });
    try {
      expect(result.code).toBe(1);
      expect(parseOutputs(result.outputs)["status"]).toBe("error");
      expect(result.stdout).not.toContain("forged");
      expect(result.stdout).not.toContain("running the installed CLI");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a missing install fails", async () => {
    const result = await runGlue({});
    try {
      expect(result.code).toBe(1);
      expect(parseOutputs(result.outputs)["status"]).toBe("error");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("output that is not JSON fails, even when the CLI exited 0", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const garbage = join(dir(), "out.txt");
    writeFileSync(garbage, "::error::forged\nnot json at all\n");
    for (const exit of ["0", "1", "3"]) {
      const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_OUTPUT: garbage, FAKE_CLI_EXIT: exit });
      try {
        expect(result.code).toBe(1);
        expect(parseOutputs(result.outputs)).toMatchObject({ status: "error", "exit-code": exit, report: "" });
        expect(result.stdout).toContain("::error title=wasmlock::the CLI output is not JSON");
        expect(result.stdout).not.toMatch(/^::error::forged/m);
        expect(result.stdout).not.toContain("forged");
      } finally {
        result.dispose();
      }
    }
  }, 60_000);

  test("an exit code outside 0 to 4 fails, even with a report that reads clean", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const file = join(dir(), "report.json");
    writeFileSync(file, JSON.stringify(hostileReport(2, ["clean"])));
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_OUTPUT: file, FAKE_CLI_EXIT: "9" });
    try {
      expect(result.code).toBe(1);
      expect(parseOutputs(result.outputs)).toMatchObject({ status: "error", "exit-code": "9" });
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("an output over the bound is cut with a clear message and fails", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const start = performance.now();
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_BYTES: String(MAX_CLI_BYTES + 5 * 1024 * 1024), FAKE_CLI_EXIT: "0" });
    try {
      expect(result.code).toBe(1);
      expect(result.stdout).toContain(`::error title=wasmlock::the CLI output is larger than ${String(MAX_CLI_BYTES)} bytes and was cut`);
      expect(parseOutputs(result.outputs)["status"]).toBe("error");
      expect(result.stdout.length).toBeLessThan(2000);
      expect(performance.now() - start).toBeLessThan(20_000);
    } finally {
      result.dispose();
    }
  }, 60_000);
});

describe("untrusted text", () => {
  test("input values with shell metacharacters reach the CLI as plain arguments and are never executed", async () => {
    const cwd = dir();
    const marker = join(cwd, "executed");
    const hostile = `x; touch ${marker}; $(touch ${marker}) \`touch ${marker}\` :: ,%`;
    const result = await glue({ WASMLOCK_ACTION_LOCKFILE: hostile, WASMLOCK_ACTION_RULES: hostile, WASMLOCK_ACTION_RPC: mainnet.url }, cwd);
    try {
      expect(result.code).toBe(1);
      expect(parseOutputs(result.outputs)["exit-code"]).toBe("4");
      expect(existsSync(marker)).toBe(false);
      expect(result.stdout).not.toMatch(/^::(?!stop-commands::|[0-9a-f]{32}::|error title=wasmlock::)/m);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("an input that starts with a dash cannot become another flag", async () => {
    const cwd = dir();
    const result = await glue({ WASMLOCK_ACTION_LOCKFILE: "--help", WASMLOCK_ACTION_RPC: mainnet.url }, cwd);
    try {
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("Usage");
      expect(parseOutputs(result.outputs)["exit-code"]).toBe("4");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("an input with a line break is refused", async () => {
    const result = await glue({ ...SCENARIOS.clean(), WASMLOCK_ACTION_LOCKFILE: "a\n::error::forged" });
    try {
      expect(result.code).toBe(1);
      expect(result.stdout).not.toContain("forged");
      expect(parseOutputs(result.outputs)["status"]).toBe("error");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("the hostile fixture: nothing a contract wrote becomes a command, a control character or live markdown", async () => {
    const result = await glue({ WASMLOCK_ACTION_LOCKFILE: lock("hostile.json"), WASMLOCK_ACTION_RPC: hostile.url, WASMLOCK_ACTION_FAIL_ON: "drift" });
    try {
      expect(result.code).toBe(1);
      expectSafe(result);
      expect(result.stdout).toContain("\\u{1b}[2J");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a stand-in CLI whose every string is hostile: stop-commands, escaping, no forged command", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const file = join(dir(), "report.json");
    writeFileSync(file, JSON.stringify(hostileReport(60), null, 2));
    const result = await glue({
      WASMLOCK_ACTION_PACKAGE_DIR: fake,
      FAKE_CLI_OUTPUT: file,
      FAKE_CLI_EXIT: "1",
      FAKE_CLI_STDERR: "::error::from stderr\n",
      WASMLOCK_ACTION_FAIL_ON: "drift,incomplete",
    });
    try {
      expect(result.code).toBe(1);
      expectSafe(result);
      expect(result.stdout).toContain("::error::from stderr");
      expect(parseOutputs(result.outputs)).toMatchObject({ status: "drift", drift: "15", pending: "15", incomplete: "15", clean: "15" });
      expect(HOSTILE_TEXT.length).toBeGreaterThan(40);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("5,000 hostile contracts: the summary stays under its cap and the run is fast", async () => {
    const fake = fakePackage(FAKE_CLI);
    scratch.push(fake);
    const file = join(dir(), "report.json");
    writeFileSync(file, JSON.stringify(hostileReport(5000)));
    const start = performance.now();
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_OUTPUT: file, FAKE_CLI_EXIT: "1" });
    try {
      expect(performance.now() - start).toBeLessThan(20_000);
      expect(result.code).toBe(1);
      expect(Buffer.byteLength(result.summary)).toBeLessThan(MAX_SUMMARY_BYTES);
      expect(result.summary).toContain("more contract(s) are not listed here");
      expectSafe(result);
      expect(parseOutputs(result.outputs)).toMatchObject({ drift: "1250", clean: "1250" });
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("the headers reach only the CLI, through the environment, and are never printed or written", async () => {
    const fake = fakePackage(`
      import { writeFileSync } from "node:fs";
      writeFileSync(process.env.FAKE_CLI_SEEN, JSON.stringify({ headers: process.env.WASMLOCK_RPC_HEADERS ?? null, argv: process.argv.slice(2), own: Object.keys(process.env).filter((k) => k.startsWith("WASMLOCK_ACTION_")) }));
      process.stdout.write(${JSON.stringify(JSON.stringify(hostileReport(2, ["clean"])))});
    `);
    scratch.push(fake);
    const seen = join(dir(), "seen.json");
    const secret = "sup3r-s3cret-key-value";
    const headers = JSON.stringify({ "x-api-key": secret });
    const result = await glue({ WASMLOCK_ACTION_PACKAGE_DIR: fake, FAKE_CLI_SEEN: seen, WASMLOCK_RPC_HEADERS: headers, WASMLOCK_ACTION_RPC: "http://127.0.0.1:1" });
    try {
      expect(result.code).toBe(0);
      const received = JSON.parse(readFileSync(seen, "utf8")) as { headers: string; argv: string[]; own: string[] };
      expect(received.headers).toBe(headers);
      expect(received.own).toEqual([]);
      expect(received.argv.join(" ")).not.toContain(secret);
      for (const text of [result.stdout, result.stderr, result.summary, result.outputs]) expect(text).not.toContain(secret);
      const report = parseOutputs(result.outputs)["report"] ?? "";
      expect(readFileSync(report, "utf8")).not.toContain(secret);
    } finally {
      result.dispose();
    }
  }, 60_000);
});

/** The properties every output of the glue must hold, whatever a contract or a provider wrote. */
function expectSafe(result: GlueResult): void {
  const lines = result.stdout.split("\n");
  let token: string | null = null;
  for (const line of lines) {
    if (token !== null) {
      if (line === `::${token}::`) token = null;
      continue;
    }
    const open = /^::stop-commands::([0-9a-f]{32})$/.exec(line);
    if (open !== null) {
      token = open[1] ?? null;
      continue;
    }
    // Outside a block, a line that starts with :: is one of the glue's own annotations.
    if (line.startsWith("::")) expect(line).toMatch(/^::(error|warning) title=wasmlock( [a-z]+)?::[^\n]*$/);
  }
  expect(token).toBeNull();
  // Every annotation carries one line, built from words of the tool.
  const annotations = lines.filter((line) => /^::(error|warning) title=/.test(line));
  for (const text of [result.stdout, result.summary, ...annotations]) expect(TERMINAL_FORBIDDEN.test(text)).toBe(false);
  expect(markdownViolations(result.summary)).toEqual([]);
  for (const line of annotations) expect(markdownViolations(line)).toEqual([]);
  expect(result.stderr).toBe("");
}
