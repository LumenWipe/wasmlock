import { diffMarkdownLines } from "./diff-format.ts";
import { CLASSIFICATIONS } from "./interface-diff.ts";
import type { Reach } from "./lockfile.ts";
import type { PinSummary, UpdateItem, UpdateReport } from "./update.ts";
import type { AccountState, FoundLocation, TransactionInfo } from "./upgrade.ts";
import { AS_OF_NOTE } from "./upgrade.ts";
import { forMarkdown, forTerminal, textForMarkdown, textForTerminal } from "./untrusted.ts";

/**
 * The markdown report and the console summary of `update`. Whatever a contract, a lockfile edit or
 * an RPC provider controls (labels, reasons, notes, tags, function names, event ids) is written
 * through the renderers of `src/untrusted.ts`: inert code in markdown, escaped printable text in a
 * terminal. The fixed words, hashes, ledger numbers and strkey addresses are written as they are.
 */

export type UpdateFormat = "text" | "json";

export function isUpdateFormat(value: string): value is UpdateFormat {
  return value === "text" || value === "json";
}

/** Appends without spreading: a report of a large interface must not hit the argument limit. */
function addAll(to: string[], more: readonly string[]): void {
  for (const line of more) to.push(line);
}

const reasonsMd = (reasons: readonly string[]): string => reasons.map(textForMarkdown).join("; ");
const code = (text: string): string => `\`${text}\``;
const name = (item: UpdateItem): string => `${code(item.id)}${item.label === null ? "" : ` (${forMarkdown(item.label)})`}`;
const plural = (count: number, word: string): string => `${String(count)} ${word}${count === 1 ? "" : "s"}`;

function describeReach(reach: Reach): string {
  return reach.kind === "external" ? `external ${forMarkdown(reach.owner)} tag ${forMarkdown(reach.tag)}` : "wasm";
}

function updated(report: UpdateReport): UpdateItem[] {
  return report.contracts.filter((item) => item.outcome === "updated");
}

function locationCells(item: UpdateItem): { readonly ledger: string; readonly transaction: string } {
  const location = item.location;
  if (location?.status === "found") return { ledger: String(location.event.ledger), transaction: code(location.event.txHash) };
  if (location?.status === "no-event") return { ledger: location.ownerEntryLedger === null ? "no event" : `no event (tag entry changed at ${String(location.ownerEntryLedger)})`, transaction: "none" };
  return { ledger: "unavailable", transaction: "unavailable" };
}

function warningsOf(item: UpdateItem): string[] {
  const out: string[] = [];
  const who = code(item.id);
  const { diff, location } = item;
  if (item.flagged && diff !== null) {
    const parts = (["breaking", "potentially-breaking"] as const).filter((kind) => diff.counts[kind] > 0).map((kind) => `${String(diff.counts[kind])} ${kind}`);
    out.push(`${who}: ${parts.join(" and ")} interface change(s), flagged for review; the pin is updated all the same`);
  }
  if (diff?.status === "incomplete") out.push(`${who}: no interface classification (${reasonsMd(diff.reasons)})`);
  if (location === null) return out;
  if (location.status === "unavailable") out.push(`${who}: the upgrade transaction is unavailable: ${textForMarkdown(location.reason)}`);
  if (location.status === "no-event") out.push(`${who}: ${textForMarkdown(location.reason)}`);
  if (location.status !== "found") return out;
  if (location.skippedIntermediate) out.push(`${who}: the pin skipped ${plural(location.chain.length - 1, "intermediate upgrade")}; ${String(location.chain.length)} upgrades lead to the live code`);
  if (location.pinReached === false) out.push(`${who}: the upgrade events do not lead back to the pinned code hash, so intermediate upgrades may be missing`);
  if (!location.scan.complete) out.push(`${who}: the event scan stopped at its page cap, so a later upgrade may exist`);
  if (location.transaction.status === "unavailable") out.push(`${who}: the transaction could not be read: ${textForMarkdown(location.transaction.reason)}`);
  if (location.authorizers !== null && location.authorizers.addressesNotRead > 0) {
    out.push(`${who}: ${plural(location.authorizers.addressesNotRead, "authorizing address")} not read (cap reached)`);
  }
  return out;
}

function transactionLines(info: TransactionInfo): string[] {
  const lines: string[] = [];
  lines.push(`- Transaction \`${info.hash}\` in ledger ${String(info.ledger)}${info.createdAt === null ? "" : `, created ${info.createdAt}`}`);
  lines.push(`- Source account: ${code(info.source)}${info.operationSource === null ? "" : `; operation source ${code(info.operationSource)}`}`);
  if (info.feeBump !== null) lines.push(`- Fee bump: fee paid by ${code(info.feeBump.feeSource)}, ${plural(info.feeBump.signatures.count, "outer signature")}`);
  const call = info.hostFunction;
  lines.push(
    call.kind === "invoke-contract"
      ? `- Invoked at the top level: ${code(call.contractId)}.${forMarkdown(call.functionName)} (operation ${String(info.operationIndex)} of ${String(info.operationCount)})`
      : `- Host function at the top level: ${call.type} (operation ${String(info.operationIndex)} of ${String(info.operationCount)})`,
  );
  const auth = info.auth;
  lines.push(`- Authorization entries: ${String(auth.total)} (${String(auth.sourceAccount)} signed by the source account)`);
  for (const item of auth.addresses) lines.push(`  - ${item.kind} ${code(item.address)}${item.entries > 1 ? `, ${String(item.entries)} entries` : ""}`);
  if (auth.addressesOmitted > 0) lines.push(`  - ${plural(auth.addressesOmitted, "more address")} not listed`);
  lines.push(`- Envelope signatures: ${String(info.signatures.count)}${info.signatures.hints.length === 0 ? "" : `, key hints ${info.signatures.hints.map(code).join(", ")}`}`);
  lines.push("", `> Note: ${info.nesting}.`);
  return lines;
}

function accountLines(account: AccountState): string[] {
  const roles = account.roles.join(", ");
  if (account.status === "absent") return [`- ${code(account.address)} (${roles}): the account does not exist on the ledger now`];
  if (account.status === "unreadable") return [`- ${code(account.address)} (${roles}): ${account.reason}`];
  const { thresholds } = account;
  const lines = [
    `- ${code(account.address)} (${roles}): thresholds low ${String(thresholds.low)}, medium ${String(thresholds.medium)}, high ${String(thresholds.high)}; master key weight ${String(thresholds.master)}`,
  ];
  if (account.signers.length === 0) lines.push("  - no other signers");
  for (const signer of account.signers) lines.push(`  - signer ${code(signer.key)}, weight ${String(signer.weight)}`);
  return lines;
}

function provenanceLines(item: UpdateItem): string[] {
  const location = item.location;
  const lines = [`### ${name(item)}`, ""];
  if (location === null) return [...lines, "No location was attempted."];
  const hints = `Ledger hints from the pin: instance ${String(location.hints.instanceLedgerHint)}, code ${String(location.hints.codeLedgerHint)}.`;
  if (location.status === "unavailable") return [...lines, `Upgrade location: unavailable. ${textForMarkdown(location.reason)}.`, "", hints];
  if (location.status === "no-event") {
    const where = location.ownerEntryLedger === null ? "" : ` The owner's tag entry was last modified at ledger ${String(location.ownerEntryLedger)}.`;
    return [...lines, `Upgrade location: no event. ${textForMarkdown(location.reason)}.${where}`, "", hints];
  }
  addAll(lines, foundLines(location));
  return lines;
}

function foundLines(location: FoundLocation): string[] {
  const { event } = location;
  const lines = [`- Upgrade event: ledger ${String(event.ledger)}, closed ${forMarkdown(event.closedAt)}, event id ${forMarkdown(event.id)}`];
  lines.push(`- Event scan: ${plural(location.scan.pages, "page")} from ledger ${String(location.scan.fromLedger)} to ${String(location.scan.latestLedger)}${location.scan.complete ? "" : " (stopped at the page cap)"}`);
  if (location.chain.length === 1 && location.pinReached === true) lines.push("- Chain: this one upgrade leads from the pinned code hash to the live code hash");
  if (location.pinReached === null) lines.push("- Chain: the pin did not name a Wasm hash, so the events cannot be followed back to it");
  if (location.chain.length > 1 || location.pinReached === false) {
    lines.push("- Chain of upgrades since the pin, in ledger order:", "", "| Ledger | Transaction | From | To |", "| --- | --- | --- | --- |");
    for (const step of location.chain) {
      lines.push(`| ${String(step.ledger)} | ${code(step.txHash)} | ${step.from.hash ?? forMarkdown(step.from.kind)} | ${step.to.hash ?? forMarkdown(step.to.kind)} |`);
    }
    lines.push("", "Only the last transaction is read in full.");
  }
  lines.push("");
  if (location.transaction.status === "unavailable") {
    lines.push(`Transaction: unavailable. ${textForMarkdown(location.transaction.reason)}.`);
    return lines;
  }
  addAll(lines, transactionLines(location.transaction));
  if (location.authorizers !== null) {
    lines.push("", `Who authorized (${AS_OF_NOTE}):`, "");
    for (const account of location.authorizers.accounts) addAll(lines, accountLines(account));
    for (const contract of location.authorizers.contracts) lines.push(`- contract ${code(contract)}: authorizes with its own logic; not read`);
    if (location.authorizers.accounts.length === 0 && location.authorizers.contracts.length === 0) lines.push("- no account or contract addresses to read");
  }
  return lines;
}

const PIN_ROWS: readonly { readonly label: string; readonly of: (pin: PinSummary) => string }[] = [
  { label: "code hash", of: (pin) => code(pin.wasmHash) },
  { label: "reach", of: (pin) => describeReach(pin.reach) },
  { label: "codeLedgerHint", of: (pin) => String(pin.codeLedgerHint) },
  { label: "instanceLedgerHint", of: (pin) => String(pin.instanceLedgerHint) },
  { label: "pinnedAt", of: (pin) => String(pin.pinnedAt) },
  { label: "interface digest", of: (pin) => code(pin.interfaceDigest) },
  { label: "interface stored as", of: (pin) => (pin.snapshot ? "snapshot" : "digest only") },
  { label: "meta entries", of: (pin) => String(pin.metaEntries) },
  { label: "host imports", of: (pin) => String(pin.imports) },
];

function lockfileLines(item: UpdateItem): string[] {
  const { before, after } = item;
  if (after === null) return [];
  const lines = [`### ${name(item)}`, "", "| Field | Before | After |", "| --- | --- | --- |"];
  for (const row of PIN_ROWS) lines.push(`| ${row.label} | ${row.of(before)} | ${row.of(after)} |`);
  return lines;
}

/** The report a person pastes into a pull request. The order of the sections is fixed. */
export function formatUpdateMarkdown(report: UpdateReport): string {
  const done = updated(report);
  const lines: string[] = ["# wasmlock update", "", report.statement, ""];
  if (report.summary.flagged > 0) {
    lines.push(`> Warning: ${plural(report.summary.flagged, "contract")} with a breaking or potentially breaking interface change. Read the interface diff before accepting.`, "");
  }
  lines.push(`## Summary`, "", `Network: ${report.network}${report.ledger === null ? "" : `, read at ledger ${String(report.ledger)}`}.`, "");
  lines.push("| Contract | Label | Code hash | Ledger | Transaction |", "| --- | --- | --- | --- | --- |");
  for (const item of done) {
    const { ledger, transaction } = locationCells(item);
    lines.push(`| ${code(item.id)} | ${item.label === null ? "" : forMarkdown(item.label)} | ${code(item.before.wasmHash)} -> ${code(item.after?.wasmHash ?? "")} | ${ledger} | ${transaction} |`);
  }
  const unchanged = report.contracts.filter((item) => item.outcome === "unchanged");
  if (unchanged.length > 0) lines.push("", `Unchanged: ${unchanged.map((item) => code(item.id)).join(", ")}.`);
  for (const item of unchanged) if (item.note !== undefined) lines.push("", `> Note: ${code(item.id)}: ${textForMarkdown(item.note)}.`);
  const skipped = report.contracts.filter((item) => item.outcome === "not-updated");
  if (skipped.length > 0) {
    lines.push("", "Not updated:");
    for (const item of skipped) lines.push(`- ${name(item)}: ${reasonsMd(item.reasons)}`);
  }

  const warnings = done.flatMap(warningsOf);
  lines.push("", "## Warnings", "");
  if (warnings.length === 0) lines.push("None.");
  for (const warning of warnings) lines.push(`- ${warning}`);

  lines.push("", "## Interface diff", "");
  for (const item of done) {
    if (item.diff !== null) addAll(lines, diffMarkdownLines(item.diff));
    lines.push("");
  }

  lines.push("## Provenance", "");
  for (const item of done) {
    addAll(lines, provenanceLines(item));
    lines.push("");
  }

  lines.push("## Lockfile change", "");
  for (const item of done) {
    addAll(lines, lockfileLines(item));
    lines.push("");
  }
  lines.push("`label`, `uses` and `pending` are not changed.", "");

  lines.push("## What a spec diff cannot tell you", "", report.scope);
  return `${lines.join("\n")}\n`;
}

export function formatUpdateJson(report: UpdateReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function countsOf(item: UpdateItem): string {
  const diff = item.diff;
  if (diff === null || diff.status === "incomplete") return "no interface classification";
  const parts = CLASSIFICATIONS.filter((kind) => diff.counts[kind] > 0).map((kind) => `${String(diff.counts[kind])} ${kind}`);
  return parts.length === 0 ? "no interface change found" : parts.join(", ");
}

function locationText(item: UpdateItem): string {
  const location = item.location;
  if (location?.status === "found") return `upgrade at ledger ${String(location.event.ledger)}, transaction ${location.event.txHash}`;
  if (location?.status === "no-event") return `no upgrade event: ${textForTerminal(location.reason)}`;
  return `upgrade location unavailable${location?.status === "unavailable" ? `: ${textForTerminal(location.reason)}` : ""}`;
}

/** The console summary. */
export function formatUpdateText(report: UpdateReport): string {
  const lines = [`wasmlock update on ${report.network}${report.ledger === null ? "" : ` (ledger ${String(report.ledger)})`}${report.dryRun ? ", dry run" : ""}`];
  for (const outcome of ["updated", "not-updated", "unchanged"] as const) {
    for (const item of report.contracts.filter((candidate) => candidate.outcome === outcome)) {
      lines.push(`${outcome === "not-updated" ? "not updated" : outcome}  ${item.id}${item.label === null ? "" : ` (${forTerminal(item.label)})`}`);
      if (outcome === "updated") {
        lines.push(`  code hash ${item.before.wasmHash} -> ${item.after?.wasmHash ?? ""}`, `  ${countsOf(item)}${item.flagged ? " (flagged for review)" : ""}`, `  ${locationText(item)}`);
      }
      for (const reason of item.reasons) lines.push(`  ${textForTerminal(reason)}`);
      if (item.note !== undefined) lines.push(`  ${textForTerminal(item.note)}`);
    }
  }
  const { summary } = report;
  lines.push(`${plural(summary.total, "contract")}: ${String(summary.updated)} updated, ${String(summary.unchanged)} unchanged, ${String(summary.notUpdated)} not updated`);
  lines.push(report.statement);
  return `${lines.join("\n")}\n`;
}
