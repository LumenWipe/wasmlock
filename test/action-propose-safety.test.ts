import { chmodSync, existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { MAX_BODY } from "../action/propose.ts";
import { fixturePath, parseOutputs, runGlue, type GlueResult } from "./support/action.ts";
import { hostileReport, HOSTILE_TEXT } from "./support/action-report.ts";
import { startFakeGitHub, type FakeGitHub } from "./support/github-fake.ts";
import { markdownViolations, TERMINAL_FORBIDDEN } from "./support/hostile.ts";
import { builtPackage, fakePackage } from "./support/package.ts";
import { allFiles, disposeAll, lockText, PROPOSE_CLI, propose, proposeEnv, repository, tempDir, TOKEN } from "./support/propose.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";
import type { Status } from "../src/exit.ts";

/**
 * The propose mode under failure and hostility: a stand-in CLI for what a recorded ledger cannot
 * produce, the built CLI over the hostile fixture, and the fake GitHub with injected errors.
 */

let pkg: string;
let standIn: string;
let hostile: ReplayServer;
const fakes: FakeGitHub[] = [];

beforeAll(async () => {
  pkg = builtPackage();
  standIn = fakePackage(PROPOSE_CLI);
  hostile = await startReplayServer([fixturePath("rpc/hostile.json")]);
}, 120_000);

afterAll(async () => {
  await hostile.close();
});

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  disposeAll();
});

const ROOT = new URL("../", import.meta.url).pathname;
const STAND_IN_LOCK = '{"stand-in": true}\n';

interface Scenario {
  readonly fake: FakeGitHub;
  readonly env: Record<string, string>;
  readonly dir: string;
  readonly seen: string;
  readonly cwd: string;
  readonly ids: string[];
}

/** A stand-in CLI whose `check` reports `count` contracts of the given statuses, in a workspace that matches the fake. */
async function scenario(count: number, statuses: readonly Status[] = ["drift"], extra: Record<string, string> = {}, options: { htmlUrl?: (origin: string, repository: string, kind: string, number: number) => string } = {}): Promise<Scenario> {
  const { fake, ws } = await repository(STAND_IN_LOCK, options.htmlUrl === undefined ? {} : { htmlUrl: options.htmlUrl });
  fakes.push(fake);
  const dir = tempDir();
  const report = hostileReport(count, statuses);
  const output = join(dir, "check.json");
  writeFileSync(output, JSON.stringify(report));
  const seen = join(dir, "seen.jsonl");
  const env = proposeEnv(fake, ws, standIn, { FAKE_CLI_OUTPUT: output, FAKE_CLI_EXIT: "1", FAKE_SEEN: seen, ...extra });
  return { fake, env, dir, seen, cwd: ws.dir, ids: report.contracts.map((c) => c.id) };
}

const run = (s: Scenario, extra: Record<string, string> = {}): Promise<GlueResult> => runGlue({ ...s.env, ...extra }, s.cwd);

function expectCleanLog(result: GlueResult): void {
  let token: string | null = null;
  for (const line of result.stdout.split("\n")) {
    if (token !== null) {
      if (line === `::${token}::`) token = null;
      continue;
    }
    const open = /^::stop-commands::([0-9a-f]{32})$/.exec(line);
    if (open !== null) {
      token = open[1] ?? null;
      continue;
    }
    if (line.startsWith("::")) expect(line).toMatch(/^::(error|warning) title=wasmlock( [a-z]+)?::[^\n]*$/);
  }
  expect(token).toBeNull();
  for (const text of [result.stdout, result.summary]) expect(TERMINAL_FORBIDDEN.test(text)).toBe(false);
  // The one live link of the summary is the pull request or issue the API answered with, on the host of the API.
  expect(markdownViolations(withoutOwnLinks(result.summary))).toEqual([]);
}

const withoutOwnLinks = (summary: string): string => summary.replace(/\[#\d+\]\(http:\/\/127\.0\.0\.1:\d+\/acme\/widgets\/(pull|issues)\/\d+\)/g, "#N");

describe("the token", () => {
  test("is used by the REST client only: not in the CLI's environment or command line, nor in any output, summary, file or request but the Authorization header", async () => {
    const s = await scenario(2, ["drift", "pending"], { FAKE_DIFF_OUTPUT: join(tempDirOf(), "diff.md") });
    writeFileSync(s.env["FAKE_DIFF_OUTPUT"] ?? "", "# a pending diff\n");
    const result = await run(s);
    try {
      expect(result.code).toBe(0);
      expect(fakeWrites(s.fake)).toBeGreaterThan(0);
      const calls = readFileSync(s.seen, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { command: string; args: string[]; env: Record<string, string> });
      expect(new Set(calls.map((c) => c.command))).toEqual(new Set(["check", "update", "diff"]));
      for (const call of calls) {
        expect(Object.keys(call.env).filter((name) => name.startsWith("WASMLOCK_ACTION_") || name === "INPUT_TOKEN"), call.command).toEqual([]);
        expect(JSON.stringify(call.env), call.command).not.toContain(TOKEN);
        expect(call.args.join(" "), call.command).not.toContain(TOKEN);
      }
      for (const text of [result.stdout, result.stderr, result.summary, result.outputs, ...allFiles(result.temp)]) expect(text).not.toContain(TOKEN);
      for (const request of s.fake.requests) {
        expect(request.authorization).toBe(`Bearer ${TOKEN}`);
        expect(`${request.url}${request.raw}`).not.toContain(TOKEN);
      }
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("an API answer that echoes it appears as *** in the log and the summary", async () => {
    const s = await scenario(1);
    s.fake.inject({ match: /POST .*\/pulls$/, status: 422, body: { message: `Validation Failed ${TOKEN} ::error::forged` } });
    const result = await run(s);
    try {
      expect(result.code).toBe(1);
      for (const text of [result.stdout, result.stderr, result.summary, result.outputs, ...allFiles(result.temp)]) expect(text).not.toContain(TOKEN);
      expect(result.stdout).toContain("***");
      expect(result.summary).toContain("failed");
      expectCleanLog(result);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("is masked by the mask step before anything runs, whole and not only by the runner's own masking", async () => {
    const child = spawn("node", [join(ROOT, "action", "mask.ts")], { env: { PATH: process.env["PATH"] ?? "", WASMLOCK_ACTION_TOKEN: TOKEN, WASMLOCK_RPC_HEADERS: "" } });
    let out = "";
    child.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString("utf8");
    });
    await new Promise((resolve) => child.on("close", resolve));
    expect(out.split("\n").filter((line) => line !== "")).toEqual([`::add-mask::${TOKEN}`]);
  });
});

const tempDirOf = (): string => tempDir();
const fakeWrites = (fake: FakeGitHub): number => fake.writes().length;

describe("refused inputs fail before anything is written", () => {
  const refused: readonly { name: string; env: Record<string, string>; message: string }[] = [
    { name: "an api-url that is http and not loopback", env: { WASMLOCK_ACTION_API_URL: "http://api.example.invalid" }, message: "the api-url input must be an https URL" },
    { name: "an api-url with credentials", env: { WASMLOCK_ACTION_API_URL: "https://u:p@api.example.invalid" }, message: "must not hold credentials" },
    { name: "no token", env: { WASMLOCK_ACTION_TOKEN: "" }, message: "the token input is required in propose mode" },
    { name: "a bad repository", env: { GITHUB_REPOSITORY: "acme/wid gets" }, message: "GITHUB_REPOSITORY is not of the form owner/name" },
    { name: "a bad prefix", env: { WASMLOCK_ACTION_BRANCH_PREFIX: "../x/" }, message: "the branch-prefix input must match" },
    { name: "a bad limit", env: { WASMLOCK_ACTION_PR_LIMIT: "many" }, message: "the pr-limit input must be a whole number" },
    { name: "an unknown mode", env: { WASMLOCK_ACTION_MODE: "merge" }, message: "the mode input must be check or propose" },
    { name: "a bad sha", env: { GITHUB_SHA: "main" }, message: "GITHUB_SHA is not a commit SHA" },
  ];
  for (const row of refused) {
    test(row.name, async () => {
      const s = await scenario(1);
      const result = await run(s, row.env);
      try {
        expect(result.code).toBe(1);
        expect(parseOutputs(result.outputs)).toMatchObject({ status: "error", "exit-code": "4" });
        expect(result.stdout).toContain(row.message);
        expect(result.stdout).toContain("::error title=wasmlock::");
        expect(result.stdout).not.toContain("running the installed CLI");
        expect(s.fake.requests).toEqual([]);
        expect(existsSync(s.seen)).toBe(false);
        for (const value of Object.values(row.env)) if (value.length > 4) expect(result.stdout).not.toContain(value);
      } finally {
        result.dispose();
      }
    }, 60_000);
  }

  test("check mode ignores the propose inputs: a bad api-url there changes nothing", async () => {
    const s = await scenario(1);
    const result = await run(s, { WASMLOCK_ACTION_MODE: "check", WASMLOCK_ACTION_API_URL: "http://api.example.invalid", WASMLOCK_ACTION_TOKEN: "" });
    try {
      expect(result.code).toBe(0);
      expect(s.fake.requests).toEqual([]);
      expect(parseOutputs(result.outputs)["pull-requests"]).toBeUndefined();
      expect(result.outputs.split("\n").filter((l) => l !== "")).toHaveLength(8);
    } finally {
      result.dispose();
    }
  }, 60_000);
});

describe("where the checkout stands", () => {
  test("a checkout that is not at the head of the base branch proposes nothing, and the check is still reported", async () => {
    const s = await scenario(1);
    const result = await run(s, { GITHUB_SHA: "b".repeat(40) });
    try {
      expect(result.code).toBe(1);
      expect(parseOutputs(result.outputs)).toMatchObject({ status: "drift", "pull-requests": "[]", issues: "[]" });
      expect(result.stdout).toContain("::error title=wasmlock propose::the checkout is not at the head of the base branch");
      expect(result.summary).toContain("**Nothing was proposed:** the checkout is not at the head of the base branch");
      expect(s.fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a lockfile modified in the working tree proposes nothing", async () => {
    const s = await scenario(1);
    writeFileSync(join(s.cwd, "wasmlock.json"), `${STAND_IN_LOCK}{"edited": true}\n`);
    const result = await run(s);
    try {
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("the lockfile of the working tree is not the lockfile at the head of the base branch");
      expect(s.fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a base branch that does not exist, or a repository that answers 404, is a clear failure", async () => {
    const s = await scenario(1);
    const missing = await run(s, { WASMLOCK_ACTION_BASE_BRANCH: "nope" });
    try {
      expect(missing.code).toBe(1);
      expect(missing.stdout).toContain("the base branch does not exist");
    } finally {
      missing.dispose();
    }
    s.fake.inject({ match: /GET \/repos\/acme\/widgets$/, status: 404, body: { message: "Not Found" }, times: 3 });
    const absent = await run(s);
    try {
      expect(absent.code).toBe(1);
      expect(absent.stdout).toContain("::error title=wasmlock propose::a call to the GitHub API failed before any proposal was made, see the log");
      expect(absent.stdout).toContain("GitHub API 404 on GET repository: Not Found");
      expect(s.fake.writes()).toEqual([]);
    } finally {
      absent.dispose();
    }
  }, 60_000);

  test("a lockfile that is a symbolic link out of the workspace is refused", async () => {
    const root = tempDir();
    const inner = join(root, "inner");
    mkdirSync(inner);
    writeFileSync(join(root, "outer.json"), STAND_IN_LOCK);
    symlinkSync(join(root, "outer.json"), join(inner, "wasmlock.json"));
    const fake = await startFakeGitHub({ token: TOKEN, headSha: "a".repeat(40), files: { "wasmlock.json": STAND_IN_LOCK } });
    fakes.push(fake);
    const report = join(root, "check.json");
    writeFileSync(report, JSON.stringify(hostileReport(1, ["drift"])));
    const result = await runGlue({ ...proposeEnv(fake, { dir: inner, lock: STAND_IN_LOCK }, standIn), FAKE_CLI_OUTPUT: report, FAKE_CLI_EXIT: "1" }, inner);
    try {
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("the lockfile is a symbolic link");
      expect(fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a lockfile outside the workspace is refused", async () => {
    const root = tempDir();
    const inner = join(root, "inner");
    mkdirSync(inner);
    writeFileSync(join(root, "outer.json"), STAND_IN_LOCK);
    const fake = await startFakeGitHub({ token: TOKEN, headSha: "a".repeat(40), files: { "outer.json": STAND_IN_LOCK } });
    fakes.push(fake);
    const report = join(root, "check.json");
    writeFileSync(report, JSON.stringify(hostileReport(1, ["drift"])));
    const result = await runGlue({ ...proposeEnv(fake, { dir: inner, lock: STAND_IN_LOCK }, standIn), WASMLOCK_ACTION_LOCKFILE: "../outer.json", FAKE_CLI_OUTPUT: report, FAKE_CLI_EXIT: "1" }, inner);
    try {
      expect(result.code).toBe(1);
      expect(result.stdout).toContain("the lockfile is outside the workspace");
      expect(fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("the action never runs git: a git on the PATH is not started, and no .git/config is touched", async () => {
    const s = await scenario(1);
    const bin = tempDir();
    const marker = join(bin, "git-was-run");
    writeFileSync(join(bin, "git"), `#!/bin/sh\necho "$@" > "${marker}"\nexit 1\n`);
    chmodSync(join(bin, "git"), 0o755);
    mkdirSync(join(s.cwd, ".git"));
    writeFileSync(join(s.cwd, ".git", "config"), "[core]\n");
    const result = await run(s, { PATH: `${bin}:${process.env["PATH"] ?? ""}` });
    try {
      expect(result.code).toBe(0);
      expect(s.fake.pulls()).toHaveLength(1);
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(s.cwd, ".git", "config"), "utf8")).toBe("[core]\n");
    } finally {
      result.dispose();
    }
  }, 60_000);
});

describe("one contract failing does not stop the others", () => {
  test("a crash of the CLI for the first contract fails the job after the second has its pull request", async () => {
    const s = await scenario(2);
    const result = await run(s, { FAKE_UPDATE: JSON.stringify({ [s.ids[0] ?? ""]: "crash" }) });
    try {
      expect(result.code).toBe(1);
      expect(s.fake.pulls()).toHaveLength(1);
      expect(s.fake.pulls()[0]?.head).toContain(s.ids[1]?.slice(0, 8).toLowerCase() ?? "?");
      expect(result.summary).toContain("the CLI ended with exit code 4");
      expect(result.stdout).toContain("::error title=wasmlock propose::");
      expect(result.stdout).toContain("wasmlock propose: 1 proposal(s) failed");
      expect(parseOutputs(result.outputs)["pull-requests"]).toHaveLength(JSON.stringify([`${s.fake.url}/acme/widgets/pull/1`]).length);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("an API failure for the first contract (a 404 creating its branch) fails the job after the second has its pull request", async () => {
    const s = await scenario(2);
    s.fake.inject({ match: /POST .*\/git\/refs$/, status: 404, body: { message: "Not Found" }, times: 1 });
    const result = await run(s);
    try {
      expect(result.code).toBe(1);
      expect(s.fake.pulls()).toHaveLength(1);
      expect(result.summary).toContain("GitHub API 404 on POST references: Not Found");
      expect(result.summary).not.toContain("/repos/");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a pull request that failed half way is completed by the next run, once", async () => {
    const s = await scenario(1);
    s.fake.inject({ match: /POST .*\/pulls$/, status: 422, body: { message: "Validation Failed" }, times: 1 });
    const first = await run(s);
    first.dispose();
    expect(first.code).toBe(1);
    expect(s.fake.pulls()).toHaveLength(0);
    expect(s.fake.branches().filter((b) => b.startsWith("wasmlock/"))).toHaveLength(1);
    const second = await run(s);
    try {
      expect(second.code).toBe(0);
      expect(s.fake.pulls()).toHaveLength(1);
      expect(s.fake.commitsOf(s.fake.pulls()[0]?.head ?? "")).toHaveLength(1);
    } finally {
      second.dispose();
    }
  }, 60_000);

  test("a server error once, and a rate limit asking for a second, are survived", async () => {
    const s = await scenario(1);
    s.fake.inject({ match: /GET \/repos\/acme\/widgets$/, status: 502, times: 1 });
    s.fake.inject({ match: /GET .*\/git\/ref\/heads\/main$/, status: 403, headers: { "retry-after": "1" }, body: { message: "secondary rate limit" }, times: 1 });
    const start = performance.now();
    const result = await run(s);
    try {
      expect(result.code).toBe(0);
      expect(s.fake.pulls()).toHaveLength(1);
      expect(performance.now() - start).toBeGreaterThanOrEqual(1800);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a rate limit that asks for an hour fails the proposal at once", async () => {
    const s = await scenario(1);
    s.fake.inject({ match: /GET .*\/pulls$/, status: 429, headers: { "retry-after": "3600" }, body: { message: "rate limited" }, times: 9 });
    const start = performance.now();
    const result = await run(s);
    try {
      expect(result.code).toBe(1);
      expect(result.summary).toContain("rate limited, and the wait asked for is too long");
      expect(performance.now() - start).toBeLessThan(15_000);
      expect(s.fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 60_000);
});

describe("a contract the CLI could not update", () => {
  test("opens nothing, warns, says so in the summary, and lets fail-on decide", async () => {
    const reason = "::error::forged `x` @everyone";
    const s = await scenario(1, ["drift"], { FAKE_UPDATE: JSON.stringify({ "": "ok" }), FAKE_REASON: reason });
    const id = s.ids[0] ?? "";
    for (const [failOn, code] of [["incomplete", 0], ["drift", 1]] as const) {
      const result = await run(s, { FAKE_UPDATE: JSON.stringify({ [id]: "not-updated" }), WASMLOCK_ACTION_FAIL_ON: failOn });
      try {
        expect(result.code, failOn).toBe(code);
        expect(s.fake.writes()).toEqual([]);
        expect(result.stdout).toContain(`::warning title=wasmlock propose::${id} pull request not-updated`);
        expect(result.summary).toContain("not-updated");
        expect(result.summary).toContain("the CLI could not update the pin");
        expectCleanLog(result);
        expect(parseOutputs(result.outputs)["pull-requests"]).toBe("[]");
      } finally {
        result.dispose();
      }
    }
  }, 120_000);

  test("a hash on the ledger that moved between the check and the update proposes nothing", async () => {
    const s = await scenario(1);
    const result = await run(s, { FAKE_UPDATE: JSON.stringify({ [s.ids[0] ?? ""]: "moved" }) });
    try {
      expect(s.fake.writes()).toEqual([]);
      expect(result.summary).toContain("changed between the check and the update");
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("a drift that is not a change of the code hash proposes nothing", async () => {
    const report = hostileReport(1, ["drift"]);
    const [only] = report.contracts;
    if (only === undefined) throw new Error("contract");
    const { fake, ws } = await repository(STAND_IN_LOCK);
    fakes.push(fake);
    const dir = tempDir();
    const file = join(dir, "check.json");
    writeFileSync(file, JSON.stringify({ ...report, contracts: [{ ...only, changes: [{ field: "reach.tag", old: "a", new: "b" }] }] }));
    const result = await runGlue({ ...proposeEnv(fake, ws, standIn), FAKE_CLI_OUTPUT: file, FAKE_CLI_EXIT: "1" }, ws.dir);
    try {
      expect(fake.writes()).toEqual([]);
      expect(result.summary).toContain("not a change of the code hash");
    } finally {
      result.dispose();
    }
  }, 60_000);
});

describe("big and many", () => {
  test("a report of 100,000 characters is cut at a line boundary under the cap, with the last line kept", async () => {
    const dir = tempDir();
    const report = join(dir, "report.md");
    const lines = Array.from({ length: 5_000 }, (_, i) => `| row ${String(i).padStart(6, "0")} | \`value ${String(i)}\` |`);
    writeFileSync(report, `# wasmlock update\n\n${lines.join("\n")}\n`);
    expect(readFileSync(report, "utf8").length).toBeGreaterThan(100_000);
    const s = await scenario(1, ["drift"], { FAKE_REPORT: report });
    const result = await run(s);
    try {
      expect(result.code).toBe(0);
      const body = s.fake.pulls()[0]?.body ?? "";
      expect(body.length).toBeLessThanOrEqual(MAX_BODY);
      expect(body.length).toBeLessThan(65_536);
      expect(body).toContain("> The report was cut here because it is too long for a description.");
      expect(body.trimEnd().endsWith("This changes only the entry of this contract in `wasmlock.json` on `main`.")).toBe(true);
      const kept = body.slice(0, body.indexOf("\n\n> The report was cut")).split("\n").filter((line) => line.startsWith("| row "));
      for (const line of kept) expect(line).toMatch(/^\| row \d{6} \| `value \d+` \|$/);
      expect(kept.length).toBeGreaterThan(1000);
      expect(kept.length).toBeLessThan(lines.length);
    } finally {
      result.dispose();
    }
  }, 60_000);

  test("3 MiB of report is cut in linear time, and more than 4 MiB is a failure of that contract only", async () => {
    const dir = tempDir();
    const big = join(dir, "big.md");
    writeFileSync(big, "a long line of the report\n".repeat(120_000));
    const s = await scenario(1, ["drift"], { FAKE_REPORT: big });
    const start = performance.now();
    const result = await run(s);
    try {
      expect(performance.now() - start).toBeLessThan(15_000);
      expect(s.fake.pulls()[0]?.body?.length ?? 0).toBeLessThanOrEqual(MAX_BODY);
    } finally {
      result.dispose();
    }
    const huge = join(dir, "huge.md");
    writeFileSync(huge, "a long line of the report\n".repeat(200_000));
    const t = await scenario(1, ["drift"], { FAKE_REPORT: huge });
    const failed = await run(t);
    try {
      expect(failed.code).toBe(1);
      expect(t.fake.writes()).toEqual([]);
      expect(failed.summary).toContain("larger than 4 MiB");
    } finally {
      failed.dispose();
    }
  }, 60_000);

  test("5,000 drifted contracts: the first 50 are proposed and the summary says how many wait for the next run", async () => {
    const s = await scenario(5000, ["drift"]);
    const start = performance.now();
    const result = await run(s, { WASMLOCK_ACTION_PR_LIMIT: "100" });
    try {
      expect(result.code).toBe(0);
      expect(s.fake.pulls()).toHaveLength(50);
      expect(result.summary).toContain("5000 contracts drifted: the first 50 were processed and 4950 are left for the next run.");
      expect(Buffer.byteLength(result.summary)).toBeLessThan(512 * 1024);
      expect(JSON.parse(parseOutputs(result.outputs)["pull-requests"] ?? "[]") as string[]).toHaveLength(50);
      expect(performance.now() - start).toBeLessThan(120_000);
      expectCleanLog(result);
    } finally {
      result.dispose();
    }
  }, 200_000);

  test("5,000 pending contracts: the first 50 get an issue", async () => {
    const dir = tempDir();
    const diff = join(dir, "diff.md");
    writeFileSync(diff, "# a pending diff\n");
    const s = await scenario(5000, ["pending"], { FAKE_DIFF_OUTPUT: diff });
    const result = await run(s);
    try {
      expect(result.code).toBe(0);
      expect(s.fake.issues()).toHaveLength(50);
      expect(result.summary).toContain("5000 contracts are pending: the first 50 were processed and 4950 are left for the next run.");
    } finally {
      result.dispose();
    }
  }, 200_000);
});

describe("hostile text", () => {
  test("every title is plain, whatever the label of the contract says", async () => {
    const s = await scenario(40, ["drift"]);
    const result = await run(s, { WASMLOCK_ACTION_PR_LIMIT: "100" });
    try {
      expect(result.code).toBe(0);
      expect(s.fake.pulls()).toHaveLength(40);
      for (const pull of s.fake.pulls()) expect(pull.title, pull.title).toMatch(/^chore\(wasmlock\): re-pin [A-Za-z0-9 ._-]{1,40} to [0-9a-f]{8}$/);
      expect(HOSTILE_TEXT.length).toBeGreaterThan(20);
      expectCleanLog(result);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("an issue title is plain text, over a hostile label, with the candidate hash", async () => {
    const dir = tempDir();
    const diff = join(dir, "diff.md");
    writeFileSync(diff, "# a pending diff\n");
    const s = await scenario(40, ["pending"], { FAKE_DIFF_OUTPUT: diff });
    const result = await run(s);
    try {
      expect(result.code).toBe(0);
      expect(s.fake.issues()).toHaveLength(40);
      for (const issue of s.fake.issues()) expect(issue.title, issue.title).toMatch(/^wasmlock: upgrade pending for [A-Za-z0-9 ._-]{1,40} \([0-9a-f]{8}\)$/);
      expectCleanLog(result);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("the hostile fixture: the title and the body the API received carry no live markdown, no control or bidirectional character, no command", async () => {
    const lock = lockText("hostile.json");
    const { fake, ws } = await repository(lock);
    fakes.push(fake);
    const result = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: hostile.url });
    try {
      expect(result.code).toBe(0);
      expect(fake.pulls()).toHaveLength(1);
      const [pull] = fake.pulls();
      expect(pull?.title).toMatch(/^chore\(wasmlock\): re-pin [A-Za-z0-9 ._-]{1,40} to [0-9a-f]{8}$/);
      for (const text of [pull?.title ?? "", pull?.body ?? "", ...fake.writes().map((w) => w.raw), ...fake.writes().map((w) => String(w.body && JSON.stringify(w.body)))]) {
        expect(TERMINAL_FORBIDDEN.test(text)).toBe(false);
      }
      expect(markdownViolations(pull?.body ?? "")).toEqual([]);
      const outside = (pull?.body ?? "").replace(/(`+)[^]*?\1/g, "");
      expect(outside).not.toMatch(/@|<|!\[|\]\(/);
      expectCleanLog(result);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a link in the summary or the outputs comes only from a URL on the host of the API or of the server", async () => {
    const s = await scenario(1, ["drift"], {}, { htmlUrl: (_origin, _repo, kind, number) => `https://evil.example/${kind}/${String(number)}` });
    const result = await run(s);
    try {
      expect(result.code).toBe(0);
      expect(s.fake.pulls()).toHaveLength(1);
      expect(result.summary).not.toContain("evil.example");
      expect(result.stdout).not.toContain("evil.example");
      expect(parseOutputs(result.outputs)["pull-requests"]).toBe("[]");
    } finally {
      result.dispose();
    }
  }, 60_000);
});
