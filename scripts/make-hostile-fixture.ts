import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { validateLockfile, serializeLockfile } from "../src/lockfile.ts";
import { NETWORK_PASSPHRASES } from "../src/network.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { entryFor, syntheticContractId, syntheticHash, wasmExecutable } from "../test/support/builders.ts";
import { lockfileOf, pin } from "../test/support/fixtures.ts";
import { benign, build, hostileSpec } from "../test/support/hostile-wasm.ts";
import { CORPUS } from "../test/support/hostile.ts";

/**
 * Writes the SYNTHETIC fixtures for the hostile contract:
 *
 *   bun scripts/make-hostile-fixture.ts
 *
 * `test/fixtures/lockfile/hostile.json` pins a benign module; `test/fixtures/rpc/hostile.json` is a
 * replay of a ledger where the same contract now runs a module whose meta, spec names and host
 * imports are hostile strings (mentions, links, html, backticks, escape sequences, bidirectional
 * controls). No network produced either file: they are built offline from the test builders.
 */

const ID = syntheticContractId("hostile contract");
const PINNED = syntheticHash("hostile pinned");
const LEDGER = 1_000_000;

// A lone surrogate cannot be in a Wasm string, and the label avoids invisible characters so the
// committed file holds none.
const meta: (readonly [string, string])[] = CORPUS.filter((entry) => !entry.name.includes("surrogate")).map((entry, index) => [`k${String(index).padStart(2, "0")}`, entry.text]);
meta.push(["long", "y".repeat(3_000)]);
const live = build({ spec: hostileSpec(5, true), meta, imports: [["@everyone", "<img src=x>"], ["`", "a|b"]] });
// The tool checks that a code entry's bytes hash to the hash they were requested under.
const LIVE = createHash("sha256").update(live).digest("hex");

const pinned = benign();
const read = snapshotFromWasm(pinned);
const lockfile = validateLockfile(
  lockfileOf([pin(ID, PINNED, { label: "@everyone [x](https://example.invalid/p) `a` | \u001b[2J", interface: { digest: read.digest, snapshot: read.snapshot }, meta: read.meta, imports: read.imports })]),
);
writeFileSync(new URL("../test/fixtures/lockfile/hostile.json", import.meta.url), serializeLockfile(lockfile));

const entries = [entryFor.instance(ID, wasmExecutable(LIVE), 111, 5_000_000), entryFor.codeWithBytes(LIVE, live, 90)];
const exchange = (method: string, params: unknown, result: unknown): unknown => ({
  request: { method, ...(params === undefined ? {} : { params }) },
  response: { jsonrpc: "2.0", result },
});
const replay = {
  recordedAt: null,
  endpoint: null,
  synthetic: true,
  note: "SYNTHETIC. A contract whose live code carries hostile strings in its meta, spec names and host imports. Built offline by scripts/make-hostile-fixture.ts; see test/fixtures/README.md.",
  elided: [],
  exchanges: [
    exchange("getNetwork", undefined, { passphrase: NETWORK_PASSPHRASES.mainnet, protocolVersion: 30 }),
    exchange("getLatestLedger", undefined, { id: "00", protocolVersion: 30, sequence: LEDGER, closeTime: "1795759652" }),
    exchange("getHealth", undefined, { status: "healthy", latestLedger: LEDGER, oldestLedger: LEDGER - 100_000, ledgerRetentionWindow: 100_000 }),
    exchange("getLedgerEntries", { keys: entries.map((entry) => entry.key) }, { entries, latestLedger: LEDGER }),
  ],
};
writeFileSync(new URL("../test/fixtures/rpc/hostile.json", import.meta.url), `${JSON.stringify(replay, null, 1)}\n`);
