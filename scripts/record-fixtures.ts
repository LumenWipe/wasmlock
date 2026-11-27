import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { xdr } from "@stellar/stellar-sdk/base";
import { codeKey, instanceKey, tagKey } from "../src/ledger.ts";
import { createRpcTransport, type FetchLike } from "../src/rpc.ts";
import { entryFor, externalExecutable, syntheticContractId, syntheticHash } from "../test/support/builders.ts";

/**
 * Records fixtures. Opt-in, never run in CI.
 *
 *   bun scripts/record-fixtures.ts             real JSON-RPC pairs from public mainnet (read-only)
 *   bun scripts/record-fixtures.ts --synthetic offline: builds the CAP-85 external reference fixture
 *
 * The recorder only calls getNetwork, getLatestLedger and getLedgerEntries.
 */

const ENDPOINT = "https://mainnet.sorobanrpc.com";
const PACE_MS = 400;
const OUT_DIR = new URL("../test/fixtures/rpc/", import.meta.url);

const AQUARIUS_ROUTER = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";
const SOROSWAP_AGGREGATOR = "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4";
const USDC_SAC = "CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75";
const ROUTER_HASH_NOW = "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107";
const ROUTER_HASH_BEFORE = "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3";
const AGGREGATOR_HASH_NOW = "72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f";

interface Exchange {
  request: { method: string; params?: unknown };
  response: { jsonrpc: "2.0"; result: Record<string, unknown> };
}

type Elision =
  | { key: string; what: "contractCode.code"; originalBytes: number; sha256: string }
  | { method: "getLatestLedger"; what: "dropped fields"; fields: string[] };

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Strips the wasm bytes from code entries: a check reads the hash, and the bytes are large. */
function elideCode(result: Record<string, unknown>, elisions: Elision[]): void {
  const entries = result["entries"];
  if (!Array.isArray(entries)) return;
  for (const entry of entries as Record<string, unknown>[]) {
    const data = xdr.LedgerEntryData.fromXdr(String(entry["xdr"]), "base64");
    if (data.type !== "contractCode") continue;
    const code = data.contractCode.code;
    elisions.push({
      key: String(entry["key"]),
      what: "contractCode.code",
      originalBytes: code.length,
      sha256: createHash("sha256").update(code).digest("hex"),
    });
    entry["xdr"] = xdr.LedgerEntryData.contractCode(
      new xdr.ContractCodeEntry({ ext: data.contractCode.ext, hash: data.contractCode.hash.toBytes(), code: new Uint8Array() }),
    ).toXdr("base64");
  }
}

/** getLatestLedger carries the whole ledger header and meta (megabytes); a check reads only the sequence. */
function dropLedgerHeader(result: Record<string, unknown>, elisions: Elision[]): void {
  const fields = ["headerXdr", "metadataXdr"].filter((field) => field in result);
  for (const field of fields) Reflect.deleteProperty(result, field);
  elisions.push({ method: "getLatestLedger", what: "dropped fields", fields });
}

function write(name: string, body: unknown): void {
  mkdirSync(OUT_DIR, { recursive: true });
  const text = `${JSON.stringify(body, null, 1)}\n`;
  writeFileSync(new URL(name, OUT_DIR), text);
  console.log(`${name}: ${String(text.length)} bytes`);
}

async function recordMainnet(): Promise<void> {
  const exchanges: Exchange[] = [];
  const elisions: Elision[] = [];
  const recordingFetch: FetchLike = async (input, init) => {
    await sleep(PACE_MS);
    const response = await fetch(input, init);
    const request = JSON.parse(typeof init.body === "string" ? init.body : "") as { method: string; params?: unknown };
    const body = JSON.parse(await response.clone().text()) as { jsonrpc: "2.0"; result: Record<string, unknown> };
    elideCode(body.result, elisions);
    if (request.method === "getLatestLedger") dropLedgerHeader(body.result, elisions);
    exchanges.push({ request: { method: request.method, ...(request.params === undefined ? {} : { params: request.params }) }, response: { jsonrpc: "2.0", result: body.result } });
    return response;
  };
  const rpc = createRpcTransport({ url: ENDPOINT, fetch: recordingFetch, timeoutMs: 20_000 });
  await rpc.getNetwork();
  await rpc.getLatestLedger();
  // The contracts and the code entries they name now and before, in one call like a check does.
  await rpc.getLedgerEntries([
    instanceKey(AQUARIUS_ROUTER),
    instanceKey(SOROSWAP_AGGREGATOR),
    instanceKey(USDC_SAC),
    codeKey(ROUTER_HASH_NOW),
    codeKey(ROUTER_HASH_BEFORE),
    codeKey(AGGREGATOR_HASH_NOW),
  ]);
  // A contract id that holds nothing: a real "no such entry" answer.
  await rpc.getLedgerEntries([instanceKey(syntheticContractId("absent contract"))]);
  write("mainnet.json", {
    recordedAt: new Date().toISOString().slice(0, 10),
    endpoint: ENDPOINT,
    synthetic: false,
    note: "Real JSON-RPC pairs. Wasm bytes of code entries are elided (see elided).",
    elided: elisions,
    exchanges,
  });
}

function buildSynthetic(): void {
  const consumer = syntheticContractId("external consumer");
  const owner = syntheticContractId("external owner");
  const tag = "synthetic-tag";
  const hash = syntheticHash("owner tag");
  const entries = [
    entryFor.instance(consumer, externalExecutable(owner, tag), 64_950_000, 70_000_000),
    entryFor.tag(owner, tag, hash, 65_000_000, 70_000_000),
    entryFor.code(hash, 64_900_000, 70_000_000),
  ];
  const keys = [instanceKey(consumer), tagKey(owner, tag), codeKey(hash)];
  write("synthetic-external.json", {
    recordedAt: null,
    endpoint: null,
    synthetic: true,
    note: "SYNTHETIC. Built offline with the SDK XDR types; no network produced this. A CAP-85 external reference had no live mainnet example when this was written.",
    synthetic_ids: { consumer, owner, tag, hash },
    elided: [],
    exchanges: [
      {
        request: { method: "getLedgerEntries", params: { keys } },
        response: { jsonrpc: "2.0", result: { entries, latestLedger: 65_100_000 } },
      },
    ],
  });
}

if (process.argv.includes("--synthetic")) buildSynthetic();
else await recordMainnet();
