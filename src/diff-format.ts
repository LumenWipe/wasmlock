import type { DiffReport } from "./diff.ts";
import { CLASSIFICATIONS, type InterfaceChange } from "./interface-diff.ts";
import { forMarkdown, forTerminal, messageForMarkdown, messageForTerminal, textForMarkdown, textForTerminal } from "./untrusted.ts";

/**
 * Text and markdown for a diff. Everything a contract, a lockfile edit or an RPC provider controls
 * (messages, reasons, notes, the label, `uses`, type names) is written through the renderers of
 * `src/untrusted.ts`: inert code in markdown, escaped printable text in a terminal. The fixed
 * words, hashes, ledger numbers and contract ids are written as they are.
 */

export type DiffFormat = "text" | "json" | "md";

export function isDiffFormat(value: string): value is DiffFormat {
  return value === "text" || value === "json" || value === "md";
}

const AREA_TITLES: Readonly<Record<InterfaceChange["area"], string>> = {
  function: "Functions",
  type: "Types",
  error: "Errors",
  event: "Events",
  meta: "Meta",
  import: "Host imports",
};

const AREAS: readonly InterfaceChange["area"][] = ["function", "type", "error", "event", "meta", "import"];

function usesLine(report: DiffReport, render: (text: string) => string): string {
  const { uses } = report;
  if (!uses.declared) return "uses: not declared, so every function counts as used and breaking changes read as potentially breaking";
  const list = uses.functions ?? [];
  const where = uses.source === "flag" ? "from --uses" : "from the lockfile";
  return `uses: ${list.length === 0 ? "(none)" : list.map((name) => render(name)).join(", ")} (${where})`;
}

function verdict(report: DiffReport): string {
  if (report.status === "incomplete") return "incomplete: the interface could not be compared";
  if (report.status === "unchanged") return "no change: the live code is the pinned code";
  const breaking = report.counts.breaking;
  const potential = report.counts["potentially-breaking"];
  if (breaking + potential === 0) return "no breaking interface change found (read the scope statement before re-pinning)";
  const parts: string[] = [];
  if (breaking > 0) parts.push(`${String(breaking)} breaking`);
  if (potential > 0) parts.push(`${String(potential)} potentially breaking`);
  return `${parts.join(", ")} interface change(s)`;
}

function countsLine(report: DiffReport): string {
  return CLASSIFICATIONS.filter((name) => report.counts[name] > 0)
    .map((name) => `${String(report.counts[name])} ${name}`)
    .join(", ");
}

const tag = (change: InterfaceChange): string => (change.notable === true ? `${change.classification}, notable` : change.classification);

export function formatDiffText(report: DiffReport): string {
  const lines: string[] = [];
  const label = report.contract.label === null ? "" : ` (${forTerminal(report.contract.label)})`;
  lines.push(`wasmlock diff ${report.contract.id}${label} on ${report.network}`);
  lines.push(`pinned ${report.pinnedHash}`);
  lines.push(`live   ${report.liveHash ?? "unknown"}${report.ledger === null ? "" : `  (ledger ${String(report.ledger)})`}`);
  if (report.candidateHash !== undefined) lines.push(`candidate ${report.candidateHash}  (pending upgrade: the pinned interface is compared with this code)`);
  lines.push(usesLine(report, forTerminal));
  lines.push("");
  lines.push(`result: ${verdict(report)}`);
  const counts = countsLine(report);
  if (counts !== "") lines.push(`changes: ${counts}`);
  for (const reason of report.reasons) lines.push(`  ${textForTerminal(reason)}`);
  for (const area of AREAS) {
    const changes = report.changes.filter((change) => change.area === area);
    if (changes.length === 0) continue;
    lines.push("", `${AREA_TITLES[area]}:`);
    for (const change of changes) lines.push(`  [${tag(change)}] ${messageForTerminal(change.message)}`);
  }
  if (report.unreferencedRemovals.length > 0) {
    lines.push("", "Left the spec and referenced by no function (never breaking; some builds drop unreferenced types):");
    for (const removal of report.unreferencedRemovals) lines.push(`  ${forTerminal(removal.name)} (${removal.kind})`);
  }
  if (report.notes.length > 0) {
    lines.push("");
    for (const note of report.notes) lines.push(`note: ${textForTerminal(note)}`);
  }
  lines.push("", `scope: ${report.scope}`);
  return `${lines.join("\n")}\n`;
}

export function formatDiffJson(report: DiffReport): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

const cell = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

/**
 * The lines of a ready-to-paste section, without the scope statement, so a report that holds
 * several contracts prints the statement once.
 */
export function diffMarkdownLines(report: DiffReport): string[] {
  const lines: string[] = [];
  const label = report.contract.label === null ? "" : ` (${forMarkdown(report.contract.label)})`;
  lines.push(`### Contract interface diff: \`${report.contract.id}\`${label}`, "");
  lines.push(`- Network: ${report.network}${report.ledger === null ? "" : `, ledger ${String(report.ledger)}`}`);
  lines.push(`- Pinned code hash: \`${report.pinnedHash}\``);
  lines.push(`- Live code hash: ${report.liveHash === null ? "unknown" : `\`${report.liveHash}\``}`);
  if (report.candidateHash !== undefined) lines.push(`- Candidate code hash (pending upgrade, compared with the pin): \`${report.candidateHash}\``);
  lines.push(`- ${usesLine(report, forMarkdown)}`);
  lines.push(`- Result: **${verdict(report)}**`);
  const counts = countsLine(report);
  if (counts !== "") lines.push(`- Changes: ${counts}`);
  for (const reason of report.reasons) lines.push(`- Reason: ${textForMarkdown(reason)}`);
  for (const area of AREAS) {
    const changes = report.changes.filter((change) => change.area === area);
    if (changes.length === 0) continue;
    lines.push("", `#### ${AREA_TITLES[area]}`, "", "| Class | Change |", "| --- | --- |");
    for (const change of changes) lines.push(`| ${cell(tag(change))} | ${messageForMarkdown(change.message)} |`);
  }
  if (report.unreferencedRemovals.length > 0) {
    lines.push("", "#### Left the spec and referenced by no function", "", "Never breaking: some builds drop types that no function signature references.", "");
    for (const removal of report.unreferencedRemovals) lines.push(`- ${forMarkdown(removal.name)} (${removal.kind})`);
  }
  if (report.notes.length > 0) {
    lines.push("");
    for (const note of report.notes) lines.push(`> Note: ${textForMarkdown(note)}`);
  }
  return lines;
}

/** A ready-to-paste pull request section. */
export function formatDiffMarkdown(report: DiffReport): string {
  return `${[...diffMarkdownLines(report), "", `> ${report.scope}`].join("\n")}\n`;
}

export function formatDiff(report: DiffReport, format: DiffFormat): string {
  if (format === "json") return formatDiffJson(report);
  if (format === "md") return formatDiffMarkdown(report);
  return formatDiffText(report);
}
