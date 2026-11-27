import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in RPC provider for tests and the offline CI run. It answers from recorded fixtures:
 * getNetwork, getLatestLedger and getHealth as recorded, getLedgerEntries from the pool of every
 * entry in every recorded getLedgerEntries response (a key not in the pool is simply absent),
 * getEvents from the pool of recorded events (filtered by contract and start, paged by cursor, and
 * refusing a start before the recorded oldest ledger like a real node) and getTransaction from the
 * pool of recorded transactions (an unknown hash is NOT_FOUND). It listens
 * on loopback only and makes no outgoing request. Written to run unchanged under Node, which
 * strips types, so it uses no TypeScript-only syntax and imports nothing from the package.
 */

interface PoolEntry {
  key: string;
}

interface PoolEvent {
  id: string;
  ledger: number;
  contractId: string;
}

interface EventsParams {
  startLedger?: number;
  filters?: { contractIds?: string[] }[];
  pagination?: { limit?: number; cursor?: string };
}

interface Exchange {
  request: { method: string };
  response: { result: Record<string, unknown> };
}

export interface ReplayServer {
  readonly url: string;
  readonly close: () => Promise<void>;
}

export async function startReplayServer(fixtureFiles: readonly string[]): Promise<ReplayServer> {
  const pool = new Map<string, PoolEntry>();
  let network: Record<string, unknown> = {};
  let latest: Record<string, unknown> = {};
  let latestLedger = 0;
  let health: Record<string, unknown> | undefined;
  const events = new Map<string, PoolEvent>();
  const transactions = new Map<string, Record<string, unknown>>();
  for (const file of fixtureFiles) {
    const fixture = JSON.parse(readFileSync(file, "utf8")) as { exchanges: Exchange[] };
    for (const { request, response } of fixture.exchanges) {
      if (request.method === "getNetwork") network = response.result;
      if (request.method === "getLatestLedger") latest = response.result;
      if (request.method === "getHealth") health = response.result;
      if (request.method === "getEvents") {
        for (const event of (response.result["events"] as PoolEvent[] | null) ?? []) events.set(event.id, event);
      }
      if (request.method === "getTransaction" && typeof response.result["txHash"] === "string") {
        transactions.set(response.result["txHash"], response.result);
      }
      if (request.method === "getLedgerEntries") {
        latestLedger = Math.max(latestLedger, Number(response.result["latestLedger"]));
        for (const entry of (response.result["entries"] as PoolEntry[] | null) ?? []) pool.set(entry.key, entry);
      }
    }
  }
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: number;
        method: string;
        params?: { keys: string[]; hash?: string } & EventsParams;
      };
      let result: Record<string, unknown> | undefined;
      let refusal: string | undefined;
      if (body.method === "getNetwork") result = network;
      else if (body.method === "getLatestLedger") result = latest;
      else if (body.method === "getHealth") result = health;
      else if (body.method === "getTransaction") {
        result = transactions.get(body.params?.hash ?? "") ?? { status: "NOT_FOUND", latestLedger };
      } else if (body.method === "getEvents") {
        const params: EventsParams = body.params ?? {};
        const tip = Number(health?.["latestLedger"] ?? latestLedger);
        const oldest = Number(health?.["oldestLedger"] ?? 0);
        const contract = params.filters?.[0]?.contractIds?.[0];
        const cursor = params.pagination?.cursor;
        const limit = params.pagination?.limit ?? 100;
        if (cursor === undefined && (params.startLedger === undefined || params.startLedger < oldest)) {
          refusal = "startLedger must be within the retained range";
        } else {
          const matching = [...events.values()]
            .filter((event) => event.contractId === contract && (cursor === undefined ? event.ledger >= Number(params.startLedger) : event.id > cursor))
            .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
          const page = matching.slice(0, limit);
          const last = page[page.length - 1];
          const tipCursor = String((BigInt(tip + 1) << 32n) - 1n).padStart(19, "0") + "-4294967295";
          result = { events: page, cursor: matching.length > page.length && last !== undefined ? last.id : tipCursor, latestLedger: tip };
        }
      } else if (body.method === "getLedgerEntries") {
        const entries = (body.params?.keys ?? []).flatMap((key) => {
          const found = pool.get(key);
          return found === undefined ? [] : [found];
        });
        result = { entries, latestLedger };
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          result === undefined
            ? { jsonrpc: "2.0", id: body.id, error: { code: refusal === undefined ? -32601 : -32602, message: refusal ?? "method not found" } }
            : { jsonrpc: "2.0", id: body.id, result },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${String(port)}`,
    close: () => new Promise<void>((resolve) => server.close(() => {
        resolve();
      })),
  };
}
