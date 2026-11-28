import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import type { CheckReport, ContractResult } from "../src/check.ts";
import type { Status } from "../src/exit.ts";

/**
 * The glue of the `wasmlock` GitHub Action, `check` mode. It runs on Node (which strips the types),
 * uses Node built-ins only and imports the renderers of the installed package at run time, so the
 * text it writes is neutralized by the same code as the CLI that produced it.
 *
 * Everything the CLI prints can hold text a contract or an RPC provider chose. The Actions runner
 * reads lines that start with `::` in a step's output as workflow commands, and the job summary is
 * markdown, so: CLI text is printed only inside a `::stop-commands::` block, annotations are built
 * from words of this tool, validated ids, statuses, hashes and counts, and the summary writes every
 * other string through `forMarkdown`.
 */

export const STATUSES = ["drift", "pending", "incomplete", "clean"] as const;
export const FAIL_ON_STATUSES = ["drift", "pending", "incomplete"] as const;
type FailOnStatus = (typeof FAIL_ON_STATUSES)[number];

/** The most bytes read from the CLI's standard output. A larger answer is cut and the check fails. */
export const MAX_CLI_BYTES = 8 * 1024 * 1024;
/** The most bytes kept of the CLI's standard error. */
export const MAX_STDERR_BYTES = 64 * 1024;
/** The contracts listed in the job summary. */
export const MAX_LISTED = 200;
/** The summary stays under this size (GitHub refuses 1 MiB). */
export const MAX_SUMMARY_BYTES = 512 * 1024;
/** The longest line of the summary. A detail that would not fit is dropped, never cut. */
export const MAX_LINE_BYTES = 2048;
/** GitHub shows 10 annotations of each level per step. The last of them says how many more there are. */
export const MAX_ANNOTATIONS_PER_LEVEL = 10;

/** The renderers and helpers of the installed package. */
export interface Renderers {
  readonly forMarkdown: (text: string, max?: number) => string;
  readonly forTerminal: (text: string, max?: number) => string;
  readonly formatReport: (report: CheckReport) => string;
  readonly isContractAddress: (text: string) => boolean;
}

/** Loads the renderers from the installed package, not from this repository: that is what the CLI runs. */
export async function loadRenderers(packageDir: string): Promise<Renderers> {
  const loaded = (await import(pathToFileURL(join(packageDir, "dist", "index.js")).href)) as Record<string, unknown>;
  const pick = (name: string): ((...args: never[]) => unknown) => {
    const value = loaded[name];
    if (typeof value !== "function") throw new Error(`the installed package does not export ${name}`);
    return value as (...args: never[]) => unknown;
  };
  return {
    forMarkdown: pick("forMarkdown") as Renderers["forMarkdown"],
    forTerminal: pick("forTerminal") as Renderers["forTerminal"],
    formatReport: pick("formatReport") as Renderers["formatReport"],
    isContractAddress: pick("isContractAddress") as Renderers["isContractAddress"],
  };
}

/** A problem with an input or with what the CLI answered. The message holds fixed words only. */
export class ActionError extends Error {}

// ---------------------------------------------------------------------------------------------
// Workflow commands

/** The runner's data escaping: `%`, CR and LF. */
export const escapeData = (text: string): string => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

/** The runner's property escaping: the data escaping plus `:` and `,`. */
export const escapeProperty = (text: string): string => escapeData(text).replaceAll(":", "%3A").replaceAll(",", "%2C");

/** One annotation as a workflow command line. */
export function annotation(level: "error" | "warning", title: string, message: string): string {
  return `::${level} title=${escapeProperty(title)}::${escapeData(message)}`;
}

/**
 * Text that holds anything a contract or a provider chose is printed between `::stop-commands::` and
 * the token that resumes commands. The token is random, made after the text is final, and never
 * appears in the text.
 */
export function stopBlock(text: string): string {
  let token = randomBytes(16).toString("hex");
  while (text.includes(token)) token = randomBytes(16).toString("hex");
  const body = text.endsWith("\n") || text === "" ? text : `${text}\n`;
  return `::stop-commands::${token}\n${body}::${token}::\n`;
}

/** Code points that must never reach a log: C0 except the line break, DEL, C1, bidi and invisible formatting, separators. */
export function isResidual(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x206f) ||
    code === 0xfeff ||
    (code >= 0xfff9 && code <= 0xfffb)
  );
}

/** A last net under text that is already neutralized: any control or invisible character left becomes a visible escape. One pass. */
export function scrub(text: string): string {
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (!isResidual(code)) continue;
    out.push(text.slice(from, i), `\\u{${code.toString(16)}}`);
    from = i + 1;
  }
  out.push(text.slice(from));
  return out.join("");
}

/**
 * Masks the `rpc-headers` input in the logs before any other step runs. The runner masks a secret it
 * knows as a whole; the values inside a JSON object are what a log would print, so each value, each
 * line and the whole text are masked. Nothing is printed except the mask commands.
 */
export function maskCommands(text: string): string[] {
  const secrets = new Set<string>();
  const add = (value: string): void => {
    if (value.trim() !== "") secrets.add(value);
  };
  add(text);
  for (const line of text.split(/\r?\n/)) {
    add(line);
    add(line.trim());
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      for (const value of Object.values(parsed)) if (typeof value === "string") add(value);
    }
  } catch {
    // Not JSON: the CLI reports that, without the value. The raw text is masked above.
  }
  return [...secrets].map((secret) => `::add-mask::${escapeData(secret)}`);
}

// ---------------------------------------------------------------------------------------------
// Outputs

/** One output as the lines the `GITHUB_OUTPUT` file protocol takes. A value with a line break gets a random delimiter. */
export function outputLines(name: string, value: string): string {
  if (!/[\r\n]/.test(value)) return `${name}=${value}\n`;
  let delimiter = `ghadelimiter_${randomBytes(16).toString("hex")}`;
  while (value.includes(delimiter)) delimiter = `ghadelimiter_${randomBytes(16).toString("hex")}`;
  return `${name}<<${delimiter}\n${value}\n${delimiter}\n`;
}

export interface Outputs {
  readonly status: string;
  readonly "exit-code": string;
  readonly drift: string;
  readonly pending: string;
  readonly incomplete: string;
  readonly clean: string;
  /** The number of contracts read from archived entries. Set by `check` and `propose` runs that read a report. */
  readonly archived?: string;
  readonly report: string;
  /** Set in `propose` mode only: a single-line JSON array of URLs. */
  readonly "pull-requests"?: string;
  readonly issues?: string;
}

export const OUTPUT_NAMES: readonly (keyof Outputs)[] = ["status", "exit-code", "drift", "pending", "incomplete", "clean", "archived", "report", "pull-requests", "issues"];

/** The output lines. An output a mode does not set is not written, so `check` mode writes the seven it always wrote. */
export function outputsText(outputs: Outputs): string {
  const lines: string[] = [];
  for (const name of OUTPUT_NAMES) {
    const value = outputs[name];
    if (value !== undefined) lines.push(outputLines(name, value));
  }
  return lines.join("");
}

// ---------------------------------------------------------------------------------------------
// Inputs and policy

/** `fail-on`: a comma separated subset of drift, pending and incomplete. Empty means never fail on a status. */
export function parseFailOn(text: string): ReadonlySet<FailOnStatus> {
  const set = new Set<FailOnStatus>();
  for (const raw of text.split(",")) {
    const word = raw.trim();
    if (word === "") continue;
    const found = FAIL_ON_STATUSES.find((status) => status === word);
    if (found === undefined) throw new ActionError("fail-on must list only drift, pending and incomplete, separated by commas");
    set.add(found);
  }
  return set;
}

/** An input that becomes a command line value: no control character, so it is one plain argument. */
export function checkPlainInput(name: string, value: string): void {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      throw new ActionError(`the ${name} input holds a control character`);
    }
  }
}

export interface Counts {
  readonly drift: number;
  readonly pending: number;
  readonly incomplete: number;
  readonly clean: number;
}

/** The worst status: drift over pending over incomplete over clean, as the CLI orders them. */
export function worstStatus(counts: Counts): Status {
  if (counts.drift > 0) return "drift";
  if (counts.pending > 0) return "pending";
  if (counts.incomplete > 0) return "incomplete";
  return "clean";
}

/** The statuses that fail the job: those named in `fail-on` that at least one contract has. */
export function failingStatuses(counts: Counts, failOn: ReadonlySet<FailOnStatus>): FailOnStatus[] {
  return FAIL_ON_STATUSES.filter((status) => failOn.has(status) && counts[status] > 0);
}

// ---------------------------------------------------------------------------------------------
// The CLI

export interface CliRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Standard output went over the bound and was cut. */
  readonly truncated: boolean;
  /** The process ran past its time limit and was killed. */
  readonly timedOut?: boolean;
}

/** Runs the CLI without a shell, reading at most `maxBytes` of its output. */
export function runCommand(
  command: string,
  args: readonly string[],
  options: { readonly env: NodeJS.ProcessEnv; readonly cwd: string; readonly maxBytes?: number; readonly timeoutMs?: number },
): Promise<CliRun> {
  const maxBytes = options.maxBytes ?? MAX_CLI_BYTES;
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { env: options.env, cwd: options.cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let truncated = false;
    let timedOut = false;
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            child.kill("SIGKILL");
          }, options.timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      if (outBytes + chunk.length > maxBytes) {
        out.push(chunk.subarray(0, maxBytes - outBytes));
        outBytes = maxBytes;
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      out.push(chunk);
      outBytes += chunk.length;
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (errBytes >= MAX_STDERR_BYTES) return;
      const room = MAX_STDERR_BYTES - errBytes;
      err.push(chunk.length > room ? chunk.subarray(0, room) : chunk);
      errBytes += Math.min(chunk.length, room);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), truncated, timedOut });
    });
  });
}

// ---------------------------------------------------------------------------------------------
// The report

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isStatus = (value: unknown): value is Status => STATUSES.some((status) => status === value);
const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string");

/** Parses the CLI's JSON and checks the parts this glue reads. Throws an ActionError with fixed words. */
export function parseReport(text: string): CheckReport {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ActionError("the CLI output is not JSON");
  }
  const bad = (): never => {
    throw new ActionError("the CLI output is not a wasmlock check report");
  };
  if (!isRecord(parsed) || parsed["version"] !== 1 || (parsed["network"] !== "mainnet" && parsed["network"] !== "testnet") || !Array.isArray(parsed["contracts"])) return bad();
  const ledger = parsed["ledger"];
  if (ledger !== null && typeof ledger !== "number") return bad();
  for (const contract of parsed["contracts"] as unknown[]) {
    if (!isRecord(contract) || typeof contract["id"] !== "string" || !isStatus(contract["status"])) return bad();
    const label = contract["label"];
    if (label !== null && typeof label !== "string") return bad();
    if (!isStringArray(contract["reasons"])) return bad();
    if (contract["archived"] !== undefined && typeof contract["archived"] !== "boolean") return bad();
    const changes = contract["changes"];
    if (!Array.isArray(changes)) return bad();
    for (const change of changes as unknown[]) {
      if (!isRecord(change) || typeof change["field"] !== "string" || typeof change["old"] !== "string" || typeof change["new"] !== "string") return bad();
    }
    const pending = contract["pending"];
    if (pending !== undefined) {
      if (!isRecord(pending) || !Array.isArray(pending["rules"]) || !isStringArray(pending["notes"])) return bad();
      for (const rule of pending["rules"] as unknown[]) if (!isRecord(rule)) return bad();
    }
  }
  return parsed as unknown as CheckReport;
}

/** The counts of statuses, taken from the contracts themselves. */
export function countStatuses(report: CheckReport): Counts {
  let drift = 0;
  let pending = 0;
  let incomplete = 0;
  let clean = 0;
  for (const contract of report.contracts) {
    if (contract.status === "drift") drift++;
    else if (contract.status === "pending") pending++;
    else if (contract.status === "incomplete") incomplete++;
    else clean++;
  }
  return { drift, pending, incomplete, clean };
}

/** The contracts whose entries were archived when read. A report from before the field existed has none. */
export function countArchived(report: CheckReport): number {
  return report.contracts.filter((contract) => contract.archived).length;
}

const HASH = /^[0-9a-f]{64}$/;
const CHANGE_FIELDS: ReadonlySet<string> = new Set(["reach.kind", "reach.owner", "reach.tag", "wasmHash"]);

/**
 * The text report for the log. The CLI's own formatter, with every free string of the JSON written
 * through `forTerminal` first: after a round trip through JSON the formatter can no longer tell
 * which messages it composed itself, so nothing that came from a contract may reach it as it is.
 */
export function textReport(report: CheckReport, render: Renderers): string {
  const safe = (text: string): string => render.forTerminal(text);
  const contracts: ContractResult[] = report.contracts.map((contract) => {
    const pending = contract.pending;
    return {
      ...contract,
      reasons: contract.reasons.map(safe),
      ...(pending !== undefined && {
        pending: {
          ...pending,
          notes: pending.notes.map(safe),
          rules: pending.rules.map((rule) => ({ ...rule, rule: safe(rule.rule), candidateHash: rule.candidateHash === null ? null : safe(rule.candidateHash) })),
        },
      }),
    };
  });
  return scrub(render.formatReport({ ...report, contracts }));
}

// ---------------------------------------------------------------------------------------------
// Annotations

const idText = (id: string, render: Renderers): string => (render.isContractAddress(id) ? id : render.forTerminal(id, 80));
const hashText = (hash: string, render: Renderers): string => (HASH.test(hash) ? hash : render.forTerminal(hash, 16));

function annotationDetail(contract: ContractResult, render: Renderers): string {
  if (contract.status === "drift") {
    const hash = contract.changes.find((change) => change.field === "wasmHash");
    const others = contract.changes.filter((change) => change.field !== "wasmHash" && CHANGE_FIELDS.has(change.field)).map((change) => change.field);
    const parts: string[] = [];
    if (hash !== undefined) parts.push(`wasmHash ${hashText(hash.old, render)} -> ${hashText(hash.new, render)}`);
    if (others.length > 0) parts.push(`changed: ${others.join(", ")}`);
    return parts.length > 0 ? parts.join("; ") : "the live contract differs from the pin";
  }
  if (contract.status === "pending") return "an upgrade is announced and not applied yet";
  return "could not be verified, so the check was skipped for it";
}

/**
 * Annotations for the contracts that are not clean: an error for a status that `fail-on` names, a
 * warning for the others, so an incomplete check is always visible. At most
 * {@link MAX_ANNOTATIONS_PER_LEVEL} of each level, the last of them counting the rest. Built from
 * fixed words, validated ids, statuses and hashes only: a label or a reason never enters one.
 */
export function buildAnnotations(report: CheckReport, failOn: ReadonlySet<FailOnStatus>, render: Renderers): string[] {
  const lines: string[] = [];
  const level = (status: Status): "error" | "warning" => (status !== "clean" && failOn.has(status) ? "error" : "warning");
  const shown = { error: 0, warning: 0 };
  const omitted = { error: 0, warning: 0 };
  const total = { error: 0, warning: 0 };
  for (const contract of report.contracts) if (contract.status !== "clean") total[level(contract.status)]++;
  for (const contract of report.contracts) {
    if (contract.status === "clean") continue;
    const kind = level(contract.status);
    if (total[kind] > MAX_ANNOTATIONS_PER_LEVEL && shown[kind] >= MAX_ANNOTATIONS_PER_LEVEL - 1) {
      omitted[kind]++;
      continue;
    }
    shown[kind]++;
    lines.push(annotation(kind, `wasmlock ${contract.status}`, `${idText(contract.id, render)} ${contract.status}: ${annotationDetail(contract, render)}`));
  }
  for (const kind of ["error", "warning"] as const) {
    if (omitted[kind] > 0) {
      lines.push(annotation(kind, "wasmlock", `${String(omitted[kind])} more contracts have this level of finding; the job summary and the report output list them`));
    }
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------
// The job summary

export interface SummaryInput {
  readonly report: CheckReport | null;
  readonly counts: Counts;
  readonly status: string;
  readonly exitCode: number | null;
  readonly failOn: ReadonlySet<FailOnStatus>;
  readonly failing: readonly string[];
  /** Fixed words that say why there is no report. */
  readonly problem: string | null;
}

/** The archived contracts the summary names one by one. */
const MAX_ARCHIVED_LISTED = 20;

const ROW_BUDGET = MAX_LINE_BYTES - 64;

function describeContract(contract: ContractResult, render: Renderers): string {
  const code = (text: string, max = 48): string => (HASH.test(text) ? `\`${text}\`` : render.forMarkdown(text, max));
  const pieces: string[] = [];
  if (contract.status === "drift") {
    for (const change of contract.changes.slice(0, 3)) {
      const field = CHANGE_FIELDS.has(change.field) ? change.field : render.forMarkdown(change.field, 24);
      pieces.push(`${field}: ${code(change.old)} -> ${code(change.new)}`);
    }
  } else if (contract.status === "pending") {
    for (const rule of contract.pending?.rules.filter((item) => item.state === "pending").slice(0, 2) ?? []) {
      const candidate = typeof rule.candidateHash === "string" ? `, candidate ${code(rule.candidateHash)}` : "";
      pieces.push(`rule ${render.forMarkdown(rule.rule, 48)}${candidate}`);
    }
  } else {
    const [reason] = contract.reasons;
    pieces.push(reason === undefined ? "could not be verified" : render.forMarkdown(reason, 160));
  }
  let text = "";
  for (const piece of pieces) {
    const next = text === "" ? piece : `${text}; ${piece}`;
    if (next.length > ROW_BUDGET / 2) {
      text = `${text}; more not shown`;
      break;
    }
    text = next;
  }
  return text === "" ? "see the log" : text;
}

/** The job summary, in markdown, under {@link MAX_SUMMARY_BYTES}. */
export function buildSummary(input: SummaryInput, render: Renderers): string {
  const lines: string[] = ["## wasmlock check", ""];
  if (input.problem !== null) {
    lines.push(`**The check did not run to completion:** ${input.problem}. The step log has the details.`, "");
    return `${lines.join("\n")}\n`;
  }
  const { report, counts } = input;
  if (report === null) return `${lines.join("\n")}\n`;
  const exit = input.exitCode === null ? "none" : String(input.exitCode);
  lines.push(`**Status: ${input.status}** (CLI exit code ${exit})`, "");
  lines.push(
    input.failing.length > 0
      ? `The job fails because of: ${input.failing.join(", ")}.`
      : `The job passes. It fails on: ${input.failOn.size > 0 ? [...input.failOn].join(", ") : "no status"}.`,
    "",
  );
  lines.push("| Status | Contracts |", "| --- | ---: |");
  for (const status of STATUSES) lines.push(`| ${status} | ${String(counts[status])} |`);
  lines.push("");
  lines.push(`Network ${render.forMarkdown(report.network, 24)}, ${report.ledger === null ? "no ledger read" : `ledger ${String(report.ledger)}`}.`, "");
  const archived = report.contracts.filter((contract) => contract.archived);
  if (archived.length > 0) {
    lines.push(
      `**${String(archived.length)} contract(s) were archived when read.** Archived code cannot run or change until its entries are restored, so the status above still holds; any change of the code hash is reported as drift on the next check. They are:`,
      "",
    );
    for (const contract of archived.slice(0, MAX_ARCHIVED_LISTED)) {
      lines.push(`- ${render.isContractAddress(contract.id) ? `\`${contract.id}\`` : render.forMarkdown(contract.id, 80)} (${contract.status})`);
    }
    if (archived.length > MAX_ARCHIVED_LISTED) lines.push(`- ${String(archived.length - MAX_ARCHIVED_LISTED)} more; the \`report\` output lists them`);
    lines.push("");
  }
  if (counts.incomplete > 0) {
    lines.push(`**${String(counts.incomplete)} contract(s) could not be verified.** A check that was skipped is not a clean check.`, "");
  }
  const buckets: Record<Exclude<Status, "clean">, ContractResult[]> = { drift: [], pending: [], incomplete: [] };
  for (const contract of report.contracts) if (contract.status !== "clean") buckets[contract.status].push(contract);
  const notClean = buckets.drift.length + buckets.pending.length + buckets.incomplete.length;
  if (notClean > 0) {
    lines.push("| Status | Contract | Label | Detail |", "| --- | --- | --- | --- |");
    let bytes = lines.reduce((sum, line) => sum + line.length + 1, 0);
    let listed = 0;
    let stopped = false;
    for (const status of ["drift", "pending", "incomplete"] as const) {
      for (const contract of buckets[status]) {
        if (listed >= MAX_LISTED) break;
        const label = contract.label === null ? "" : render.forMarkdown(contract.label, 48);
        const row = `| ${status} | ${render.isContractAddress(contract.id) ? `\`${contract.id}\`` : render.forMarkdown(contract.id, 80)} | ${label} | ${describeContract(contract, render)} |`;
        const safeRow = Buffer.byteLength(row) > MAX_LINE_BYTES ? `| ${status} | ${render.isContractAddress(contract.id) ? `\`${contract.id}\`` : "(id not shown)"} | | row too long to show |` : row;
        if (bytes + Buffer.byteLength(safeRow) + 1 > MAX_SUMMARY_BYTES - 1024) {
          stopped = true;
          break;
        }
        lines.push(safeRow);
        bytes += Buffer.byteLength(safeRow) + 1;
        listed++;
      }
      if (stopped) break;
    }
    lines.push("");
    if (listed < notClean) {
      lines.push(`${String(notClean - listed)} more contract(s) are not listed here. The \`report\` output has all of them.${stopped ? " The summary was cut at its size limit." : ""}`, "");
    }
  }
  return `${lines.join("\n")}\n`;
}
