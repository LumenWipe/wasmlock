import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { COMMIT_PREFIX, PROPOSED_LINE } from "../action/propose.ts";
import { parseLockfile, serializeLockfile } from "../src/lockfile.ts";
import { PROPOSAL_STATEMENT } from "../src/update.ts";
import { fixturePath, parseOutputs, type GlueResult } from "./support/action.ts";
import type { FakeGitHub } from "./support/github-fake.ts";
import { builtPackage } from "./support/package.ts";
import { disposeAll, lockText, propose, repository, REPOSITORY, type Workspace } from "./support/propose.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";
import { AQUARIUS_ROUTER, ROUTER_HASH, SOROSWAP_AGGREGATOR } from "./support/fixtures.ts";

/**
 * The propose mode, end to end: `node action/main.ts` against the built CLI, the offline replay
 * server for the ledger and the stateful fake of the GitHub API. Nothing reaches a network.
 */

let pkg: string;
let upgrades: ReplayServer;
let pendingServer: ReplayServer;
const fakes: FakeGitHub[] = [];

beforeAll(async () => {
  pkg = builtPackage();
  upgrades = await startReplayServer([fixturePath("rpc/diff-upgrades.json"), fixturePath("rpc/upgrade-events.json")]);
  pendingServer = await startReplayServer([fixturePath("rpc/pending-aquarius.json")]);
}, 120_000);

afterAll(async () => {
  await Promise.all([upgrades.close(), pendingServer.close()]);
});

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.close()));
  disposeAll();
});

const ID8 = AQUARIUS_ROUTER.slice(0, 8);
const HASH8 = ROUTER_HASH.slice(0, 8);
const BRANCH = `wasmlock/mainnet-${ID8.toLowerCase()}-${HASH8}`;
const MESSAGE = `chore(wasmlock): re-pin ${ID8} to ${HASH8}`;
const TITLE = `chore(wasmlock): re-pin aquarius-router to ${HASH8}`;

async function aquarius(): Promise<{ fake: FakeGitHub; ws: Workspace; lock: string }> {
  const lock = lockText("diff-aquarius.json");
  const { fake, ws } = await repository(lock);
  fakes.push(fake);
  return { fake, ws, lock };
}

const rpc = (): Record<string, string> => ({ WASMLOCK_ACTION_RPC: upgrades.url });
const summaryOf = (result: GlueResult): string => result.summary;

describe("a drifted contract", () => {
  test("opens one branch, one commit with the fixed message, one pull request with the report, and applies the labels", async () => {
    const { fake, ws, lock } = await aquarius();
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_LABELS: "dependencies, wasmlock-bot" });
    try {
      expect(result.code).toBe(0);
      expect(result.stderr).toBe("");
      expect(fake.writes().map((r) => `${r.method} ${r.path.replace(`/repos/${REPOSITORY}`, "")}`)).toEqual([
        "POST /git/refs",
        "PUT /contents/wasmlock.json",
        "POST /pulls",
        "POST /issues/1/labels",
      ]);
      expect(fake.commitsOf(BRANCH)).toEqual([{ sha: expect.any(String) as string, message: MESSAGE }]);
      const put = fake.writes()[1]?.body as Record<string, unknown>;
      expect(Object.keys(put).sort()).toEqual(["branch", "content", "message", "sha"]);
      const text = fake.fileAt(BRANCH, "wasmlock.json") ?? "";
      expect(text).not.toBe(lock);
      expect(text).toContain(ROUTER_HASH);
      expect(serializeLockfile(parseLockfile(text))).toBe(text);
      expect(fake.fileAt("main", "wasmlock.json")).toBe(lock);

      const [pull] = fake.pulls();
      expect(fake.pulls()).toHaveLength(1);
      expect(pull).toMatchObject({ title: TITLE, head: BRANCH, base: "main", state: "open", labels: ["dependencies", "wasmlock-bot"] });
      const body = pull?.body ?? "";
      expect(body.startsWith(`${PROPOSED_LINE}\n\n# wasmlock update`)).toBe(true);
      expect(body).toContain(PROPOSAL_STATEMENT);
      expect(body).toContain("## Interface diff");
      expect(body.trimEnd().endsWith("This changes only the entry of this contract in `wasmlock.json` on `main`.")).toBe(true);
      expect(Object.keys(fake.writes()[2]?.body as object).sort()).toEqual(["base", "body", "draft", "head", "title"]);
      expect((fake.writes()[2]?.body as Record<string, unknown>)["draft"]).toBe(false);

      const outputs = parseOutputs(result.outputs);
      expect(outputs["pull-requests"]).toBe(JSON.stringify([`${fake.url}/${REPOSITORY}/pull/1`]));
      expect(outputs["issues"]).toBe("[]");
      expect(outputs["status"]).toBe("drift");
      expect(summaryOf(result)).toContain("## wasmlock propose");
      expect(summaryOf(result)).toMatch(/\| pull request \| `CBQDHNBF[A-Z0-9]+` \| created \[#1\]\(/);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a label that cannot be added is a warning: the pull request stays and the run passes", async () => {
    const { fake, ws } = await aquarius();
    fake.inject({ match: /POST .*\/issues\/\d+\/labels$/, status: 403, body: { message: "Resource not accessible by integration" } });
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_LABELS: "dependencies" });
    try {
      expect(result.code).toBe(0);
      expect(fake.pulls()).toHaveLength(1);
      expect(fake.pulls()[0]?.labels).toEqual([]);
      expect(result.stdout).toContain("::warning title=wasmlock propose::CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK the labels could not be added to the pull request");
      expect(summaryOf(result)).toContain("the labels could not be added");
      expect(parseOutputs(result.outputs)["pull-requests"]).toBe(JSON.stringify([`${fake.url}/${REPOSITORY}/pull/1`]));
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a second run against the same state performs only reads", async () => {
    const { fake, ws } = await aquarius();
    const first = await propose(fake, ws, pkg, rpc());
    first.dispose();
    fake.clearLog();
    const second = await propose(fake, ws, pkg, rpc());
    try {
      expect(second.code).toBe(0);
      expect(fake.requests.length).toBeGreaterThan(0);
      expect(fake.writes()).toEqual([]);
      expect(parseOutputs(second.outputs)["pull-requests"]).toBe("[]");
      expect(summaryOf(second)).toContain("| unchanged |".replace("| unchanged |", "unchanged"));
      expect(fake.commitsOf(BRANCH)).toHaveLength(1);
    } finally {
      second.dispose();
    }
  }, 120_000);

  test("a lockfile that changed since the branch was written adds one commit on top and updates the body, without a force", async () => {
    const { fake, ws, lock } = await aquarius();
    fake.seedBranch(BRANCH, [{ message: MESSAGE, files: { "wasmlock.json": `${lock}\nstale\n` } }]);
    const number = fake.seedPull({ branch: BRANCH, title: "an old title", body: "an old body" });
    const before = fake.commitsOf(BRANCH)[0]?.sha;
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(result.code).toBe(0);
      expect(fake.writes().map((r) => r.method)).toEqual(["PUT", "PATCH"]);
      const commits = fake.commitsOf(BRANCH);
      expect(commits.map((c) => c.message)).toEqual([MESSAGE, MESSAGE]);
      expect(commits[0]?.sha).toBe(before);
      expect(fake.fileAt(BRANCH, "wasmlock.json")).toContain(ROUTER_HASH);
      expect(fake.item(number)).toMatchObject({ title: TITLE, state: "open" });
      expect(fake.item(number)?.body).toStartWith(PROPOSED_LINE);
      expect(parseOutputs(result.outputs)["pull-requests"]).toBe(JSON.stringify([`${fake.url}/${REPOSITORY}/pull/${String(number)}`]));
      expect(fake.writes().some((r) => r.method === "POST" && r.path.endsWith("/pulls"))).toBe(false);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a title or body that differs, with the branch already right, updates the pull request and writes no commit", async () => {
    const { fake, ws } = await aquarius();
    (await propose(fake, ws, pkg, rpc())).dispose();
    const [pull] = fake.pulls();
    if (pull === undefined) throw new Error("no pull request");
    pull.title = "edited by a person";
    fake.clearLog();
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.writes().map((r) => r.method)).toEqual(["PATCH"]);
      expect(Object.keys(fake.writes()[0]?.body as object)).toEqual(["title"]);
      expect(pull.title).toBe(TITLE);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("the ledger number of a run alone is not a change", async () => {
    const { fake, ws } = await aquarius();
    (await propose(fake, ws, pkg, rpc())).dispose();
    const [pull] = fake.pulls();
    if (pull === undefined) throw new Error("no pull request");
    pull.body = (pull.body ?? "").replace(/read at ledger \d+/, "read at ledger 1");
    expect(pull.body).toContain("read at ledger 1.");
    fake.clearLog();
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a commit of a person on the branch means no write at all", async () => {
    const { fake, ws, lock } = await aquarius();
    fake.seedBranch(BRANCH, [{ message: MESSAGE, files: { "wasmlock.json": `${lock}\nstale\n` } }, { message: "fix: tune the pin by hand" }]);
    fake.seedPull({ branch: BRANCH });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(result.code).toBe(0);
      expect(fake.writes()).toEqual([]);
      expect(summaryOf(result)).toContain("a person pushed to this branch");
      expect(parseOutputs(result.outputs)["pull-requests"]).toBe("[]");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a commit whose message only starts like ours, or carries a body, is a person's", async () => {
    for (const message of [`${COMMIT_PREFIX} ${ID8} to ${HASH8}\n\nmore words`, `${COMMIT_PREFIX} by hand`, `${MESSAGE} `]) {
      const { fake, ws } = await aquarius();
      fake.seedBranch(BRANCH, [{ message }]);
      fake.seedPull({ branch: BRANCH });
      const result = await propose(fake, ws, pkg, rpc());
      try {
        expect(fake.writes()).toEqual([]);
        expect(summaryOf(result)).toContain("left-alone");
      } finally {
        result.dispose();
      }
    }
  }, 120_000);

  test("a pull request closed without a merge means ignore this version: no write, and the summary says so", async () => {
    const { fake, ws } = await aquarius();
    fake.seedBranch(BRANCH, [{ message: MESSAGE }]);
    fake.seedPull({ branch: BRANCH, state: "closed" });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(result.code).toBe(0);
      expect(fake.writes()).toEqual([]);
      expect(summaryOf(result)).toContain("a person closed the pull request for this version without a merge, so it is ignored");
      expect(result.stdout).toContain("ignored #1");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a merged pull request for the version is not proposed again", async () => {
    const { fake, ws } = await aquarius();
    fake.seedPull({ branch: BRANCH, state: "closed", merged: true });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.writes()).toEqual([]);
      expect(summaryOf(result)).toContain("was merged earlier");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a branch with our commits and no pull request is completed, not recreated", async () => {
    const { fake, ws } = await aquarius();
    fake.seedBranch(BRANCH, []);
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(result.code).toBe(0);
      expect(fake.writes().map((r) => r.method)).toEqual(["POST", "PUT", "POST"]);
      expect(fake.pulls()).toHaveLength(1);
      expect(fake.commitsOf(BRANCH)).toHaveLength(1);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a branch of that name with a commit of a person and no pull request is left alone", async () => {
    const { fake, ws } = await aquarius();
    fake.seedBranch(BRANCH, [{ message: "wip" }]);
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.writes().map((r) => r.method)).toEqual(["POST"]);
      expect(fake.pulls()).toHaveLength(0);
      expect(summaryOf(result)).toContain("left alone");
    } finally {
      result.dispose();
    }
  }, 120_000);
});

describe("the open limit", () => {
  test("at the limit no new pull request is opened, and the summary says so", async () => {
    const { fake, ws } = await aquarius();
    fake.seedBranch("wasmlock/mainnet-caaaaaaa-11111111", [{ message: "chore(wasmlock): re-pin CAAAAAAA to 11111111" }]);
    fake.seedPull({ branch: "wasmlock/mainnet-caaaaaaa-11111111" });
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_PR_LIMIT: "1" });
    try {
      expect(result.code).toBe(0);
      expect(fake.writes()).toEqual([]);
      expect(summaryOf(result)).toContain("the limit of 1 open pull requests is reached");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("below the limit it opens one, and an existing pull request is still updated at the limit", async () => {
    const { fake, ws, lock } = await aquarius();
    fake.seedBranch(BRANCH, [{ message: MESSAGE, files: { "wasmlock.json": `${lock}\nstale\n` } }]);
    fake.seedPull({ branch: BRANCH });
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_PR_LIMIT: "1" });
    try {
      expect(fake.writes().map((r) => r.method)).toEqual(["PUT", "PATCH"]);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a limit of 0 opens nothing", async () => {
    const { fake, ws } = await aquarius();
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_PR_LIMIT: "0" });
    try {
      expect(fake.writes()).toEqual([]);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("pull requests of other branches on pages beyond the first are read: 250 of them, ours on the third page, count against the limit", async () => {
    const { fake, ws } = await aquarius();
    fake.seedFiller(230);
    for (const n of [1, 2, 3]) {
      const branch = `wasmlock/mainnet-cbbbbbb${String(n)}-2222222${String(n)}`;
      fake.seedBranch(branch, [{ message: "chore(wasmlock): re-pin CBBBBBB1 to 22222221" }]);
      fake.seedPull({ branch });
    }
    fake.seedFiller(17);
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_PR_LIMIT: "3" });
    try {
      expect(fake.pulls()).toHaveLength(250);
      expect(fake.writes()).toEqual([]);
      expect(summaryOf(result)).toContain("the limit of 3 open pull requests is reached");
      const lists = fake.requests.filter((r) => r.method === "GET" && r.path.endsWith("/pulls") && r.url.includes("state=open"));
      expect(lists.map((r) => new URL(r.url, fake.url).searchParams.get("page"))).toEqual(["1", "2", "3"]);
    } finally {
      result.dispose();
    }
  }, 120_000);
});

describe("superseding", () => {
  test("a newer hash closes the older pull request of the same contract with a comment, and deletes its branch", async () => {
    const { fake, ws } = await aquarius();
    const old = `wasmlock/mainnet-${ID8.toLowerCase()}-deadbeef`;
    fake.seedBranch(old, [{ message: `${COMMIT_PREFIX} ${ID8} to deadbeef` }]);
    const olderNumber = fake.seedPull({ branch: old });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(result.code).toBe(0);
      const created = fake.pulls().find((p) => p.head === BRANCH);
      expect(created).toBeDefined();
      expect(fake.item(olderNumber)).toMatchObject({ state: "closed", comments: [`This pull request is superseded by #${String(created?.number)}.`] });
      expect(fake.branches()).not.toContain(old);
      expect(fake.branches()).toContain(BRANCH);
      expect(summaryOf(result)).toContain("superseded");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("the branch of a person is never deleted, nor its pull request closed", async () => {
    const { fake, ws } = await aquarius();
    const old = `wasmlock/mainnet-${ID8.toLowerCase()}-cafebabe`;
    fake.seedBranch(old, [{ message: `${COMMIT_PREFIX} ${ID8} to cafebabe` }, { message: "docs: my notes" }]);
    const olderNumber = fake.seedPull({ branch: old });
    const mine = `wasmlock/mainnet-${ID8.toLowerCase()}-deadbeef`;
    fake.seedBranch(mine, [{ message: `${COMMIT_PREFIX} ${ID8} to deadbeef` }]);
    const closable = fake.seedPull({ branch: mine });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.item(olderNumber)).toMatchObject({ state: "open", comments: [] });
      expect(fake.branches()).toContain(old);
      expect(fake.item(closable)?.state).toBe("closed");
      expect(fake.branches()).not.toContain(mine);
      expect(summaryOf(result)).toContain("an older proposal for this contract holds a commit of a person, so it was not closed");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a pull request of another contract is not superseded", async () => {
    const { fake, ws } = await aquarius();
    const other = `wasmlock/mainnet-${SOROSWAP_AGGREGATOR.slice(0, 8).toLowerCase()}-deadbeef`;
    fake.seedBranch(other, [{ message: `${COMMIT_PREFIX} ${SOROSWAP_AGGREGATOR.slice(0, 8)} to deadbeef` }]);
    const number = fake.seedPull({ branch: other });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.item(number)?.state).toBe("open");
      expect(fake.branches()).toContain(other);
    } finally {
      result.dispose();
    }
  }, 120_000);
});

describe("several contracts", () => {
  test("two drifted contracts get two independent proposals, each computed from the same base and touching only its own entry", async () => {
    const aq = parseLockfile(lockText("diff-aquarius.json"));
    const so = parseLockfile(lockText("diff-soroswap.json"));
    const both = serializeLockfile({ ...aq, contracts: [...aq.contracts, ...so.contracts] });
    const { fake, ws } = await repository(both);
    fakes.push(fake);
    const result = await propose(fake, ws, pkg, { ...rpc(), WASMLOCK_ACTION_PR_LIMIT: "5" });
    try {
      expect(result.code).toBe(0);
      expect(fake.pulls()).toHaveLength(2);
      expect(fake.branches().filter((b) => b.startsWith("wasmlock/")).sort()).toEqual([`wasmlock/mainnet-${SOROSWAP_AGGREGATOR.slice(0, 8).toLowerCase()}-72138d72`, BRANCH]);
      const base = parseLockfile(both);
      const entries = (text: string): Map<string, string> => new Map(parseLockfile(text).contracts.map((c) => [c.id, JSON.stringify(c)]));
      const baseEntries = entries(both);
      for (const [branch, own] of [[BRANCH, AQUARIUS_ROUTER], [`wasmlock/mainnet-${SOROSWAP_AGGREGATOR.slice(0, 8).toLowerCase()}-72138d72`, SOROSWAP_AGGREGATOR]] as const) {
        const mine = entries(fake.fileAt(branch, "wasmlock.json") ?? "");
        for (const contract of base.contracts) {
          if (contract.id === own) expect(mine.get(contract.id)).not.toBe(baseEntries.get(contract.id));
          else expect(mine.get(contract.id)).toBe(baseEntries.get(contract.id));
        }
      }
      expect(JSON.parse(parseOutputs(result.outputs)["pull-requests"] ?? "[]") as string[]).toHaveLength(2);
    } finally {
      result.dispose();
    }
  }, 120_000);
});

describe("pending upgrades", () => {
  const pendingLock = (): string => lockText("diff-aquarius-pending.json");
  const TITLE_PENDING = `wasmlock: upgrade pending for aquarius-router (${HASH8})`;

  test("a pending contract opens one labelled issue with the diff, a second run leaves it alone", async () => {
    const { fake, ws } = await repository(pendingLock());
    fakes.push(fake);
    const first = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url });
    try {
      expect(first.code).toBe(0);
      expect(fake.writes().map((r) => `${r.method} ${r.path.replace(`/repos/${REPOSITORY}`, "")}`)).toEqual(["POST /labels", "POST /issues"]);
      const [issue] = fake.issues();
      expect(fake.issues()).toHaveLength(1);
      expect(issue).toMatchObject({ title: TITLE_PENDING, labels: ["wasmlock"], state: "open" });
      expect(issue?.body).toContain("early warning");
      expect(issue?.body).toContain("### Contract interface diff:");
      expect(issue?.body).toContain("Candidate code hash (pending upgrade, compared with the pin)");
      expect(parseOutputs(first.outputs)["issues"]).toBe(JSON.stringify([`${fake.url}/${REPOSITORY}/issues/1`]));
      expect(parseOutputs(first.outputs)["pull-requests"]).toBe("[]");
      expect(parseOutputs(first.outputs)["status"]).toBe("pending");
    } finally {
      first.dispose();
    }
    fake.clearLog();
    const second = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url });
    try {
      expect(fake.writes()).toEqual([]);
      expect(fake.issues()).toHaveLength(1);
      expect(parseOutputs(second.outputs)["issues"]).toBe("[]");
    } finally {
      second.dispose();
    }
  }, 120_000);

  test("a changed diff edits the body of the issue and nothing else", async () => {
    const { fake, ws } = await repository(pendingLock());
    fakes.push(fake);
    const number = fake.seedIssue({ title: TITLE_PENDING, labels: ["wasmlock"], body: "old" });
    const result = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url });
    try {
      expect(fake.writes().map((r) => r.method)).toEqual(["PATCH"]);
      expect(fake.item(number)?.body).toContain("early warning");
      expect(fake.item(number)?.state).toBe("open");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("when the upgrade is applied the issue is closed with a fixed comment, and the drift gets its pull request", async () => {
    const lock = lockText("diff-aquarius.json");
    const { fake, ws } = await repository(lock);
    fakes.push(fake);
    const number = fake.seedIssue({ title: TITLE_PENDING, labels: ["wasmlock"], body: "early warning" });
    const result = await propose(fake, ws, pkg, rpc());
    try {
      expect(fake.item(number)).toMatchObject({ state: "closed", stateReason: "completed" });
      expect(fake.item(number)?.comments).toHaveLength(1);
      expect(fake.item(number)?.comments[0]).toContain("no longer pending");
      expect(fake.pulls()).toHaveLength(1);
      const outputs = parseOutputs(result.outputs);
      expect(JSON.parse(outputs["issues"] ?? "[]") as string[]).toEqual([`${fake.url}/${REPOSITORY}/issues/${String(number)}`]);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("an issue a person closed is not reopened and not replaced: no write, and the summary says so", async () => {
    const { fake, ws } = await repository(pendingLock());
    fakes.push(fake);
    const number = fake.seedIssue({ title: TITLE_PENDING, labels: ["wasmlock"], body: "old", state: "closed" });
    const result = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url });
    try {
      expect(result.code).toBe(0);
      expect(fake.writes()).toEqual([]);
      expect(fake.item(number)?.state).toBe("closed");
      expect(fake.issues()).toHaveLength(1);
      expect(summaryOf(result)).toContain("a person closed the early warning for this candidate, so it is ignored");
      expect(summaryOf(result)).toContain("| issue |");
      expect(parseOutputs(result.outputs)["issues"]).toBe("[]");
      const lists = fake.requests.filter((r) => r.method === "GET" && r.path.endsWith("/issues"));
      expect(lists.map((r) => new URL(r.url, fake.url).searchParams.get("state"))).toEqual(["all"]);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("a different candidate hash is a new issue, and the closed one of the old candidate stays closed", async () => {
    const { fake, ws } = await repository(pendingLock());
    fakes.push(fake);
    fake.seedIssue({ title: "wasmlock: upgrade pending for aquarius-router (deadbeef)", labels: ["wasmlock"], state: "closed" });
    const result = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url });
    try {
      expect(fake.writes().map((r) => r.method)).toEqual(["POST"]);
      expect(fake.issues().map((i) => `${i.title} ${i.state}`)).toEqual(["wasmlock: upgrade pending for aquarius-router (deadbeef) closed", `${TITLE_PENDING} open`]);
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("pending-issues false makes no issue and no label call", async () => {
    const { fake, ws } = await repository(pendingLock());
    fakes.push(fake);
    const result = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url, WASMLOCK_ACTION_PENDING_ISSUES: "false" });
    try {
      expect(fake.requests.filter((r) => r.path.includes("/issues") || r.path.includes("/labels"))).toEqual([]);
      expect(fake.writes()).toEqual([]);
      expect(parseOutputs(result.outputs)["issues"]).toBe("[]");
    } finally {
      result.dispose();
    }
  }, 120_000);

  test("when the label cannot be created the open issues are searched by title, and a new issue carries no label", async () => {
    const { fake, ws } = await repository(pendingLock());
    fakes.push(fake);
    fake.inject({ match: /POST .*\/labels$/, status: 403, body: { message: "Resource not accessible by integration" } });
    const number = fake.seedIssue({ title: TITLE_PENDING, body: "old" });
    const result = await propose(fake, ws, pkg, { WASMLOCK_ACTION_RPC: pendingServer.url });
    try {
      expect(result.code).toBe(0);
      expect(result.stdout).toContain("::warning title=wasmlock propose::the wasmlock label could not be created, so open issues are searched by title");
      expect(fake.item(number)?.body).toContain("early warning");
      expect(fake.issues()).toHaveLength(1);
    } finally {
      result.dispose();
    }
  }, 120_000);
});
