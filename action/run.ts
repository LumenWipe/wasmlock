import { appendFileSync, chmodSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ActionError,
  buildAnnotations,
  buildSummary,
  checkPlainInput,
  countStatuses,
  failingStatuses,
  loadRenderers,
  MAX_CLI_BYTES,
  outputsText,
  parseFailOn,
  parseReport,
  runCommand,
  scrub,
  stopBlock,
  textReport,
  worstStatus,
  type Counts,
  type Outputs,
  type Renderers,
} from "./glue.ts";
import type { CheckReport } from "../src/check.ts";

type Env = Readonly<Record<string, string | undefined>>;

const NO_COUNTS: Counts = { drift: 0, pending: 0, incomplete: 0, clean: 0 };

/** Where the action.yml puts what the inputs say. Every input arrives through the environment, none through a command line. */
const INPUT_VARIABLES = [
  "WASMLOCK_ACTION_LOCKFILE",
  "WASMLOCK_ACTION_RULES",
  "WASMLOCK_ACTION_RPC",
  "WASMLOCK_ACTION_FAIL_ON",
  "WASMLOCK_ACTION_WORKING_DIRECTORY",
  "WASMLOCK_ACTION_PACKAGE_DIR",
] as const;

const out = (text: string): void => {
  process.stdout.write(text);
};

/**
 * Runs `wasmlock check --json`, reports and decides. Returns the exit code of this step: 1 when the
 * CLI exited 4, when its output cannot be used, or when a status named in `fail-on` is present.
 */
export async function runAction(env: Env): Promise<number> {
  const files = { output: env["GITHUB_OUTPUT"], summary: env["GITHUB_STEP_SUMMARY"], temp: env["RUNNER_TEMP"] ?? tmpdir() };
  let outputs: Outputs = { status: "error", "exit-code": "4", drift: "0", pending: "0", incomplete: "0", clean: "0", report: "" };
  let summary = "";
  let code = 1;
  let render: Renderers | null = null;
  try {
    const lockfile = env["WASMLOCK_ACTION_LOCKFILE"] ?? "wasmlock.json";
    const rules = env["WASMLOCK_ACTION_RULES"] ?? "";
    const rpc = env["WASMLOCK_ACTION_RPC"] ?? "";
    const workingDirectory = env["WASMLOCK_ACTION_WORKING_DIRECTORY"] ?? ".";
    const packageDir = env["WASMLOCK_ACTION_PACKAGE_DIR"] ?? "";
    for (const [name, value] of [["lockfile", lockfile], ["rules", rules], ["rpc", rpc], ["working-directory", workingDirectory]] as const) checkPlainInput(name, value);
    const failOn = parseFailOn(env["WASMLOCK_ACTION_FAIL_ON"] ?? "drift");
    if (packageDir === "") throw new ActionError("the installed package was not found");
    render = await loadRenderers(packageDir);

    const args = ["check", "--json", `--lockfile=${lockfile === "" ? "wasmlock.json" : lockfile}`];
    if (rules !== "") args.push(`--rules=${rules}`);
    if (rpc !== "") args.push(`--rpc=${rpc}`);
    // The child gets the environment of this step minus the action's own variables. The headers
    // reach it through WASMLOCK_RPC_HEADERS, which is already in that environment, and nowhere else.
    const childEnv: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(env).filter(([name]) => !INPUT_VARIABLES.some((own) => own === name)));
    const cwd = workingDirectory === "" ? "." : workingDirectory;

    out("wasmlock check: running the installed CLI\n");
    const run = await runCommand(process.execPath, [join(packageDir, "dist", "cli.js"), ...args], { env: childEnv, cwd });
    if (run.stderr !== "") out(`wasmlock check: the CLI wrote to its error output:\n${stopBlock(scrub(run.stderr))}`);

    outputs = { ...outputs, "exit-code": String(run.code ?? 255) };
    if (run.truncated) throw new ActionError(`the CLI output is larger than ${String(MAX_CLI_BYTES)} bytes and was cut`);
    if (run.code === 4) {
      out(`::error title=wasmlock::the CLI reported a usage, lockfile or configuration error (exit code 4)\n`);
      summary = buildSummary({ report: null, counts: NO_COUNTS, status: "error", exitCode: 4, failOn, failing: [], problem: "the CLI reported a usage, lockfile or configuration error (exit code 4)" }, render);
    } else if (run.code === null || run.code > 3) {
      throw new ActionError(`the CLI ended with exit code ${String(run.code ?? "none")}, not one of 0 to 3`);
    } else {
      const report: CheckReport = parseReport(run.stdout);
      const counts = countStatuses(report);
      const status = worstStatus(counts);
      const failing = failingStatuses(counts, failOn);
      const reportPath = join(files.temp, `wasmlock-report-${randomBytes(8).toString("hex")}.json`);
      writeFileSync(reportPath, run.stdout, { mode: 0o600 });
      chmodSync(reportPath, 0o600);
      outputs = {
        status,
        "exit-code": String(run.code),
        drift: String(counts.drift),
        pending: String(counts.pending),
        incomplete: String(counts.incomplete),
        clean: String(counts.clean),
        report: reportPath,
      };
      out(stopBlock(textReport(report, render)));
      for (const line of buildAnnotations(report, failOn, render)) out(`${line}\n`);
      summary = buildSummary({ report, counts, status, exitCode: run.code, failOn, failing, problem: null }, render);
      code = failing.length > 0 ? 1 : 0;
      out(code === 1 ? `wasmlock check: status ${status}, failing on ${failing.join(", ")}\n` : `wasmlock check: status ${status}, the job passes\n`);
    }
  } catch (error) {
    const message = error instanceof ActionError ? error.message : "the action failed unexpectedly";
    out(`::error title=wasmlock::${message}\n`);
    if (summary === "" && render !== null) {
      summary = buildSummary({ report: null, counts: NO_COUNTS, status: "error", exitCode: null, failOn: new Set(), failing: [], problem: message }, render);
    } else if (summary === "") summary = `## wasmlock check\n\n**The check did not run to completion:** ${message}.\n`;
    code = 1;
  }
  if (files.summary !== undefined && files.summary !== "" && summary !== "") appendFileSync(files.summary, summary);
  if (files.output !== undefined && files.output !== "") appendFileSync(files.output, outputsText(outputs));
  return code;
}
