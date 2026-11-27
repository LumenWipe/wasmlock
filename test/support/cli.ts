import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = new URL("../../src/cli.ts", import.meta.url).pathname;

export interface CliResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

/** Runs the CLI from source in `cwd`, with the endpoint variables cleared so a test never reaches a real node. */
export async function runCli(args: readonly string[], cwd: string, env: Record<string, string | undefined> = {}): Promise<CliResult> {
  const merged: Record<string, string | undefined> = { ...process.env, WASMLOCK_RPC_URL: undefined, WASMLOCK_RPC_HEADERS: undefined, ...env };
  const child = Bun.spawn(["bun", CLI, ...args], { cwd, env: merged, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, out, err };
}

const fixture = (name: string): string => new URL(`../fixtures/${name}`, import.meta.url).pathname;

/** A scratch directory that holds copies of the named lockfile fixtures; remove it with `dispose`. */
export function scratch(lockfiles: Record<string, string> = {}): { readonly dir: string; readonly dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-cli-"));
  for (const [name, source] of Object.entries(lockfiles)) cpSync(fixture(`lockfile/${source}`), join(dir, name));
  return { dir, dispose: () => { rmSync(dir, { recursive: true, force: true }); } };
}
