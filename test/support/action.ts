import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../../", import.meta.url).pathname;

export const fixturePath = (name: string): string => join(ROOT, "test", "fixtures", name);

export interface GlueResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** The lines the glue appended to the GITHUB_OUTPUT file. */
  readonly outputs: string;
  /** What it appended to the GITHUB_STEP_SUMMARY file. */
  readonly summary: string;
  readonly temp: string;
  readonly dispose: () => void;
}

/** Runs the glue as the composite action does: `node action/main.ts` with the inputs in the environment. */
export async function runGlue(env: Record<string, string>, cwd: string = ROOT): Promise<GlueResult> {
  const temp = mkdtempSync(join(tmpdir(), "wasmlock-glue-"));
  const outputFile = join(temp, "output");
  const summaryFile = join(temp, "summary");
  writeFileSync(outputFile, "");
  writeFileSync(summaryFile, "");
  const child = spawn("node", [join(ROOT, "action", "main.ts")], {
    cwd,
    env: { PATH: process.env["PATH"] ?? "", HOME: temp, RUNNER_TEMP: temp, GITHUB_OUTPUT: outputFile, GITHUB_STEP_SUMMARY: summaryFile, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  const code = await new Promise<number | null>((resolve) => child.on("close", resolve));
  return {
    code,
    stdout: Buffer.concat(out).toString("utf8"),
    stderr: Buffer.concat(err).toString("utf8"),
    outputs: readFileSync(outputFile, "utf8"),
    summary: readFileSync(summaryFile, "utf8"),
    temp,
    dispose: () => {
      rmSync(temp, { recursive: true, force: true });
    },
  };
}

/** The outputs as a map. Fails on a line that is not `name=value`: the glue writes single-line values only. */
export function parseOutputs(text: string): Record<string, string> {
  const map: Record<string, string> = {};
  for (const line of text.split("\n").filter((l) => l !== "")) {
    const at = line.indexOf("=");
    if (at < 1) throw new Error(`not an output line: ${line}`);
    map[line.slice(0, at)] = line.slice(at + 1);
  }
  return map;
}
