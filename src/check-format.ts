import type { CheckReport, ContractResult, ReachState } from "./check.ts";
import type { Status } from "./exit.ts";
import { forTerminal, textForTerminal } from "./untrusted.ts";

/**
 * The console report of `check`. What a contract or an RPC provider controls (a label a pull
 * request can edit, an external tag, a decoded string value, a reason that echoes an RPC answer) is
 * written through `forTerminal` or `textForTerminal`, never as it is: see `src/untrusted.ts`.
 */

/** Fixed words: what an archived read means. */
const ARCHIVED_NOTE = "an entry was archived when read; archived code cannot run or change until its entries are restored";

const STATUS_ORDER: readonly Status[] = ["drift", "pending", "incomplete", "clean"];

function describeReach(reach: ReachState): string {
  return reach.kind === "external" ? `external ${forTerminal(reach.owner)} tag ${forTerminal(reach.tag)}` : reach.kind;
}

const plural = (count: number, word: string): string => `${String(count)} ${word}${count === 1 ? "" : "s"}`;

/** Seconds as the two largest nonzero units, for a person: "2 days 23 hours", "5 minutes", "40 seconds". */
export function formatDuration(totalSeconds: number): string {
  const seconds = Math.abs(totalSeconds);
  const units: readonly (readonly [string, number])[] = [
    ["day", 86_400],
    ["hour", 3_600],
    ["minute", 60],
    ["second", 1],
  ];
  const parts: string[] = [];
  let rest = seconds;
  for (const [word, size] of units) {
    const count = Math.floor(rest / size);
    rest -= count * size;
    if (count > 0 && parts.length < 2) parts.push(plural(count, word));
  }
  return parts.length === 0 ? "0 seconds" : parts.join(" ");
}

const isoSeconds = (unix: number): string => new Date(unix * 1000).toISOString().replace(".000Z", "Z");

function pendingLines(contract: ContractResult): string[] {
  const lines: string[] = [];
  const state = contract.pending;
  if (state === undefined) return lines;
  if (contract.status === "pending") {
    for (const outcome of state.rules.filter((rule) => rule.state === "pending")) {
      lines.push(`  rule ${outcome.rule}: an upgrade is waiting to be applied`);
      if (outcome.candidateHash !== null) lines.push(`  candidate code hash ${outcome.candidateHash}`);
      if (outcome.deadline !== null) {
        const when = `deadline ${String(outcome.deadline)} (${isoSeconds(outcome.deadline)})`;
        if (outcome.secondsLeft === null || state.ledgerCloseTime === null) lines.push(`  ${when}, time left not known`);
        else if (outcome.canBeAppliedNow === true) {
          lines.push(`  ${when}, passed ${formatDuration(outcome.secondsLeft)} ago: it can be applied now (latest ledger closed ${isoSeconds(state.ledgerCloseTime)})`);
        } else {
          lines.push(`  ${when}, ${formatDuration(outcome.secondsLeft)} left (latest ledger closed ${isoSeconds(state.ledgerCloseTime)})`);
        }
      }
      const values = Object.entries(outcome.values).map(([name, value]) => `${name}=${forTerminal(String(value))}`);
      if (values.length > 0) lines.push(`  values read: ${values.join(", ")}`);
    }
    if (state.statement !== undefined) lines.push(`  ${state.statement}`);
  }
  for (const note of state.notes) lines.push(`  note: ${textForTerminal(note)}`);
  return lines;
}

/** The report for a person: drift first, then pending, incomplete, clean. */
export function formatReport(report: CheckReport): string {
  const lines: string[] = [];
  for (const status of STATUS_ORDER) {
    for (const contract of report.contracts.filter((c) => c.status === status)) {
      lines.push(`${status}  ${contract.id}${contract.label === null ? "" : ` (${forTerminal(contract.label)})`}`);
      for (const change of contract.changes) lines.push(`  ${change.field}: ${forTerminal(change.old)} -> ${forTerminal(change.new)}`);
      for (const reason of contract.reasons) lines.push(`  ${textForTerminal(reason)}`);
      if (contract.archived) lines.push(`  archived: ${ARCHIVED_NOTE}`);
      for (const line of pendingLines(contract)) lines.push(line);
      if (status === "drift" && contract.live !== null && contract.live.wasmHash === null) {
        lines.push(`  now ${describeReach(contract.live.reach)}, code hash not known`);
      }
    }
  }
  const { summary } = report;
  const at = report.ledger === null ? "no ledger read" : `ledger ${String(report.ledger)}`;
  lines.push(
    `${String(summary.total)} contract(s) on ${report.network}: ${String(summary.clean)} clean, ${String(summary.drift)} drift, ` +
      `${String(summary.incomplete)} incomplete, ${String(summary.pending)} pending (${at})`,
  );
  return `${lines.join("\n")}\n`;
}

