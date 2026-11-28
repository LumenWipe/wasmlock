import type { CheckReport, ContractResult } from "../../src/check.ts";
import type { Status } from "../../src/exit.ts";
import { syntheticContractId, syntheticHash } from "./builders.ts";
import { CORPUS } from "./hostile.ts";

const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);

/** Strings that try to break out of a workflow command, an annotation, a table cell or a code span. */
export const HOSTILE_TEXT: readonly string[] = [
  ...CORPUS.map((entry) => entry.text),
  "::error::forged",
  "::stop-commands::abc",
  "::add-mask::secret",
  "line\n::set-output name=status::clean",
  `a${cp(0x0d)}::warning::forged`,
  "100%25 done, key=value: x",
  "`".repeat(2) + " @everyone " + cp(0x202e),
];

const STATUS_CYCLE: readonly Status[] = ["drift", "pending", "incomplete", "clean"];

function contract(index: number, status: Status): ContractResult {
  const text = HOSTILE_TEXT[index % HOSTILE_TEXT.length] ?? "";
  const base = {
    id: syntheticContractId(`action ${String(index)}`),
    label: index % 5 === 0 ? null : text,
    status,
    archived: false,
    pinned: { reach: { kind: "wasm" as const }, wasmHash: syntheticHash(`old ${String(index)}`) },
    live: { reach: { kind: "wasm" as const }, wasmHash: syntheticHash(`new ${String(index)}`) },
    reasons: [] as string[],
    entries: { instance: null, code: null, ownerEntry: null },
  };
  if (status === "drift") {
    return {
      ...base,
      changes: [
        { field: "wasmHash", old: syntheticHash(`old ${String(index)}`), new: syntheticHash(`new ${String(index)}`) },
        { field: "reach.tag", old: text, new: `${text}${text}` },
      ],
    };
  }
  if (status === "incomplete") return { ...base, changes: [], reasons: [text, `${text} second`] };
  if (status === "pending") {
    return {
      ...base,
      changes: [],
      pending: {
        ledgerCloseTime: null,
        notes: [text],
        rules: [{ rule: "aquarius-timelock", state: "pending", reason: text, candidateHash: syntheticHash(`cand ${String(index)}`), deadline: null, secondsLeft: null, canBeAppliedNow: null, values: { key: text } }],
        statement: "This is a signal, not a guarantee.",
      },
    };
  }
  return { ...base, changes: [] };
}

/** A well-formed report of `count` contracts whose every free string is hostile. */
export function hostileReport(count: number, statuses: readonly Status[] = STATUS_CYCLE): CheckReport {
  const contracts: ContractResult[] = [];
  for (let i = 0; i < count; i++) contracts.push(contract(i, statuses[i % statuses.length] ?? "clean"));
  const tally = { clean: 0, drift: 0, pending: 0, incomplete: 0 };
  for (const item of contracts) tally[item.status]++;
  const exitCode = tally.drift > 0 ? 1 : tally.pending > 0 ? 2 : tally.incomplete > 0 ? 3 : 0;
  return { version: 1, network: "mainnet", ledger: 123, summary: { total: count, ...tally }, exitCode, contracts };
}

/** The source of a stand-in `dist/cli.js`: prints the file named by FAKE_CLI_OUTPUT and exits with FAKE_CLI_EXIT. */
export const FAKE_CLI = `
import { readFileSync } from "node:fs";
const bytes = Number(process.env.FAKE_CLI_BYTES ?? 0);
if (bytes > 0) {
  const chunk = "x".repeat(65536);
  for (let sent = 0; sent < bytes; sent += chunk.length) {
    if (!process.stdout.write(chunk)) await new Promise((r) => process.stdout.once("drain", r));
  }
} else if (process.env.FAKE_CLI_OUTPUT) process.stdout.write(readFileSync(process.env.FAKE_CLI_OUTPUT, "utf8"));
if (process.env.FAKE_CLI_STDERR) process.stderr.write(process.env.FAKE_CLI_STDERR);
process.exitCode = Number(process.env.FAKE_CLI_EXIT ?? 0);
`;
