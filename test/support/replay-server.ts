import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A stand-in RPC provider for tests and the offline CI run. It answers from recorded fixtures:
 * getNetwork and getLatestLedger as recorded, getLedgerEntries from the pool of every entry in
 * every recorded getLedgerEntries response (a key not in the pool is simply absent). It listens
 * on loopback only and makes no outgoing request. Written to run unchanged under Node, which
 * strips types, so it uses no TypeScript-only syntax and imports nothing from the package.
 */

interface PoolEntry {
  key: string;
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
  for (const file of fixtureFiles) {
    const fixture = JSON.parse(readFileSync(file, "utf8")) as { exchanges: Exchange[] };
    for (const { request, response } of fixture.exchanges) {
      if (request.method === "getNetwork") network = response.result;
      if (request.method === "getLatestLedger") latest = response.result;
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
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params?: { keys: string[] } };
      let result: Record<string, unknown> | undefined;
      if (body.method === "getNetwork") result = network;
      else if (body.method === "getLatestLedger") result = latest;
      else if (body.method === "getLedgerEntries") {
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
            ? { jsonrpc: "2.0", id: body.id, error: { code: -32601, message: "method not found" } }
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
