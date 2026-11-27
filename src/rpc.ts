import { isRecord, type JsonValue } from "./json.ts";

/** The most keys one `getLedgerEntries` call may carry. */
export const MAX_KEYS_PER_CALL = 200;

/**
 * Why the provider gave no usable answer. Every one of these means "could not tell", never "the
 * ledger says no": the caller reports the affected contracts as incomplete.
 *
 * - `timeout`: no response within the per-request timeout.
 * - `network`: the connection failed (also after the one retry).
 * - `rate-limited`: HTTP 429 after the one retry, or a `Retry-After` longer than the bound.
 * - `server-error`: HTTP 5xx.
 * - `http-error`: any other non-2xx status (bad key, wrong path).
 * - `malformed`: not JSON, not a JSON-RPC response, or a result of the wrong shape.
 * - `rpc-error`: a JSON-RPC error object instead of a result.
 */
export type RpcFailureKind =
  | "timeout"
  | "network"
  | "rate-limited"
  | "server-error"
  | "http-error"
  | "malformed"
  | "rpc-error";

/**
 * The provider did not answer in a way that can be read. An answer that says "no such entry" is
 * not an error: it is returned as data (an absent entry) and is the finding.
 */
export class RpcError extends Error {
  readonly kind: RpcFailureKind;

  constructor(kind: RpcFailureKind, message: string) {
    super(message);
    this.name = "RpcError";
    this.kind = kind;
  }
}

export interface NetworkInfo {
  readonly passphrase: string;
}

export interface LatestLedger {
  readonly sequence: number;
}

/** One ledger entry as the provider returned it, before any XDR decoding. */
export interface RawLedgerEntry {
  /** The ledger key, base64 XDR, as returned by the provider. */
  readonly key: string;
  /** The ledger entry data, base64 XDR. */
  readonly xdr: string;
  readonly lastModifiedLedgerSeq: number;
  /** Absent for entries without a TTL. */
  readonly liveUntilLedgerSeq?: number;
}

export interface LedgerEntriesResult {
  /** The latest ledger the provider had when it answered. */
  readonly latestLedger: number;
  readonly entries: readonly RawLedgerEntry[];
}

/** The read-only RPC surface. Tests inject a fake; production uses `createRpcTransport`. */
export interface RpcTransport {
  getNetwork(): Promise<NetworkInfo>;
  getLatestLedger(): Promise<LatestLedger>;
  /** At most `MAX_KEYS_PER_CALL` base64 ledger keys; use `readLedgerEntries` for more. */
  getLedgerEntries(keys: readonly string[]): Promise<LedgerEntriesResult>;
}

/** The part of `fetch` the transport uses, so tests and the recorder can wrap it. */
export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export interface TransportOptions {
  readonly url: string;
  /** Extra request headers, for providers that need an API key. Never logged. */
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  readonly fetch?: FetchLike;
  /** Injected so tests do not wait. */
  readonly sleep?: (ms: number) => Promise<void>;
  /** Reads the clock, for `Retry-After` given as a date. */
  readonly now?: () => number;
}

export const DEFAULT_TIMEOUT_MS = 10_000;
/** The longest `Retry-After` the single retry will wait for. A longer one is not retried. */
export const MAX_RETRY_AFTER_MS = 10_000;
/** The wait before the retry when the provider names none. */
export const DEFAULT_RETRY_WAIT_MS = 1_000;

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** `Retry-After` as milliseconds from now: delta-seconds or an HTTP date. Undefined when unusable. */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const text = header.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const date = Date.parse(text);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

function isLedgerNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function parseEntry(value: unknown): RawLedgerEntry {
  if (!isRecord(value)) throw new RpcError("malformed", "a ledger entry is not an object");
  const { key, xdr, lastModifiedLedgerSeq, liveUntilLedgerSeq } = value;
  if (typeof key !== "string" || typeof xdr !== "string" || !isLedgerNumber(lastModifiedLedgerSeq)) {
    throw new RpcError("malformed", "a ledger entry lacks key, xdr or lastModifiedLedgerSeq");
  }
  if (liveUntilLedgerSeq === undefined) return { key, xdr, lastModifiedLedgerSeq };
  if (!isLedgerNumber(liveUntilLedgerSeq)) {
    throw new RpcError("malformed", "a ledger entry has a bad liveUntilLedgerSeq");
  }
  return { key, xdr, lastModifiedLedgerSeq, liveUntilLedgerSeq };
}

function parseLedgerEntries(result: Record<string, unknown>): LedgerEntriesResult {
  const { latestLedger, entries } = result;
  if (!isLedgerNumber(latestLedger)) {
    throw new RpcError("malformed", "getLedgerEntries: latestLedger is missing or not a number");
  }
  // The provider sends null, not [], when none of the keys exist.
  if (entries === null || entries === undefined) return { latestLedger, entries: [] };
  if (!Array.isArray(entries)) throw new RpcError("malformed", "getLedgerEntries: entries is not a list");
  return { latestLedger, entries: entries.map(parseEntry) };
}

/** A JSON-RPC over fetch implementation. One retry on 429 or a connection failure, nothing else. */
export function createRpcTransport(options: TransportOptions): RpcTransport {
  const doFetch = options.fetch ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let nextId = 1;

  async function attempt(method: string, body: string): Promise<Response> {
    try {
      return await doFetch(options.url, {
        method: "POST",
        headers: { ...options.headers, "content-type": "application/json", accept: "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
        throw new RpcError("timeout", `${method}: no response within ${String(timeoutMs)} ms`);
      }
      throw new RpcError("network", `${method}: the request failed`);
    }
  }

  async function call(method: string, params?: Record<string, JsonValue>): Promise<Record<string, unknown>> {
    const id = nextId++;
    const body = JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });
    let response: Response;
    try {
      response = await attempt(method, body);
    } catch (error) {
      if (!(error instanceof RpcError) || error.kind !== "network") throw error;
      await sleep(DEFAULT_RETRY_WAIT_MS);
      response = await attempt(method, body);
    }
    if (response.status === 429) {
      const wait = parseRetryAfter(response.headers.get("retry-after"), now()) ?? DEFAULT_RETRY_WAIT_MS;
      if (wait > MAX_RETRY_AFTER_MS) {
        throw new RpcError("rate-limited", `${method}: rate limited, retry-after exceeds ${String(MAX_RETRY_AFTER_MS)} ms`);
      }
      await sleep(wait);
      response = await attempt(method, body);
      if (response.status === 429) throw new RpcError("rate-limited", `${method}: rate limited after one retry`);
    }
    if (response.status >= 500) throw new RpcError("server-error", `${method}: HTTP ${String(response.status)}`);
    if (!response.ok) throw new RpcError("http-error", `${method}: HTTP ${String(response.status)}`);
    let parsed: unknown;
    try {
      parsed = JSON.parse(await response.text());
    } catch {
      throw new RpcError("malformed", `${method}: the response is not JSON`);
    }
    if (!isRecord(parsed) || parsed["jsonrpc"] !== "2.0" || parsed["id"] !== id) {
      throw new RpcError("malformed", `${method}: the response is not a matching JSON-RPC response`);
    }
    if (parsed["error"] !== undefined) {
      const detail = parsed["error"];
      const message = isRecord(detail) && typeof detail["message"] === "string" ? detail["message"] : "unknown error";
      throw new RpcError("rpc-error", `${method}: ${message}`);
    }
    const result = parsed["result"];
    if (!isRecord(result)) throw new RpcError("malformed", `${method}: the response has no result object`);
    return result;
  }

  return {
    async getNetwork() {
      const result = await call("getNetwork");
      if (typeof result["passphrase"] !== "string") {
        throw new RpcError("malformed", "getNetwork: passphrase is missing");
      }
      return { passphrase: result["passphrase"] };
    },
    async getLatestLedger() {
      const result = await call("getLatestLedger");
      const sequence = result["sequence"];
      if (!isLedgerNumber(sequence)) throw new RpcError("malformed", "getLatestLedger: sequence is missing");
      return { sequence };
    },
    async getLedgerEntries(keys) {
      if (keys.length > MAX_KEYS_PER_CALL) {
        throw new RangeError(`getLedgerEntries takes at most ${String(MAX_KEYS_PER_CALL)} keys`);
      }
      return parseLedgerEntries(await call("getLedgerEntries", { keys: [...keys] }));
    },
  };
}

/** One answered chunk of a batched read. */
export interface BatchOutcome {
  readonly keys: readonly string[];
  readonly result: LedgerEntriesResult | RpcError;
}

/**
 * Reads any number of keys with ceil(n / 200) calls, in order. A failed call does not abort the
 * rest: its keys carry the error, so the caller can report only the affected contracts.
 */
export async function readLedgerEntries(
  transport: RpcTransport,
  keys: readonly string[],
): Promise<BatchOutcome[]> {
  const outcomes: BatchOutcome[] = [];
  for (let start = 0; start < keys.length; start += MAX_KEYS_PER_CALL) {
    const chunk = keys.slice(start, start + MAX_KEYS_PER_CALL);
    try {
      outcomes.push({ keys: chunk, result: await transport.getLedgerEntries(chunk) });
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      outcomes.push({ keys: chunk, result: error });
    }
  }
  return outcomes;
}
