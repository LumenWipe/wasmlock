import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { CheckReport, ContractResult } from "../src/check.ts";
import { MAX_PAGES, PER_PAGE, validateBranchName, validatePrefix, type Issue, type Pull, type Repository } from "./github.ts";
import { ActionError, checkPlainInput, scrub, stopBlock, type CliRun, type Renderers } from "./glue.ts";

/**
 * The `propose` mode of the action: after the check, one pull request per drifted contract and one
 * issue per contract with a pending upgrade. Stateless, as Renovate is: the state is the branch (one
 * per contract and code hash), a pull request closed without a merge means "ignore this version",
 * and a run that finds nothing new makes no write at all. It never runs git, only the REST API, and
 * it never computes a hash: the CLI's `update` reads the ledger and rewrites the entry.
 */

/** Drifted contracts proposed, and pending contracts reported, per run. The rest wait for the next run. */
export const MAX_CONTRACTS = 50;
/** GitHub refuses a body over 65,536 characters. */
export const MAX_BODY = 60_000;
/** The first words of every commit of this tool, and the only commits it will build on. */
export const COMMIT_PREFIX = "chore(wasmlock): re-pin";
export const ISSUE_LABEL = "wasmlock";
/** The most superseded pull requests closed for one contract in one run. */
const MAX_SUPERSEDED = 10;
/** The most a run of the CLI may take. */
export const CLI_TIMEOUT_MS = 300_000;
const MAX_FILE_BYTES = 4 * 1024 * 1024;
/** The rules file the CLI looks for next to the lockfile. */
export const RULES_FILE_NAME = "wasmlock.rules.json";

const HASH = /^[0-9a-f]{64}$/;
const TOOL_MESSAGE = /^chore\(wasmlock\): re-pin [A-Z2-7]{8} to [0-9a-f]{8}$/;

export const PROPOSED_LINE = "This pull request was proposed by wasmlock. A person decides whether to merge it: wasmlock never merges, approves or force-pushes.";
const ISSUE_LINE =
  "wasmlock found an upgrade of this contract that is announced and not applied yet. This issue is the early warning. It updates while the upgrade is pending and closes when the upgrade is applied (a pull request that re-pins the contract follows) or reverted. It does not say the new code is safe.";
const TRUNCATION_NOTICE = "> The report was cut here because it is too long for a description. Run `wasmlock update` and `wasmlock diff` on the contract for the whole of it.";
const SUPERSEDED_WORDS = "This pull request is superseded by";
const CLOSED_WORDS = "The upgrade is no longer pending: it was applied (a pull request that re-pins the contract follows) or reverted. wasmlock closes this issue.";

// ---------------------------------------------------------------------------------------------
// Inputs

export interface ProposeInputs {
  readonly prefix: string;
  readonly baseBranch: string;
  readonly labels: readonly string[];
  readonly prLimit: number;
  readonly pendingIssues: boolean;
}

/** The propose inputs. Every refusal is an ActionError of fixed words, so the step fails before anything is written. */
export function parseProposeInputs(env: Readonly<Record<string, string | undefined>>): ProposeInputs {
  const prefix = validatePrefix(env["WASMLOCK_ACTION_BRANCH_PREFIX"] ?? "wasmlock/");
  const baseBranch = env["WASMLOCK_ACTION_BASE_BRANCH"] ?? "";
  if (baseBranch !== "") validateBranchName(baseBranch, "the base-branch input");
  const limitText = (env["WASMLOCK_ACTION_PR_LIMIT"] ?? "5").trim();
  if (!/^\d{1,3}$/.test(limitText) || Number(limitText) > 100) throw new ActionError("the pr-limit input must be a whole number from 0 to 100");
  const pendingText = (env["WASMLOCK_ACTION_PENDING_ISSUES"] ?? "true").trim();
  if (pendingText !== "true" && pendingText !== "false") throw new ActionError("the pending-issues input must be true or false");
  const labels: string[] = [];
  for (const raw of (env["WASMLOCK_ACTION_LABELS"] ?? "").split(",")) {
    const label = raw.trim();
    if (label === "") continue;
    checkPlainInput("labels", label);
    if (label.length > 50) throw new ActionError("a label of the labels input is longer than 50 characters");
    labels.push(label);
  }
  if (labels.length > 10) throw new ActionError("the labels input names more than 10 labels");
  return { prefix, baseBranch, labels, prLimit: Number(limitText), pendingIssues: pendingText === "true" };
}

/**
 * The lockfile of the repository: where the input says, inside the workspace, not a symlink and
 * not behind one. Returns the absolute path and the path the API gets, relative to the workspace
 * with forward slashes.
 */
export function resolveLockfile(workspace: string, workingDirectory: string, lockfile: string): { readonly absolute: string; readonly repoPath: string } {
  if (workspace === "") throw new ActionError("GITHUB_WORKSPACE is not set");
  const absolute = resolve(workspace, workingDirectory === "" ? "." : workingDirectory, lockfile === "" ? "wasmlock.json" : lockfile);
  const lexical = relative(resolve(workspace), absolute);
  if (lexical === "" || lexical === ".." || lexical.startsWith(`..${sep}`) || resolve(lexical) === lexical) throw new ActionError("the lockfile is outside the workspace");
  let real: string;
  let realRoot: string;
  try {
    realRoot = realpathSync(workspace);
    if (lstatSync(absolute).isSymbolicLink()) throw new ActionError("the lockfile is a symbolic link");
    real = realpathSync(absolute);
  } catch (error) {
    if (error instanceof ActionError) throw error;
    throw new ActionError("the lockfile cannot be read");
  }
  if (real !== join(realRoot, lexical)) throw new ActionError("the lockfile is outside the workspace or behind a symbolic link");
  const repoPath = lexical.split(sep).join("/");
  if (!/^[A-Za-z0-9._@+/-]{1,512}$/.test(repoPath) || repoPath.split("/").some((part) => part === "" || part === "." || part === ".." || part.toLowerCase() === ".git")) {
    throw new ActionError("the path of the lockfile in the repository holds a character or a part that is not accepted");
  }
  return { absolute, repoPath };
}

// ---------------------------------------------------------------------------------------------
// Text

/** A label reduced to letters, digits, spaces, dots, underscores and hyphens, at most 40 characters. Empty when nothing is left. */
export function reduceLabel(label: string | null): string {
  if (label === null) return "";
  const kept: string[] = [];
  let from = 0;
  const source = label.slice(0, 400);
  for (let i = 0; i < source.length; i++) {
    if (/[A-Za-z0-9 ._-]/.test(source.charAt(i))) continue;
    kept.push(source.slice(from, i));
    from = i + 1;
  }
  kept.push(source.slice(from));
  return kept.join("").replace(/ {2,}/g, " ").trim().slice(0, 40).trim();
}

/** What a contract is called in a title: its reduced label when that is not empty and not shared with another contract, else its short id. */
export function displayNames(report: CheckReport): Map<string, string> {
  const uses = new Map<string, number>();
  for (const contract of report.contracts) {
    const reduced = reduceLabel(contract.label);
    uses.set(reduced, (uses.get(reduced) ?? 0) + 1);
  }
  const names = new Map<string, string>();
  for (const contract of report.contracts) {
    const reduced = reduceLabel(contract.label);
    names.set(contract.id, reduced !== "" && uses.get(reduced) === 1 ? reduced : contract.id.slice(0, 8));
  }
  return names;
}

/** A body under {@link MAX_BODY} characters: the text, cut on a line boundary when it is too long, then the tail. */
export function fitBody(main: string, tail = ""): string {
  if (main.length + tail.length <= MAX_BODY) return `${main}${tail}`;
  const room = MAX_BODY - tail.length - TRUNCATION_NOTICE.length - 2;
  const cut = room > 0 ? main.lastIndexOf("\n", room) : -1;
  return `${cut > 0 ? main.slice(0, cut) : ""}\n\n${TRUNCATION_NOTICE}\n${tail}`;
}

/** A body as it is compared with the one on GitHub: line endings normalized, and the ledger number of the line that names the network ignored, since it moves with every run. */
export function comparable(body: string): string {
  return body.replaceAll("\r\n", "\n").replace(/^((?:- )?Network: (?:mainnet|testnet)), (?:read at )?ledger \d+/gm, "$1, ledger N");
}

const commitMessage = (id: string, hash: string): string => `${COMMIT_PREFIX} ${id.slice(0, 8)} to ${hash.slice(0, 8)}`;
const pullTitle = (name: string, hash: string): string => `chore(wasmlock): re-pin ${name} to ${hash.slice(0, 8)}`;
/** The title of an early warning: the contract and the candidate code hash, so a newer candidate is a new issue and a closed one is not reopened. */
const issueTitle = (name: string, candidate: string): string => `wasmlock: upgrade pending for ${name} (${candidate})`;
const ISSUE_TITLE = /^(wasmlock: upgrade pending for .+) \((?:[0-9a-f]{8}|unknown)\)$/;

/** The first 8 characters of the candidate code hash the check read, or `unknown` when it named none or not exactly one. */
function candidateOf(contract: ContractResult): string {
  const found = new Set<string>();
  for (const rule of contract.pending?.rules ?? []) {
    if (rule.state === "pending" && typeof rule.candidateHash === "string" && HASH.test(rule.candidateHash)) found.add(rule.candidateHash.slice(0, 8));
  }
  const [only] = found;
  return found.size === 1 && only !== undefined ? only : "unknown";
}

// ---------------------------------------------------------------------------------------------
// What a run did

export type Outcome = "created" | "updated" | "unchanged" | "ignored" | "left-alone" | "skipped" | "superseded" | "closed" | "failed" | "not-updated";

export interface Entry {
  readonly kind: "pull request" | "issue" | "run";
  readonly outcome: Outcome;
  readonly id: string | null;
  readonly label: string | null;
  readonly url: string | null;
  readonly number: number | null;
  /** Fixed words. */
  readonly detail: string;
  /** Text that a contract, the CLI or the API wrote: only ever shown through the renderers. */
  readonly reason?: string;
}

export interface ProposeResult {
  readonly entries: Entry[];
  readonly pullRequests: string[];
  readonly issues: string[];
  failed: number;
  /** Lines for the summary: fixed words and numbers. */
  readonly notes: string[];
}

export interface ProposeContext {
  readonly repo: Repository;
  readonly inputs: ProposeInputs;
  readonly render: Renderers;
  readonly report: CheckReport;
  readonly sha: string;
  readonly workspace: string;
  readonly workingDirectory: string;
  readonly lockfile: string;
  readonly rules: string;
  readonly rpc: string;
  readonly temp: string;
  readonly run: (args: readonly string[], cwd: string) => Promise<CliRun>;
  readonly out: (text: string) => void;
}

interface Proposal {
  readonly kind: "ok";
  readonly lock: string;
  readonly report: string;
}
interface NoProposal {
  readonly kind: "not-updated" | "failed";
  readonly reason: string;
  readonly detail: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** What went wrong, as text to print: the fixed words of an ActionError, or the neutralized message of an API error. */
function describeError(repo: Repository, error: unknown): string {
  return error instanceof ActionError ? error.message : repo.describe(error);
}

const readBounded = (path: string): string => {
  if (statSync(path).size > MAX_FILE_BYTES) throw new ActionError("a file the CLI wrote is larger than 4 MiB");
  return readFileSync(path, "utf8");
};

/** The branch of a proposal: the prefix, the network, the first 8 characters of the id and of the new hash. */
export function branchName(prefix: string, network: string, id: string, hash: string): string {
  const rest = `${network}-${id.slice(0, 8).toLowerCase()}-${hash.slice(0, 8)}`;
  if (!/^[a-z0-9-]+$/.test(rest) || rest.length > 40) throw new ActionError("the branch name would hold a character that is not accepted");
  return `${prefix}${rest}`;
}

export async function runPropose(ctx: ProposeContext): Promise<ProposeResult> {
  const { repo, inputs, report } = ctx;
  const entries: Entry[] = [];
  const result: ProposeResult = { entries, pullRequests: [], issues: [], failed: 0, notes: [] };
  const fail = (entry: Entry): void => {
    entries.push(entry);
    result.failed++;
  };
  const note = (text: string): void => {
    result.notes.push(text);
  };

  // Where we stand: the base branch, its head, and the lockfile on it.
  const base = inputs.baseBranch === "" ? validateBranchName(await repo.defaultBranch(), "the default branch") : inputs.baseBranch;
  const head = await repo.branchSha(base);
  if (head === null) throw new ActionError("the base branch does not exist");
  if (head !== ctx.sha) {
    throw new ActionError("the checkout is not at the head of the base branch: run this mode on the base branch, from a schedule or a manual run, after a checkout of it");
  }
  const { absolute, repoPath } = resolveLockfile(ctx.workspace, ctx.workingDirectory, ctx.lockfile);
  const local = readBounded(absolute);
  const remote = await repo.file(repoPath, head);
  if (remote === null || remote.text !== local) {
    throw new ActionError("the lockfile of the working tree is not the lockfile at the head of the base branch: nothing is proposed from a modified checkout");
  }
  const rulesArgs = ((): string[] => {
    if (ctx.rules !== "") return [`--rules=${ctx.rules}`];
    const next = join(dirname(absolute), RULES_FILE_NAME);
    return existsSync(next) ? [`--rules=${next}`] : [];
  })();
  const rpcArgs = ctx.rpc === "" ? [] : [`--rpc=${ctx.rpc}`];
  const names = displayNames(report);
  const nameOf = (contract: ContractResult): string => names.get(contract.id) ?? contract.id.slice(0, 8);

  const workDir = mkdtempSync(join(ctx.temp, "wasmlock-propose-"));
  chmodSync(workDir, 0o700);
  let sequence = 0;

  /** The CLI's `update` on a fresh private copy of the base lockfile: each contract is computed from the same base and touches only its own entry. */
  const compute = async (contract: ContractResult, newHash: string): Promise<Proposal | NoProposal> => {
    const dir = join(workDir, `contract-${String(sequence++)}`);
    mkdirSync(dir, { mode: 0o700 });
    const lockPath = join(dir, "lockfile.json");
    writeFileSync(lockPath, local, { mode: 0o600 });
    const reportDir = join(dir, "report");
    let run: CliRun;
    try {
      run = await ctx.run(["update", contract.id, `--lockfile=${lockPath}`, `--report-dir=${reportDir}`, "--format=json", ...rpcArgs, ...rulesArgs], ctx.workingDirectory);
    } catch {
      return { kind: "failed", detail: "the CLI could not be started", reason: "" };
    }
    if (run.stderr !== "") ctx.out(`wasmlock propose: the CLI wrote to its error output:\n${stopBlock(scrub(run.stderr))}`);
    if (run.timedOut === true) return { kind: "failed", detail: "the CLI ran past its time limit and was stopped", reason: "" };
    if (run.truncated) return { kind: "failed", detail: "the CLI output is larger than the bound", reason: "" };
    if (run.code !== 0 && run.code !== 3) return { kind: "failed", detail: `the CLI ended with exit code ${String(run.code ?? "none")}`, reason: "" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(run.stdout);
    } catch {
      return { kind: "failed", detail: "the CLI output is not JSON", reason: "" };
    }
    const items = isRecord(parsed) && Array.isArray(parsed["contracts"]) ? (parsed["contracts"] as unknown[]) : null;
    const item = items?.find((candidate) => isRecord(candidate) && candidate["id"] === contract.id);
    if (!isRecord(item) || (item["outcome"] !== "updated" && item["outcome"] !== "unchanged" && item["outcome"] !== "not-updated")) {
      return { kind: "failed", detail: "the CLI output is not an update report", reason: "" };
    }
    if (item["outcome"] !== "updated") {
      const reasons = Array.isArray(item["reasons"]) ? (item["reasons"] as unknown[]).filter((reason): reason is string => typeof reason === "string") : [];
      return { kind: "not-updated", detail: item["outcome"] === "unchanged" ? "the CLI found nothing to re-pin" : "the CLI could not update the pin", reason: reasons.join("; ") };
    }
    const after = isRecord(item["after"]) ? item["after"]["wasmHash"] : null;
    if (after !== newHash) {
      return { kind: "not-updated", detail: "the code hash on the ledger changed between the check and the update, so nothing is proposed now: the next run proposes the newer version", reason: "" };
    }
    const lock = readBounded(lockPath);
    if (!lock.includes(newHash)) return { kind: "failed", detail: "the rewritten lockfile does not name the new code hash", reason: "" };
    return { kind: "ok", lock, report: readBounded(join(reportDir, "report.md")) };
  };

  // Open pull requests of this tool, read once: the limit counts them, and superseding finds the older ones among them.
  let owned: Pull[] | null = null;
  const openOwned = async (): Promise<Pull[]> => {
    if (owned !== null) return owned;
    const open = await repo.listPulls({ state: "open" });
    if (open.capped) note(`The list of open pull requests was cut at ${String(MAX_PAGES * PER_PAGE)}: the limit may count fewer than there are.`);
    owned = open.items.filter((pull) => pull.headRef.startsWith(inputs.prefix) && pull.headRepo === repo.fullName);
    return owned;
  };

  /** True when every commit of the branch ahead of the base is one this tool wrote. A branch whose commits cannot all be read is not the tool's. */
  const toolOnly = async (branch: string): Promise<boolean> => {
    const ahead = await repo.commitsAhead(base, branch);
    return ahead.complete && ahead.messages.every((message) => TOOL_MESSAGE.test(message));
  };

  const body = (md: string): string => fitBody(`${PROPOSED_LINE}\n\n${md}`, `\n\n---\n\nThis changes only the entry of this contract in \`${repoPath}\` on \`${base}\`.\n`);

  const supersede = async (contract: ContractResult, current: Pull, newHash: string, network: string): Promise<void> => {
    const idPart = contract.id.slice(0, 8).toLowerCase();
    const same = new RegExp(`^${inputs.prefix.replaceAll(".", "\\.")}${network}-${idPart}-([0-9a-f]{8})$`);
    let closed = 0;
    const olderPulls = (await openOwned()).filter((pull) => pull.number !== current.number && same.exec(pull.headRef)?.[1] !== undefined && same.exec(pull.headRef)?.[1] !== newHash.slice(0, 8));
    for (const older of olderPulls) {
      if (closed >= MAX_SUPERSEDED) {
        note("More superseded pull requests were found than one run closes.");
        break;
      }
      try {
        if (!(await toolOnly(older.headRef))) {
          entries.push({ kind: "pull request", outcome: "left-alone", id: contract.id, label: contract.label, url: older.url, number: older.number, detail: "an older proposal for this contract holds a commit of a person, so it was not closed" });
          continue;
        }
        await repo.comment(older.number, `${SUPERSEDED_WORDS} #${String(current.number)}.`);
        await repo.updatePull(older.number, { state: "closed" });
        await repo.deleteBranch(older.headRef);
        closed++;
        const list = await openOwned();
        list.splice(list.findIndex((pull) => pull.number === older.number), 1);
        entries.push({ kind: "pull request", outcome: "superseded", id: contract.id, label: contract.label, url: older.url, number: older.number, detail: `closed, and its branch deleted, in favor of #${String(current.number)}` });
      } catch (error) {
        fail({ kind: "pull request", outcome: "failed", id: contract.id, label: contract.label, url: older.url, number: older.number, detail: "an older proposal could not be closed", reason: describeError(repo, error) });
      }
    }
  };

  const propose = async (contract: ContractResult): Promise<void> => {
    const hashChange = contract.changes.find((change) => change.field === "wasmHash");
    const newHash = hashChange?.new ?? "";
    const label = contract.label;
    const who = { id: contract.id, label };
    if (!HASH.test(newHash)) {
      entries.push({ kind: "pull request", outcome: "not-updated", ...who, url: null, number: null, detail: "the drift is not a change of the code hash, so there is no version to propose" });
      return;
    }
    const branch = branchName(inputs.prefix, report.network, contract.id, newHash);
    const existing = (await repo.listPulls({ state: "all", head: `${repo.owner}:${branch}` })).items.filter((pull) => pull.headRef === branch && pull.headRepo === repo.fullName);
    const open = existing.find((pull) => pull.state === "open");
    const title = pullTitle(nameOf(contract), newHash);
    const message = commitMessage(contract.id, newHash);

    if (open === undefined) {
      const closedPull = existing.find((pull) => pull.state === "closed" && !pull.merged);
      if (closedPull !== undefined) {
        entries.push({ kind: "pull request", outcome: "ignored", ...who, url: closedPull.url, number: closedPull.number, detail: "a person closed the pull request for this version without a merge, so it is ignored" });
        return;
      }
      const mergedPull = existing.find((pull) => pull.merged);
      if (mergedPull !== undefined) {
        entries.push({ kind: "pull request", outcome: "ignored", ...who, url: mergedPull.url, number: mergedPull.number, detail: "the pull request for this version was merged earlier, so it is not proposed again" });
        return;
      }
      const count = (await openOwned()).length;
      if (count >= inputs.prLimit) {
        entries.push({ kind: "pull request", outcome: "skipped", ...who, url: null, number: null, detail: `the limit of ${String(inputs.prLimit)} open pull requests is reached, so no new one is opened` });
        return;
      }
    } else if (!(await toolOnly(branch))) {
      entries.push({ kind: "pull request", outcome: "left-alone", ...who, url: open.url, number: open.number, detail: "a person pushed to this branch, so the branch and the pull request are left alone" });
      return;
    }

    const proposal = await compute(contract, newHash);
    if (proposal.kind !== "ok") {
      const entry: Entry = { kind: "pull request", outcome: proposal.kind, ...who, url: open?.url ?? null, number: open?.number ?? null, detail: proposal.detail, ...(proposal.reason === "" ? {} : { reason: proposal.reason }) };
      if (proposal.kind === "failed") fail(entry);
      else entries.push(entry);
      return;
    }
    const desired = body(proposal.report);

    if (open !== undefined) {
      const onBranch = await repo.file(repoPath, branch);
      let wrote = false;
      if (onBranch?.text !== proposal.lock) {
        await repo.putFile(repoPath, branch, message, proposal.lock, onBranch?.sha ?? null);
        wrote = true;
      }
      const titleDiffers = open.title !== title;
      // A commit was just written: the body follows it exactly. Otherwise only a real difference counts, not the ledger number of the run.
      const bodyDiffers = wrote ? open.body !== desired : comparable(open.body) !== comparable(desired);
      if (titleDiffers || bodyDiffers) {
        await repo.updatePull(open.number, { ...(titleDiffers ? { title } : {}), ...(bodyDiffers ? { body: desired } : {}) });
        wrote = true;
      }
      entries.push({ kind: "pull request", outcome: wrote ? "updated" : "unchanged", ...who, url: open.url, number: open.number, detail: wrote ? "the pull request was brought up to date" : "the pull request is up to date" });
      if (wrote && open.url !== null) result.pullRequests.push(open.url);
      await supersede(contract, open, newHash, report.network);
      return;
    }

    // No pull request yet: the branch at the head of the base, one commit, the pull request.
    let file: { readonly sha: string; readonly text: string } | null = remote;
    if ((await repo.createBranch(branch, head)) === "exists") {
      // A branch with no pull request: the end of a run that stopped half way, or something else. Build on it only when every commit is ours.
      if (!(await toolOnly(branch))) {
        entries.push({ kind: "pull request", outcome: "left-alone", ...who, url: null, number: null, detail: "a branch of this name exists with a commit of a person and no pull request, so it is left alone" });
        return;
      }
      file = await repo.file(repoPath, branch);
    }
    if (file?.text !== proposal.lock) await repo.putFile(repoPath, branch, message, proposal.lock, file?.sha ?? null);
    const pull = await repo.createPull(title, branch, base, desired);
    (await openOwned()).push(pull);
    let detail = "the pull request was opened";
    if (inputs.labels.length > 0) {
      try {
        await repo.addLabels(pull.number, inputs.labels);
      } catch (error) {
        detail = "the pull request was opened, and the labels could not be added";
        ctx.out(`::warning title=wasmlock propose::${contract.id} the labels could not be added to the pull request\n${stopBlock(scrub(describeError(repo, error)))}`);
      }
    }
    entries.push({ kind: "pull request", outcome: "created", ...who, url: pull.url, number: pull.number, detail });
    if (pull.url !== null) result.pullRequests.push(pull.url);
    await supersede(contract, pull, newHash, report.network);
  };

  try {
    const drifted = report.contracts.filter((contract) => contract.status === "drift");
    if (drifted.length > MAX_CONTRACTS) note(`${String(drifted.length)} contracts drifted: the first ${String(MAX_CONTRACTS)} were processed and ${String(drifted.length - MAX_CONTRACTS)} are left for the next run.`);
    for (let i = 0; i < Math.min(drifted.length, MAX_CONTRACTS); i++) {
      const contract = drifted[i];
      if (contract === undefined) continue;
      try {
        await propose(contract);
      } catch (error) {
        fail({ kind: "pull request", outcome: "failed", id: contract.id, label: contract.label, url: null, number: null, detail: "the proposal failed", reason: describeError(repo, error) });
      }
    }
    if (inputs.pendingIssues) await proposeIssues(ctx, result, fail, note, names, [`--lockfile=${absolute}`, ...rpcArgs, ...rulesArgs]);
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Issues

async function proposeIssues(
  ctx: ProposeContext,
  result: ProposeResult,
  fail: (entry: Entry) => void,
  note: (text: string) => void,
  names: ReadonlyMap<string, string>,
  cliArgs: readonly string[],
): Promise<void> {
  const { repo, report } = ctx;
  const pending = report.contracts.filter((contract) => contract.status === "pending");
  const settled = report.contracts.filter((contract) => contract.status === "drift" || contract.status === "clean");
  if (pending.length === 0 && settled.length === 0) return;

  // The label is created only when there is an issue to open. Without it, or when it cannot be created, the issues are searched by title.
  let labelled = false;
  try {
    labelled = await repo.labelExists(ISSUE_LABEL);
    if (!labelled && pending.length > 0) {
      await repo.createLabel(ISSUE_LABEL, "ededed", "Early warning of an upgrade of a pinned contract");
      labelled = true;
    }
  } catch (error) {
    ctx.out(`::warning title=wasmlock propose::the ${ISSUE_LABEL} label could not be created, so open issues are searched by title\n${stopBlock(scrub(describeError(repo, error)))}`);
  }
  let found: Issue[];
  try {
    const listed = await repo.listIssues(labelled ? ISSUE_LABEL : null, "all");
    if (listed.capped) note(`The list of issues was cut at ${String(MAX_PAGES * PER_PAGE)}: an issue beyond it is not found.`);
    found = listed.items;
  } catch (error) {
    fail({ kind: "issue", outcome: "failed", id: null, label: null, url: null, number: null, detail: "the issues could not be listed", reason: describeError(repo, error) });
    return;
  }
  // An open issue wins over a closed one of the same title. Open issues are also grouped by contract, for closing.
  const byTitle = new Map<string, Issue>();
  const openByContract = new Map<string, Issue[]>();
  for (const issue of found) {
    const known = byTitle.get(issue.title);
    if (known === undefined || (!known.open && issue.open)) byTitle.set(issue.title, issue);
    const base = issue.open ? ISSUE_TITLE.exec(issue.title)?.[1] : undefined;
    if (base !== undefined) {
      const list = openByContract.get(base);
      if (list === undefined) openByContract.set(base, [issue]);
      else list.push(issue);
    }
  }

  if (pending.length > MAX_CONTRACTS) note(`${String(pending.length)} contracts are pending: the first ${String(MAX_CONTRACTS)} were processed and ${String(pending.length - MAX_CONTRACTS)} are left for the next run.`);
  for (let i = 0; i < Math.min(pending.length, MAX_CONTRACTS); i++) {
    const contract = pending[i];
    if (contract === undefined) continue;
    const who = { id: contract.id, label: contract.label };
    try {
      const title = issueTitle(names.get(contract.id) ?? contract.id.slice(0, 8), candidateOf(contract));
      const known = byTitle.get(title);
      if (known !== undefined && !known.open) {
        result.entries.push({ kind: "issue", outcome: "ignored", ...who, url: known.url, number: known.number, detail: "a person closed the early warning for this candidate, so it is ignored" });
        continue;
      }
      const run = await ctx.run(["diff", "--pending", contract.id, "--format=md", ...cliArgs], ctx.workingDirectory);
      if (run.stderr !== "") ctx.out(`wasmlock propose: the CLI wrote to its error output:\n${stopBlock(scrub(run.stderr))}`);
      if (run.timedOut === true || run.truncated || (run.code !== 0 && run.code !== 1 && run.code !== 3) || run.stdout === "") {
        fail({ kind: "issue", outcome: "failed", ...who, url: null, number: null, detail: `the CLI could not write the diff of the pending upgrade (exit code ${String(run.code ?? "none")})` });
        continue;
      }
      const desired = fitBody(`${ISSUE_LINE}\n\n${run.stdout}`);
      const existing = known;
      if (existing === undefined) {
        const created = await repo.createIssue(title, desired, labelled ? [ISSUE_LABEL] : []);
        byTitle.set(title, created);
        result.entries.push({ kind: "issue", outcome: "created", ...who, url: created.url, number: created.number, detail: "the early warning was opened" });
        if (created.url !== null) result.issues.push(created.url);
      } else if (comparable(existing.body) !== comparable(desired)) {
        await repo.updateIssue(existing.number, { body: desired });
        result.entries.push({ kind: "issue", outcome: "updated", ...who, url: existing.url, number: existing.number, detail: "the early warning was updated" });
        if (existing.url !== null) result.issues.push(existing.url);
      } else {
        result.entries.push({ kind: "issue", outcome: "unchanged", ...who, url: existing.url, number: existing.number, detail: "the early warning is up to date" });
      }
    } catch (error) {
      fail({ kind: "issue", outcome: "failed", ...who, url: null, number: null, detail: "the early warning failed", reason: describeError(repo, error) });
    }
  }

  // Issues whose contract is no longer pending: the upgrade was applied or reverted.
  let closes = 0;
  for (const contract of settled) {
    const base = issueTitle(names.get(contract.id) ?? contract.id.slice(0, 8), "x").replace(/ \(x\)$/, "");
    for (const issue of openByContract.get(base) ?? []) {
      if (closes++ >= MAX_CONTRACTS) {
        note("More issues than one run closes are waiting to be closed.");
        return;
      }
      try {
        await repo.comment(issue.number, CLOSED_WORDS);
        await repo.updateIssue(issue.number, { closed: true });
        result.entries.push({ kind: "issue", outcome: "closed", id: contract.id, label: contract.label, url: issue.url, number: issue.number, detail: "the upgrade is no longer pending, so the issue was closed" });
        if (issue.url !== null) result.issues.push(issue.url);
      } catch (error) {
        fail({ kind: "issue", outcome: "failed", id: contract.id, label: contract.label, url: issue.url, number: issue.number, detail: "the issue could not be closed", reason: describeError(repo, error) });
      }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Summary

/** The summary section of a propose run. Every free string goes through `forMarkdown`; links come from validated URLs only. */
export function buildProposeSummary(result: ProposeResult | null, problem: string | null, render: Renderers): string {
  const lines = ["", "## wasmlock propose", ""];
  if (problem !== null) {
    lines.push(`**Nothing was proposed:** ${problem}.`, "");
    return `${lines.join("\n")}\n`;
  }
  if (result === null) return "";
  if (result.entries.length === 0) lines.push("Nothing to propose: no contract drifted and none has a pending upgrade to report.", "");
  else {
    lines.push("| Kind | Contract | Result | Detail |", "| --- | --- | --- | --- |");
    for (const entry of result.entries) {
      const contract = entry.id === null ? "" : render.isContractAddress(entry.id) ? `\`${entry.id}\`` : "(id not shown)";
      const link = entry.url === null ? "" : entry.number === null ? ` ${entry.url}` : ` [#${String(entry.number)}](${entry.url})`;
      const reason = entry.reason === undefined || entry.reason === "" ? "" : `: ${render.forMarkdown(entry.reason, 160)}`;
      lines.push(`| ${entry.kind} | ${contract} | ${entry.outcome}${link} | ${entry.detail}${reason} |`);
    }
    lines.push("");
  }
  for (const note of result.notes) lines.push(note, "");
  return `${lines.join("\n")}\n`;
}

/** The lines for the log and the annotations of a run: fixed words and validated ids; whatever else is inside a stop block. */
export function logEntries(result: ProposeResult, render: Renderers, out: (text: string) => void): void {
  const shown = { error: 0, warning: 0 };
  for (const entry of result.entries) {
    const id = entry.id !== null && render.isContractAddress(entry.id) ? entry.id : "a contract";
    out(`wasmlock propose: ${entry.kind} ${id} ${entry.outcome}${entry.number === null ? "" : ` #${String(entry.number)}`}: ${entry.detail}\n`);
    if (entry.reason !== undefined && entry.reason !== "") out(stopBlock(scrub(render.forTerminal(entry.reason, 400))));
    const level = entry.outcome === "failed" ? "error" : entry.outcome === "not-updated" ? "warning" : null;
    if (level !== null && shown[level] < 10) {
      shown[level]++;
      out(`::${level} title=wasmlock propose::${id} ${entry.kind} ${entry.outcome}\n`);
    }
  }
}
