import { describe, expect, test } from "bun:test";
import { xdr } from "@stellar/stellar-sdk/base";
import { checkLockfile, formatReport } from "../src/check.ts";
import { diffContract, type DiffReport } from "../src/diff.ts";
import { diffPending } from "../src/diff-pending.ts";
import { formatDiffJson, formatDiffMarkdown, formatDiffText } from "../src/diff-format.ts";
import { validateLockfile, type ContractEntry, type Lockfile } from "../src/lockfile.ts";
import { RpcError } from "../src/rpc.ts";
import { parseRules } from "../src/rules.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { planUpdate } from "../src/update.ts";
import { formatUpdateJson, formatUpdateMarkdown, formatUpdateText } from "../src/update-report.ts";
import { clip } from "../src/untrusted.ts";
import { entryFor, externalExecutable, hashOfCode, stored, syntheticContractId, syntheticHash, u64Val, variantKey, wasmExecutable } from "./support/builders.ts";
import { FakeLedger } from "./support/fake.ts";
import { lockfileOf, pin } from "./support/fixtures.ts";
import { CORPUS, LONG_BACKTICKS, LONG_TEXT, markdownViolations, TERMINAL_FORBIDDEN } from "./support/hostile.ts";
import { benign, build, hostileSpec, SHORT_HOSTILE } from "./support/hostile-wasm.ts";
import { accountEntryOf, buildTx, keypairOf, successOf, upgradeEventOf } from "./support/tx.ts";
import { fnEntry, u32 } from "./support/wasm.ts";

const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);
const ESC = cp(0x1b);
const ID = syntheticContractId("hostile contract");
const PINNED = syntheticHash("hostile pinned");
const LABEL = `@everyone [x](https://example.invalid/p) \`a\` | ${ESC}[2J ${cp(0x202e)}rtl`;
const RPC_MESSAGE = `@everyone <img src=x> \`\`\` ${ESC}[2J ${cp(0x202e)}`;

// A lone surrogate cannot be in a Wasm string (UTF-8 has no code for it), so the corpus entries
// that are one are exercised by the renderer tests and left out of the modules.
const WASM_CORPUS = CORPUS.filter((entry) => !entry.name.includes("surrogate"));
const VALUES = WASM_CORPUS.map((entry, index) => [`k${String(index).padStart(2, "0")}`, entry.text] as const);
const VALUES_ROTATED = WASM_CORPUS.map((entry, index) => [`k${String(index).padStart(2, "0")}`, WASM_CORPUS[(index + 1) % WASM_CORPUS.length]?.text ?? ""] as const);
const KEYS = WASM_CORPUS.flatMap((entry) => (entry.text === "" ? [] : [[entry.text, "v"] as const]));

const SPEC = [fnEntry("hello", [["to", u32()]], [u32()])];
const withMeta = (meta: readonly (readonly [string, string])[], imports?: readonly (readonly [string, string])[]): Uint8Array =>
  build({ spec: SPEC, meta, ...(imports !== undefined && { imports }) });

const HEADINGS: readonly RegExp[] = [
  /^# wasmlock update$/,
  /^## (Summary|Warnings|Interface diff|Provenance|Lockfile change|What a spec diff cannot tell you)$/,
  /^### Contract interface diff: `C[A-Z0-9]{55}`( \(.*\))?$/,
  /^### `C[A-Z0-9]{55}`( \(.*\))?$/,
  /^#### (Functions|Types|Errors|Events|Meta|Host imports|Left the spec and referenced by no function)$/,
];

function entryOf(wasm: Uint8Array, hash: string, extra: Partial<ContractEntry> = {}): ContractEntry {
  const read = snapshotFromWasm(wasm);
  return pin(ID, hash, { label: LABEL, interface: { digest: read.digest, snapshot: read.snapshot }, meta: read.meta, imports: read.imports, ...extra });
}

const SOURCE = keypairOf("hostile admin");
const TX = buildTx({ source: SOURCE, contractId: ID, functionName: "@everyone" });

function ledgerOf(live: Uint8Array, options: ConstructorParameters<typeof FakeLedger>[1] = {}): FakeLedger {
  const liveHash = hashOfCode(live);
  const event = upgradeEventOf({ contractId: ID, ledger: 950_000, from: PINNED, to: liveHash, txHash: TX.hash });
  return new FakeLedger(
    [entryFor.instance(ID, wasmExecutable(liveHash), 111, 5_000_000), entryFor.codeWithBytes(liveHash, live, 90), accountEntryOf(SOURCE, [1, 0, 0, 0], [], 5)],
    {
      latestLedger: 1_000_000,
      oldestLedger: 900_000,
      events: [{ ...event, ledgerClosedAt: `@everyone ${ESC}[2J \`x\`` }],
      transactions: new Map([[TX.hash, successOf(TX, 950_000)]]),
      ...options,
    },
  );
}

interface Outputs {
  readonly check: string;
  readonly diffText: string;
  readonly diffMd: string;
  readonly diffJson: string;
  readonly updateMd: string;
  readonly updateText: string;
  readonly updateJson: string;
  readonly diff: DiffReport;
}

async function runAll(pinned: Uint8Array, live: Uint8Array, options: ConstructorParameters<typeof FakeLedger>[1] = {}): Promise<Outputs> {
  const lockfile: Lockfile = validateLockfile(lockfileOf([entryOf(pinned, PINNED)]));
  const check = formatReport(await checkLockfile(lockfile, ledgerOf(live, options)));
  const diff = await diffContract(lockfile, ID, ledgerOf(live, options));
  const plan = await planUpdate(lockfile, undefined, ledgerOf(live, options), true);
  return {
    check,
    diffText: formatDiffText(diff),
    diffMd: formatDiffMarkdown(diff),
    diffJson: formatDiffJson(diff),
    updateMd: formatUpdateMarkdown(plan.report),
    updateText: formatUpdateText(plan.report),
    updateJson: formatUpdateJson(plan.report),
    diff,
  };
}

function expectMarkdownSafe(markdown: string): void {
  expect(markdownViolations(markdown)).toEqual([]);
  expect(TERMINAL_FORBIDDEN.test(markdown)).toBe(false);
  for (const line of markdown.split("\n")) {
    if (line.startsWith("#")) expect(HEADINGS.some((pattern) => pattern.test(line))).toBe(true);
  }
  expect(markdown).not.toContain("Fake heading\n");
}

function expectTerminalSafe(text: string): void {
  expect(TERMINAL_FORBIDDEN.test(text)).toBe(false);
  expect(text).not.toContain(ESC);
  expect(text).not.toContain("\r");
}

function expectAllSafe(out: Outputs): void {
  expectMarkdownSafe(out.diffMd);
  expectMarkdownSafe(out.updateMd);
  for (const text of [out.check, out.diffText, out.updateText]) expectTerminalSafe(text);
}

describe("a hostile contract: meta values", () => {
  test("added, removed and changed values are inert in markdown and escaped in terminals", async () => {
    for (const [pinned, live] of [
      [benign(), withMeta(VALUES)],
      [withMeta(VALUES), benign()],
      [withMeta(VALUES), withMeta(VALUES_ROTATED)],
    ] as const) {
      const out = await runAll(pinned, live);
      expectAllSafe(out);
      expect(out.diffMd).toContain("meta ");
      expect(out.updateMd).toContain("#### Meta");
    }
  });

  test("--json keeps the exact original strings", async () => {
    const out = await runAll(benign(), withMeta(VALUES));
    const parsed = JSON.parse(out.diffJson) as DiffReport;
    const added = new Map(parsed.changes.filter((change) => change.area === "meta" && change.change === "added").map((change) => [change.name, change.new]));
    for (const [key, value] of VALUES) expect(added.get(key)).toBe(value);
    const update = JSON.parse(out.updateJson) as { contracts: { diff: DiffReport }[] };
    const viaUpdate = new Map((update.contracts[0]?.diff.changes ?? []).filter((change) => change.area === "meta").map((change) => [change.name, change.new]));
    for (const [key, value] of VALUES) expect(viaUpdate.get(key)).toBe(value);
    expect(out.diffJson).toContain(LABEL.replace(ESC, "\\u001b").replace(cp(0x202e), cp(0x202e)));
  });

  test("the pin keeps the original strings too: the stored meta is the contract's text", () => {
    const stored = snapshotFromWasm(withMeta(VALUES)).meta;
    for (const [key, value] of VALUES) expect(stored.find((entry) => entry.key === key)?.value).toBe(value);
  });
});

describe("a hostile contract: meta keys", () => {
  test("hostile keys are inert and the markdown holds one cell per column in every row", async () => {
    for (const [pinned, live] of [
      [benign(), withMeta(KEYS)],
      [withMeta(KEYS), benign()],
    ] as const) {
      const out = await runAll(pinned, live);
      expectAllSafe(out);
    }
  });

  test("--json keeps the exact original keys", async () => {
    const out = await runAll(benign(), withMeta(KEYS));
    const names = new Set((JSON.parse(out.diffJson) as DiffReport).changes.filter((change) => change.area === "meta").map((change) => change.name));
    for (const [key] of KEYS) expect(names.has(key)).toBe(true);
  });
});

describe("a hostile contract: spec names and host imports", () => {
  const imports = [["@everyone", "<img src=x>"], ["`", "a|b"], [`${ESC}[2J`, `a${cp(0x202e)}b`]] as const;
  const moduleOf = (shift: number, retype: boolean, host: readonly (readonly [string, string])[]): Uint8Array =>
    build({ spec: hostileSpec(shift, retype), meta: [["rsver", "1.94.1"]], imports: host });

  test("added, removed and changed functions, types, errors, events and imports are inert", async () => {
    const out = await runAll(moduleOf(0, false, [["a", "1"]]), moduleOf(5, true, imports));
    expectAllSafe(out);
    const areas = new Set(out.diff.changes.map((change) => change.area));
    for (const area of ["function", "type", "error", "event", "import"] as const) expect(areas.has(area)).toBe(true);
    const kinds = new Set(out.diff.changes.map((change) => change.change.replace(/^(field|case|code)-/, "")));
    for (const kind of ["added", "removed", "retyped", "renumbered"]) expect(kinds.has(kind)).toBe(true);
    const names = JSON.parse(out.diffJson) as DiffReport;
    expect(names.changes.some((change) => SHORT_HOSTILE.includes(change.name))).toBe(true);
  });

  test("the benign direction is safe too", async () => {
    expectAllSafe(await runAll(moduleOf(5, true, imports), moduleOf(0, false, [["a", "1"]])));
  });

  test("the digest of an unchanged interface does not move when only the meta differs", () => {
    const base = snapshotFromWasm(withMeta([["rsver", "1.94.1"]])).digest;
    expect(snapshotFromWasm(withMeta(VALUES)).digest).toBe(base);
    expect(snapshotFromWasm(withMeta(KEYS)).digest).toBe(base);
  });
});

describe("a hostile contract: very long strings", () => {
  test("a 100,000 character value and key are truncated when stored and in every output", async () => {
    const live = withMeta([["long", LONG_TEXT], ["ticks", LONG_BACKTICKS], [LONG_TEXT, "v"], ["a", "b"]]);
    const read = snapshotFromWasm(live);
    expect(read.meta.find((entry) => entry.key === "long")?.value).toBe(clip(LONG_TEXT, 1024));
    expect(read.meta.some((entry) => entry.key === clip(LONG_TEXT, 256))).toBe(true);
    const out = await runAll(benign(), live);
    expectAllSafe(out);
    expect(out.diffMd).toContain("truncated");
    expect(out.diffText).toContain("truncated");
    expect(out.diffMd.length).toBeLessThan(20_000);
    expect(out.updateMd.length).toBeLessThan(30_000);
  });
});

describe("hostile text that is not in the spec or the meta", () => {
  test("a malformed spec echoes its hostile name, which is inert in a reason", async () => {
    const live = build({ spec: [fnEntry("@everyone", [], []), fnEntry("@everyone", [], [])], meta: [] });
    const out = await runAll(benign(), live);
    expect(out.diff.status).toBe("incomplete");
    expect(out.diff.reasons.join(" ")).toContain("@everyone");
    expectAllSafe(out);
    expect(out.diffMd).toContain("`duplicate function \"@everyone\"`");
  });

  test("a hostile RPC error message is inert in check, diff and update", async () => {
    const out = await runAll(benign(), benign(), { failNetwork: new RpcError("network", RPC_MESSAGE) });
    expect(out.check).toContain("the network could not be confirmed");
    expectAllSafe(out);
    expect(out.diffMd).toContain("Reason: the network could not be confirmed (network): ```");
    expect(out.updateMd).toContain("`@everyone");
    expect(out.diffJson).toContain("@everyone <img src=x>");
  });

  test("an RPC error on the code entry read is inert", async () => {
    const out = await runAll(benign(), benign(), { failEntriesCall: new Map([[0, new RpcError("rpc-error", RPC_MESSAGE)]]) });
    expectAllSafe(out);
  });

  test("a hostile external tag in a drift is escaped in check", async () => {
    const owner = syntheticContractId("hostile owner");
    const tag = "@everyone`<b>";
    const ledger = new FakeLedger([entryFor.instance(ID, externalExecutable(owner, tag), 111, 5_000_000)], { latestLedger: 1_000_000 });
    const entry = pin(ID, PINNED, { label: LABEL, reach: { kind: "external", owner, tag: "ok", ownerEntry: { hash: PINNED, lastModifiedLedger: 5 } } });
    const text = formatReport(await checkLockfile(lockfileOf([entry]), ledger));
    expectTerminalSafe(text);
    expect(text).toContain("reach.tag: ok -> @everyone`<b>");
  });

  test("a hostile label, a hostile function name and a hostile closing time are inert in the update report", async () => {
    const out = await runAll(benign(), withMeta([["a", "b"]]));
    expectMarkdownSafe(out.updateMd);
    expect(out.updateMd).toContain("`@everyone`");
    expect(out.updateMd).toContain(".`@everyone`");
    expect(out.updateMd).toContain("closed `` @everyone \\u{1b}[2J `x` ``");
    expectTerminalSafe(out.updateText);
    expect(out.updateText).toContain("\\u{1b}[2J");
  });
});

describe("hostile pending values", () => {
  const rules = parseRules(
    JSON.stringify({
      version: 1,
      rules: [
        {
          name: "hostile-rule",
          keys: [
            { name: "Queued", key: "Queued", type: "u64" },
            { name: "Note", key: "Note", type: "string" },
            { name: "Tag", key: "Tag", type: "symbol" },
          ],
          fires: { key: "Queued", when: "present" },
        },
      ],
    }),
  );
  const note = `@everyone [x](https://example.invalid/p) \`\`\` <b> | ${cp(0x202e)} ${cp(0x200b)} ${cp(0x2028)}`;
  const tag = `@a\`${cp(0x202e)}|`;
  const storage = (): xdr.ScMapEntry[] => [
    stored(variantKey("Queued"), u64Val(5n)),
    stored(variantKey("Note"), xdr.ScVal.scvString(note)),
    stored(variantKey("Tag"), xdr.ScVal.scvSymbol(tag)),
  ];
  const ledger = (): FakeLedger =>
    new FakeLedger([entryFor.instance(ID, wasmExecutable(PINNED), 100, 5_000_000, storage()), entryFor.code(PINNED)], { closeTime: 10, latestLedger: 1_000 });
  const lockfile = lockfileOf([pin(ID, PINNED, { label: LABEL, pending: ["hostile-rule"] })]);

  test("check prints the values escaped, and --json keeps them exact", async () => {
    const report = await checkLockfile(lockfile, ledger(), rules);
    const text = formatReport(report);
    expectTerminalSafe(text);
    expect(text).toContain("values read:");
    expect(text).toContain("\\u{202e}");
    const json = JSON.parse(JSON.stringify(report)) as typeof report;
    expect(json.contracts[0]?.pending?.rules[0]?.values["Note"]).toBe(note);
    expect(json.contracts[0]?.pending?.rules[0]?.values["Tag"]).toBe(tag);
  });

  test("diff --pending over a hostile candidate is inert in text and markdown", async () => {
    const candidateWasm = withMeta(VALUES);
    const candidate = hashOfCode(candidateWasm);
    const candidateStorage = [...storage(), stored(variantKey("Next"), xdr.ScVal.scvBytes(Buffer.from(candidate, "hex")))];
    const pendingRules = parseRules(
      JSON.stringify({
        version: 1,
        rules: [{ name: "hostile-rule", keys: [{ name: "Queued", key: "Queued", type: "u64" }, { name: "Next", key: "Next", type: "hash" }], candidate: "Next", fires: { key: "Queued", when: "present" } }],
      }),
    );
    const fake = new FakeLedger(
      [entryFor.instance(ID, wasmExecutable(PINNED), 100, 5_000_000, candidateStorage), entryFor.code(PINNED), entryFor.codeWithBytes(candidate, candidateWasm)],
      { closeTime: 10, latestLedger: 1_000 },
    );
    const entry = entryOf(benign(), PINNED, { pending: ["hostile-rule"] });
    const outcome = await diffPending(validateLockfile(lockfileOf([entry])), ID, fake, undefined, pendingRules);
    if (outcome.kind !== "report") throw new Error("expected a report");
    expectMarkdownSafe(formatDiffMarkdown(outcome.report));
    expectTerminalSafe(formatDiffText(outcome.report));
    expect(JSON.parse(formatDiffJson(outcome.report))).toMatchObject({ candidateHash: candidate });
  });
});
