import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixturePath, runGlue, type GlueResult } from "./action.ts";
import { startFakeGitHub, type FakeGitHub, type FakeOptions } from "./github-fake.ts";

/** The token every propose test gives the glue. A test asserts that it appears nowhere but in an Authorization header. */
export const TOKEN = "ghs_selftest_Zk9Q2mXv7LpR4tYw";
export const REPOSITORY = "acme/widgets";

/**
 * A stand-in `dist/cli.js` for `check`, `update` and `diff --pending`, driven by environment
 * variables, for the cases a recorded ledger cannot produce. It writes what it saw (command line
 * and the whole environment) to FAKE_SEEN, so a test can assert what the CLI never received.
 *   check: prints FAKE_CLI_OUTPUT, exits FAKE_CLI_EXIT.
 *   update: FAKE_UPDATE is a JSON object from contract id to "ok" (default), "not-updated", "crash" or "moved".
 *   diff: prints FAKE_DIFF_OUTPUT (a file), exits FAKE_DIFF_EXIT.
 */
export const PROPOSE_CLI = `
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const [command, ...args] = process.argv.slice(2);
const flag = (name) => args.find((a) => a.startsWith("--" + name + "="))?.slice(name.length + 3);
if (process.env.FAKE_SEEN) appendFileSync(process.env.FAKE_SEEN, JSON.stringify({ command, args, env: process.env }) + "\\n");
if (command === "check") {
  process.stdout.write(readFileSync(process.env.FAKE_CLI_OUTPUT, "utf8"));
  process.exitCode = Number(process.env.FAKE_CLI_EXIT ?? 0);
} else if (command === "diff") {
  process.stdout.write(readFileSync(process.env.FAKE_DIFF_OUTPUT, "utf8"));
  process.exitCode = Number(process.env.FAKE_DIFF_EXIT ?? 0);
} else if (command === "update") {
  const id = args[0];
  const mode = JSON.parse(process.env.FAKE_UPDATE ?? "{}")[id] ?? "ok";
  const check = JSON.parse(readFileSync(process.env.FAKE_CLI_OUTPUT, "utf8"));
  const contract = check.contracts.find((c) => c.id === id);
  const hash = contract.changes.find((c) => c.field === "wasmHash").new;
  if (mode === "crash") { process.stderr.write("boom\\n"); process.exitCode = 4; }
  else if (mode === "not-updated") {
    process.stdout.write(JSON.stringify({ version: 1, contracts: [{ id, outcome: "not-updated", reasons: [process.env.FAKE_REASON ?? "the upgrade could not be located"] }] }));
    process.exitCode = 3;
  } else {
    const shown = mode === "moved" ? "f".repeat(64) : hash;
    const lock = flag("lockfile");
    writeFileSync(lock, readFileSync(lock, "utf8") + JSON.stringify({ id, hash }) + "\\n");
    const dir = flag("report-dir");
    mkdirSync(dir, { recursive: true });
    writeFileSync(dir + "/report.md", process.env.FAKE_REPORT ? readFileSync(process.env.FAKE_REPORT, "utf8") : "# wasmlock update\\n\\n" + id + " -> " + hash + "\\n");
    process.stdout.write(JSON.stringify({ version: 1, contracts: [{ id, outcome: "updated", reasons: [], after: { wasmHash: shown } }] }));
  }
}
`;

export interface Workspace {
  readonly dir: string;
  readonly lock: string;
}

const scratch: string[] = [];

export function disposeAll(): void {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** A temp directory that holds `wasmlock.json` with the given text, as the checkout of a repository would. */
export function workspace(lock: string): Workspace {
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-ws-"));
  scratch.push(dir);
  writeFileSync(join(dir, "wasmlock.json"), lock);
  return { dir, lock };
}

export const lockText = (name: string): string => readFileSync(fixturePath(`lockfile/${name}`), "utf8");

/** A fake GitHub whose default branch holds `wasmlock.json` with the text, and a workspace that holds the same. */
export async function repository(lock: string, options: { files?: Record<string, string>; pageMax?: number; htmlUrl?: FakeOptions["htmlUrl"] } = {}): Promise<{ fake: FakeGitHub; ws: Workspace }> {
  const headSha = "a".repeat(40);
  const fake = await startFakeGitHub({ token: TOKEN, headSha, files: { "wasmlock.json": lock, ...options.files }, ...(options.pageMax === undefined ? {} : { pageMax: options.pageMax }), ...(options.htmlUrl === undefined ? {} : { htmlUrl: options.htmlUrl }) });
  return { fake, ws: workspace(lock) };
}

/** The environment of a propose run against the fake. */
export function proposeEnv(fake: FakeGitHub, ws: Workspace, pkg: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    WASMLOCK_ACTION_PACKAGE_DIR: pkg,
    WASMLOCK_ACTION_MODE: "propose",
    WASMLOCK_ACTION_TOKEN: TOKEN,
    WASMLOCK_ACTION_API_URL: fake.url,
    WASMLOCK_ACTION_FAIL_ON: "incomplete",
    GITHUB_REPOSITORY: REPOSITORY,
    GITHUB_SHA: fake.headSha,
    GITHUB_WORKSPACE: ws.dir,
    GITHUB_SERVER_URL: "https://github.com",
    ...extra,
  };
}

export async function propose(fake: FakeGitHub, ws: Workspace, pkg: string, extra: Record<string, string> = {}): Promise<GlueResult> {
  return runGlue(proposeEnv(fake, ws, pkg, extra), ws.dir);
}

/** Every file under a directory, as text. For asserting that a secret was written nowhere. */
export function allFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...allFiles(path));
    else out.push(readFileSync(path, "utf8"));
  }
  return out;
}

export function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-t-"));
  scratch.push(dir);
  mkdirSync(dir, { recursive: true });
  return dir;
}
