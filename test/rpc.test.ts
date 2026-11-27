import { describe, expect, test } from "bun:test";
import {
  createRpcTransport,
  MAX_KEYS_PER_CALL,
  MAX_RETRY_AFTER_MS,
  parseRetryAfter,
  readLedgerEntries,
  RpcError,
  type FetchLike,
  type RpcFailureKind,
} from "../src/rpc.ts";
import { FakeLedger } from "./support/fake.ts";

type Step = Response | Error;

interface Scripted {
  readonly fetch: FetchLike;
  readonly requests: { url: string; headers: Record<string, string>; body: unknown }[];
  readonly sleeps: number[];
  readonly sleep: (ms: number) => Promise<void>;
}

function scripted(steps: Step[]): Scripted {
  const requests: Scripted["requests"] = [];
  const sleeps: number[] = [];
  const queue = [...steps];
  const fetchImpl: FetchLike = (url, init) => {
    requests.push({ url, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) });
    const step = queue.shift();
    if (step === undefined) return Promise.reject(new Error("unexpected extra request"));
    return step instanceof Error ? Promise.reject(step) : Promise.resolve(step);
  };
  return { fetch: fetchImpl, requests, sleeps, sleep: (ms) => (sleeps.push(ms), Promise.resolve()) };
}

const json = (result: unknown, id = 1): Response =>
  new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
const networkOk = (id = 1): Response => json({ passphrase: "P", protocolVersion: 30 }, id);
const status = (code: number, headers: Record<string, string> = {}): Response => new Response("", { status: code, headers });

function transportOf(s: Scripted, timeoutMs = 50): ReturnType<typeof createRpcTransport> {
  return createRpcTransport({ url: "https://rpc.example", fetch: s.fetch, sleep: s.sleep, timeoutMs, now: () => 1_000_000 });
}

async function failureOf(promise: Promise<unknown>): Promise<RpcFailureKind> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RpcError) return error.kind;
    throw error;
  }
  throw new Error("expected an RpcError");
}

describe("answers", () => {
  test("getNetwork and getLatestLedger return the fields", async () => {
    const s = scripted([networkOk(1), json({ sequence: 77, id: "x" }, 2)]);
    const t = transportOf(s);
    expect(await t.getNetwork()).toEqual({ passphrase: "P" });
    expect(await t.getLatestLedger()).toEqual({ sequence: 77 });
    expect((s.requests[0]?.body as { method: string }).method).toBe("getNetwork");
  });

  test("getLedgerEntries sends the keys and parses entries, null meaning none", async () => {
    const entry = { key: "k", xdr: "x", lastModifiedLedgerSeq: 5, liveUntilLedgerSeq: 9 };
    const s = scripted([json({ entries: [entry], latestLedger: 10 }), json({ entries: null, latestLedger: 11 }, 2)]);
    const t = transportOf(s);
    expect(await t.getLedgerEntries(["k"])).toEqual({ latestLedger: 10, entries: [entry] });
    expect(await t.getLedgerEntries(["z"])).toEqual({ latestLedger: 11, entries: [] });
    expect((s.requests[0]?.body as { params: unknown }).params).toEqual({ keys: ["k"] });
  });

  test("headers are sent, and the endpoint is the one given", async () => {
    const s = scripted([networkOk()]);
    const t = createRpcTransport({ url: "https://rpc.example/path", headers: { "x-api-key": "k" }, fetch: s.fetch });
    await t.getNetwork();
    expect(s.requests[0]?.url).toBe("https://rpc.example/path");
    expect(s.requests[0]?.headers["x-api-key"]).toBe("k");
    expect(s.requests[0]?.headers["content-type"]).toBe("application/json");
  });

  test("a redirect is never followed, so request headers cannot leave the endpoint", async () => {
    const inits: RequestInit[] = [];
    const fetchImpl: FetchLike = (_url, init) => {
      inits.push(init);
      return Promise.resolve(networkOk());
    };
    const t = createRpcTransport({ url: "https://rpc.example", headers: { "x-api-key": "k" }, fetch: fetchImpl });
    await t.getNetwork();
    expect(inits[0]?.redirect).toBe("error");
  });

  test("more than 200 keys in one call is refused by the transport", () => {
    const t = transportOf(scripted([]));
    expect(() => t.getLedgerEntries(Array.from({ length: MAX_KEYS_PER_CALL + 1 }, String))).toThrow(RangeError);
  });
});

describe("retry", () => {
  test("a 429 is retried once, waiting Retry-After seconds", async () => {
    const s = scripted([status(429, { "retry-after": "3" }), networkOk()]);
    expect(await transportOf(s).getNetwork()).toEqual({ passphrase: "P" });
    expect(s.requests).toHaveLength(2);
    expect(s.sleeps).toEqual([3000]);
  });

  test("Retry-After as an HTTP date is honored", async () => {
    const date = new Date(1_000_000 + 4000).toUTCString();
    const s = scripted([status(429, { "retry-after": date }), networkOk()]);
    await transportOf(s).getNetwork();
    expect(s.sleeps[0]).toBeGreaterThan(2000);
    expect(s.sleeps[0]).toBeLessThanOrEqual(4000);
  });

  test("a 429 without Retry-After waits the default and retries", async () => {
    const s = scripted([status(429), networkOk()]);
    await transportOf(s).getNetwork();
    expect(s.sleeps).toEqual([1000]);
  });

  test("a 429 after the retry is rate-limited, and there is no second retry", async () => {
    const s = scripted([status(429), status(429), networkOk()]);
    expect(await failureOf(transportOf(s).getNetwork())).toBe("rate-limited");
    expect(s.requests).toHaveLength(2);
  });

  test("a Retry-After above the bound is not waited for and not retried", async () => {
    const s = scripted([status(429, { "retry-after": String(MAX_RETRY_AFTER_MS / 1000 + 1) }), networkOk()]);
    expect(await failureOf(transportOf(s).getNetwork())).toBe("rate-limited");
    expect(s.requests).toHaveLength(1);
    expect(s.sleeps).toEqual([]);
  });

  test("a Retry-After exactly at the bound is honored", async () => {
    const s = scripted([status(429, { "retry-after": String(MAX_RETRY_AFTER_MS / 1000) }), networkOk()]);
    await transportOf(s).getNetwork();
    expect(s.sleeps).toEqual([MAX_RETRY_AFTER_MS]);
  });

  test("a connection failure is retried once, then reported as network", async () => {
    const ok = scripted([new TypeError("fetch failed"), networkOk()]);
    expect(await transportOf(ok).getNetwork()).toEqual({ passphrase: "P" });
    const bad = scripted([new TypeError("fetch failed"), new TypeError("fetch failed"), networkOk()]);
    expect(await failureOf(transportOf(bad).getNetwork())).toBe("network");
    expect(bad.requests).toHaveLength(2);
  });

  test("a 5xx, another 4xx and a timeout are not retried", async () => {
    for (const [step, kind] of [
      [status(503), "server-error"],
      [status(500), "server-error"],
      [status(401), "http-error"],
      [Object.assign(new Error("t"), { name: "TimeoutError" }), "timeout"],
    ] as const) {
      const s = scripted([step, networkOk()]);
      expect(await failureOf(transportOf(s).getNetwork())).toBe(kind);
      expect(s.requests).toHaveLength(1);
    }
  });

  test("parseRetryAfter", () => {
    expect(parseRetryAfter(null, 0)).toBeUndefined();
    expect(parseRetryAfter("2", 0)).toBe(2000);
    expect(parseRetryAfter("garbage", 0)).toBeUndefined();
    expect(parseRetryAfter(new Date(500).toUTCString(), 10_000)).toBe(0);
  });
});

describe("timeout", () => {
  test("a hung request is aborted by the real timeout", async () => {
    const hang: FetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => {
          reject(init.signal?.reason as Error);
        });
      });
    const t = createRpcTransport({ url: "https://rpc.example", fetch: hang, timeoutMs: 20 });
    expect(await failureOf(t.getNetwork())).toBe("timeout");
  });
});

describe("malformed answers", () => {
  const cases: readonly [string, Response, RpcFailureKind][] = [
    ["not JSON", new Response("<html>", { status: 200 }), "malformed"],
    ["not JSON-RPC", new Response(JSON.stringify({ hello: 1 }), { status: 200 }), "malformed"],
    ["wrong id", json({ passphrase: "P" }, 99), "malformed"],
    ["no result", new Response(JSON.stringify({ jsonrpc: "2.0", id: 1 }), { status: 200 }), "malformed"],
    ["result of the wrong shape", json({ nope: true }), "malformed"],
    ["a JSON-RPC error", new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -1, message: "bad" } }), { status: 200 }), "rpc-error"],
  ];
  for (const [name, response, kind] of cases) {
    test(name, async () => {
      expect(await failureOf(transportOf(scripted([response])).getNetwork())).toBe(kind);
    });
  }

  test("a ledger entry of the wrong shape", async () => {
    const t = transportOf(scripted([json({ latestLedger: 1, entries: [{ key: "k" }] })]));
    expect(await failureOf(t.getLedgerEntries(["k"]))).toBe("malformed");
    const t2 = transportOf(scripted([json({ entries: [] })]));
    expect(await failureOf(t2.getLedgerEntries(["k"]))).toBe("malformed");
  });
});

describe("readLedgerEntries", () => {
  const keys = (n: number): string[] => Array.from({ length: n }, (_, i) => `key-${String(i)}`);

  for (const [n, calls] of [
    [0, 0],
    [1, 1],
    [200, 1],
    [201, 2],
    [400, 2],
    [401, 3],
  ] as const) {
    test(`${String(n)} keys take ${String(calls)} call(s)`, async () => {
      const ledger = new FakeLedger([]);
      const outcomes = await readLedgerEntries(ledger, keys(n));
      expect(ledger.calls).toHaveLength(calls);
      expect(ledger.calls.every((call) => call.length <= MAX_KEYS_PER_CALL)).toBe(true);
      expect(outcomes.flatMap((o) => o.keys)).toEqual(keys(n));
    });
  }

  test("a failed chunk carries its error and the others still answer", async () => {
    const ledger = new FakeLedger([], { failEntriesCall: new Map([[0, new RpcError("server-error", "boom")]]) });
    const outcomes = await readLedgerEntries(ledger, keys(250));
    expect(outcomes[0]?.result).toBeInstanceOf(RpcError);
    expect(outcomes[1]?.result).not.toBeInstanceOf(RpcError);
  });
});
