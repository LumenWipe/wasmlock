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
  countArchived,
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
import { GitHubClient, GitHubError, Repository, urlChecker, validateApiUrl, validateRepository } from "./github.ts";
import { buildProposeSummary, CLI_TIMEOUT_MS, logEntries, parseProposeInputs, runPropose, type ProposeInputs } from "./propose.ts";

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
  "WASMLOCK_ACTION_MODE",
  "WASMLOCK_ACTION_TOKEN",
  "WASMLOCK_ACTION_BASE_BRANCH",
  "WASMLOCK_ACTION_BRANCH_PREFIX",
  "WASMLOCK_ACTION_LABELS",
  "WASMLOCK_ACTION_PR_LIMIT",
  "WASMLOCK_ACTION_PENDING_ISSUES",
  "WASMLOCK_ACTION_API_URL",
] as const;

/** What `propose` mode needs, validated before anything runs. The token stays in this object and goes to the REST client only. */
interface ProposeSetup {
  readonly inputs: ProposeInputs;
  readonly repo: Repository;
  readonly sha: string;
  readonly workspace: string;
}

function proposeSetup(env: Env): ProposeSetup {
  const token = env["WASMLOCK_ACTION_TOKEN"] ?? "";
  if (token === "") throw new ActionError("the token input is required in propose mode");
  const inputs = parseProposeInputs(env);
  const repository = validateRepository(env["GITHUB_REPOSITORY"] ?? "");
  const configured = env["WASMLOCK_ACTION_API_URL"] ?? "";
  const apiUrl = validateApiUrl(configured !== "" ? configured : (env["GITHUB_API_URL"] ?? "https://api.github.com"));
  const sha = env["GITHUB_SHA"] ?? "";
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new ActionError("GITHUB_SHA is not a commit SHA");
  const workspace = env["GITHUB_WORKSPACE"] ?? "";
  if (workspace === "") throw new ActionError("GITHUB_WORKSPACE is not set");
  const client = new GitHubClient({ apiUrl, token });
  return { inputs, repo: new Repository(client, repository, urlChecker(apiUrl, env["GITHUB_SERVER_URL"])), sha, workspace };
}

const out = (text: string): void => {
  process.stdout.write(text);
};

/**
 * Runs `wasmlock check --json`, reports and decides. Returns the exit code of this step: 1 when the
 * CLI exited 4, when its output cannot be used, or when a status named in `fail-on` is present.
 */
export async function runAction(env: Env): Promise<number> {
  const files = { output: env["GITHUB_OUTPUT"], summary: env["GITHUB_STEP_SUMMARY"], temp: env["RUNNER_TEMP"] ?? tmpdir() };
  let outputs: Outputs = { status: "error", "exit-code": "4", drift: "0", pending: "0", incomplete: "0", clean: "0", archived: "0", report: "" };
  let summary = "";
  let code = 1;
  let render: Renderers | null = null;
  try {
    const lockfile = env["WASMLOCK_ACTION_LOCKFILE"] ?? "wasmlock.json";
    const rules = env["WASMLOCK_ACTION_RULES"] ?? "";
    const rpc = env["WASMLOCK_ACTION_RPC"] ?? "";
    const workingDirectory = env["WASMLOCK_ACTION_WORKING_DIRECTORY"] ?? ".";
    const mode = env["WASMLOCK_ACTION_MODE"] ?? "check";
    if (mode !== "check" && mode !== "propose") throw new ActionError("the mode input must be check or propose");
    if (mode === "propose") outputs = { ...outputs, "pull-requests": "[]", issues: "[]" };
    const packageDir = env["WASMLOCK_ACTION_PACKAGE_DIR"] ?? "";
    for (const [name, value] of [["lockfile", lockfile], ["rules", rules], ["rpc", rpc], ["working-directory", workingDirectory]] as const) checkPlainInput(name, value);
    const failOn = parseFailOn(env["WASMLOCK_ACTION_FAIL_ON"] ?? "drift");
    const setup = mode === "propose" ? proposeSetup(env) : null;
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
        archived: String(countArchived(report)),
        report: reportPath,
      };
      out(stopBlock(textReport(report, render)));
      for (const line of buildAnnotations(report, failOn, render)) out(`${line}\n`);
      summary = buildSummary({ report, counts, status, exitCode: run.code, failOn, failing, problem: null }, render);
      code = failing.length > 0 ? 1 : 0;
      out(code === 1 ? `wasmlock check: status ${status}, failing on ${failing.join(", ")}\n` : `wasmlock check: status ${status}, the job passes\n`);

      if (setup !== null) {
        const proposed = await proposeStep(setup, report, render, { rules, rpc, lockfile, workingDirectory, packageDir, temp: files.temp, childEnv });
        summary += proposed.summary;
        if (proposed.failed) code = 1;
        outputs = { ...outputs, "pull-requests": JSON.stringify(proposed.pullRequests), issues: JSON.stringify(proposed.issues) };
      }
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

interface ProposeStepInputs {
  readonly rules: string;
  readonly rpc: string;
  readonly lockfile: string;
  readonly workingDirectory: string;
  readonly packageDir: string;
  readonly temp: string;
  /** The environment of the CLI: the action's own variables, the token among them, are not in it. */
  readonly childEnv: NodeJS.ProcessEnv;
}

/** Runs the propose mode after the check. A contract that fails does not stop the others; a failure of the whole step fails the job. */
async function proposeStep(
  setup: ProposeSetup,
  report: CheckReport,
  render: Renderers,
  inputs: ProposeStepInputs,
): Promise<{ summary: string; failed: boolean; pullRequests: string[]; issues: string[] }> {
  out("wasmlock propose: proposing re-pins and early warnings through the GitHub API\n");
  const cli = join(inputs.packageDir, "dist", "cli.js");
  try {
    const result = await runPropose({
      repo: setup.repo,
      inputs: setup.inputs,
      render,
      report,
      sha: setup.sha,
      workspace: setup.workspace,
      workingDirectory: inputs.workingDirectory,
      lockfile: inputs.lockfile,
      rules: inputs.rules,
      rpc: inputs.rpc,
      temp: inputs.temp,
      run: (args, cwd) => runCommand(process.execPath, [cli, ...args], { env: inputs.childEnv, cwd, timeoutMs: CLI_TIMEOUT_MS }),
      out,
    });
    logEntries(result, render, out);
    out(result.failed > 0 ? `wasmlock propose: ${String(result.failed)} proposal(s) failed\n` : "wasmlock propose: done\n");
    return { summary: buildProposeSummary(result, null, render), failed: result.failed > 0, pullRequests: result.pullRequests, issues: result.issues };
  } catch (error) {
    if (error instanceof ActionError) {
      out(`::error title=wasmlock propose::${error.message}\n`);
      return { summary: buildProposeSummary(null, error.message, render), failed: true, pullRequests: [], issues: [] };
    }
    const detail = error instanceof GitHubError ? error.message : "an unexpected error";
    out("::error title=wasmlock propose::a call to the GitHub API failed before any proposal was made, see the log\n");
    out(stopBlock(scrub(render.forTerminal(detail, 400))));
    return { summary: buildProposeSummary(null, "a call to the GitHub API failed before any proposal was made", render), failed: true, pullRequests: [], issues: [] };
  }
}
