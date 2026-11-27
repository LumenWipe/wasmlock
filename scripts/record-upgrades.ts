import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRpcTransport, type FetchLike } from "../src/rpc.ts";
import { decodeTransaction, readAuthorizers, scanUpgradeEvents } from "../src/upgrade.ts";

/**
 * Records the upgrade fixtures. Opt-in, never run in CI, read-only: it calls getHealth, getEvents,
 * getTransaction and getLedgerEntries and nothing else.
 *
 *   bun scripts/record-upgrades.ts [--out <dir>]
 *
 * It scans the retained window for the upgrade events of the two contracts below, reads the
 * transaction of the last one and the accounts that authorized it, and writes
 * `upgrade-events.json` in the format of the other rpc fixtures. The public provider retains about
 * 7 days, so this only reproduces the committed file while those two upgrades are still retained
 * (the Aquarius router at ledger 65663788, the Soroswap aggregator at ledger 65628395). After that,
 * pick two contracts that were upgraded recently and change the constants.
 *
 * Elided to keep the file small, and listed under `elided`: event pages without an event, and in
 * each transaction the result meta, the diagnostic events and the event lists, which this tool does
 * not decode.
 */

const ENDPOINT = "https://mainnet.sorobanrpc.com";
const PACE_MS = 400;
const CONTRACTS = [
  "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK",
  "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4",
] as const;

interface Exchange {
  request: { method: string; params?: unknown };
  response: { jsonrpc: "2.0"; result: Record<string, unknown> };
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const outDir = process.argv.includes("--out") ? (process.argv[process.argv.indexOf("--out") + 1] ?? ".") : new URL("../test/fixtures/rpc/", import.meta.url).pathname;

const exchanges: Exchange[] = [];
const elided: Record<string, unknown>[] = [];
/** The public provider now and then resets a connection; the recorder tries each call up to three times. */
async function patientFetch(input: string, init: RequestInit): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fetch(input, init);
    } catch (error) {
      if (attempt === 3) throw error;
      await sleep(1_000 * attempt);
    }
  }
}

const recordingFetch: FetchLike = async (input, init) => {
  await sleep(PACE_MS);
  const response = await patientFetch(input, init);
  const request = JSON.parse(typeof init.body === "string" ? init.body : "") as { method: string; params?: unknown };
  const body = JSON.parse(await response.clone().text()) as { jsonrpc: "2.0"; result: Record<string, unknown> };
  const result = body.result;
  if (request.method === "getEvents" && Array.isArray(result["events"]) && result["events"].length === 0) {
    elided.push({ method: "getEvents", what: "page without an event", cursor: result["cursor"] });
    return response;
  }
  if (request.method === "getTransaction") {
    const dropped = ["resultMetaXdr", "diagnosticEventsXdr", "events"].filter((field) => field in result);
    for (const field of dropped) Reflect.deleteProperty(result, field);
    elided.push({ method: "getTransaction", txHash: result["txHash"], dropped });
  }
  exchanges.push({ request: { method: request.method, ...(request.params === undefined ? {} : { params: request.params }) }, response: { jsonrpc: "2.0", result } });
  return response;
};

const transport = createRpcTransport({ url: ENDPOINT, fetch: recordingFetch, timeoutMs: 20_000 });
for (const contractId of CONTRACTS) {
  const { events } = await scanUpgradeEvents(transport, contractId);
  const last = events[events.length - 1];
  if (last === undefined) throw new Error(`no upgrade event retained for ${contractId}: pick a contract upgraded in the last few days`);
  const info = decodeTransaction(await transport.getTransaction(last.txHash), last, "mainnet");
  if (info.status !== "found") throw new Error(`the transaction of ${contractId} could not be read: ${info.reason}`);
  await readAuthorizers(transport, info);
}

mkdirSync(outDir, { recursive: true });
const text = `${JSON.stringify(
  {
    recordedAt: new Date().toISOString().slice(0, 10),
    endpoint: ENDPOINT,
    synthetic: false,
    note: "Real JSON-RPC pairs from public mainnet: the executable_update events of two contracts, the transactions that carry them, and the source accounts of those transactions. The account entries were read on the recording date, not at the upgrade ledger.",
    elided,
    exchanges,
  },
  null,
  1,
)}\n`;
writeFileSync(join(outDir, "upgrade-events.json"), text);
console.log(`upgrade-events.json: ${String(text.length)} bytes, ${String(exchanges.length)} exchanges`);
