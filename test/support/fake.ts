import type {
  EventsPage,
  EventsQuery,
  Health,
  LedgerEntriesResult,
  LatestLedger,
  NetworkInfo,
  RawEvent,
  RawLedgerEntry,
  RawTransaction,
  RpcTransport,
} from "../../src/rpc.ts";
import { RpcError } from "../../src/rpc.ts";
import { NETWORK_PASSPHRASES } from "../../src/network.ts";

export interface FakeOptions {
  readonly passphrase?: string;
  readonly latestLedger?: number;
  /** The close time getLatestLedger reports, in unix seconds. Left out, the fake reports none. */
  readonly closeTime?: number;
  /** Fails getLatestLedger with this. */
  readonly failLatestLedger?: RpcError;
  /** The oldest ledger the fake still serves events for; asking for an older one is an RPC error, as on a real node. */
  readonly oldestLedger?: number;
  /** Throws this on the n-th (0-based) getLedgerEntries call. */
  readonly failEntriesCall?: ReadonlyMap<number, RpcError>;
  readonly failNetwork?: RpcError;
  readonly failHealth?: RpcError;
  /** Throws this on the n-th (0-based) getEvents call. */
  readonly failEventsCall?: ReadonlyMap<number, RpcError>;
  readonly failTransaction?: RpcError;
  /** How many ledgers one getEvents call scans. The public provider scans 10000. */
  readonly scanWindow?: number;
  /** Events the fake serves, by id order. */
  readonly events?: readonly RawEvent[];
  readonly transactions?: ReadonlyMap<string, RawTransaction>;
}

const pad = (value: bigint, width: number): string => value.toString().padStart(width, "0");

/** An event id as the provider writes it: ledger, transaction and operation packed, then the event number. */
export function eventId(ledger: number, transactionIndex = 0, index = 0): string {
  return `${pad((BigInt(ledger) << 32n) | (BigInt(transactionIndex) << 12n), 19)}-${pad(BigInt(index), 10)}`;
}

/** The ledger a cursor or event id points into. */
export function ledgerOfId(id: string): number {
  return Number(BigInt(id.split("-")[0] ?? "0") >> 32n);
}

/** An in-memory provider: answers getLedgerEntries from a pool of entries, like a real one would. */
export class FakeLedger implements RpcTransport {
  readonly pool = new Map<string, RawLedgerEntry>();
  /** The keys of each getLedgerEntries call, in order. */
  readonly calls: string[][] = [];
  /** Every method that was called, in order, to show that nothing was asked. */
  readonly requests: string[] = [];
  readonly eventCalls: EventsQuery[] = [];
  readonly transactionCalls: string[] = [];
  healthCalls = 0;
  latestLedgerCalls = 0;

  constructor(
    entries: Iterable<RawLedgerEntry>,
    private readonly options: FakeOptions = {},
  ) {
    for (const entry of entries) this.pool.set(entry.key, entry);
  }

  getNetwork(): Promise<NetworkInfo> {
    this.requests.push("getNetwork");
    if (this.options.failNetwork !== undefined) return Promise.reject(this.options.failNetwork);
    return Promise.resolve({ passphrase: this.options.passphrase ?? NETWORK_PASSPHRASES.mainnet });
  }

  getLatestLedger(): Promise<LatestLedger> {
    this.requests.push("getLatestLedger");
    this.latestLedgerCalls += 1;
    if (this.options.failLatestLedger !== undefined) return Promise.reject(this.options.failLatestLedger);
    const sequence = this.options.latestLedger ?? 1_000;
    return Promise.resolve(this.options.closeTime === undefined ? { sequence } : { sequence, closeTime: this.options.closeTime });
  }

  getHealth(): Promise<Health> {
    this.requests.push("getHealth");
    this.healthCalls += 1;
    if (this.options.failHealth !== undefined) return Promise.reject(this.options.failHealth);
    return Promise.resolve({ latestLedger: this.options.latestLedger ?? 1_000, oldestLedger: this.options.oldestLedger ?? 1 });
  }

  getLedgerEntries(keys: readonly string[]): Promise<LedgerEntriesResult> {
    this.requests.push("getLedgerEntries");
    const index = this.calls.length;
    this.calls.push([...keys]);
    const failure = this.options.failEntriesCall?.get(index);
    if (failure !== undefined) return Promise.reject(failure);
    const entries = keys.flatMap((key) => {
      const entry = this.pool.get(key);
      return entry === undefined ? [] : [entry];
    });
    return Promise.resolve({ latestLedger: this.options.latestLedger ?? 1_000, entries });
  }

  /**
   * Scans one window like the public provider: at most `scanWindow` ledgers from the start, at most
   * `limit` events. When more events remain in the window the cursor is the last one returned;
   * otherwise it is the end of the window, which is how a provider reports an empty stretch.
   */
  getEvents(query: EventsQuery): Promise<EventsPage> {
    this.requests.push("getEvents");
    const index = this.eventCalls.length;
    this.eventCalls.push(query);
    const failure = this.options.failEventsCall?.get(index);
    if (failure !== undefined) return Promise.reject(failure);
    const latest = this.options.latestLedger ?? 1_000;
    const oldest = this.options.oldestLedger ?? 1;
    const window = this.options.scanWindow ?? 10_000;
    const fromLedger = "cursor" in query.start ? ledgerOfId(query.start.cursor) : query.start.startLedger;
    if (fromLedger < oldest) return Promise.reject(new RpcError("rpc-error", `getEvents: startLedger must be within the retained range ${String(oldest)}-${String(latest)}`));
    if (fromLedger > latest) return Promise.reject(new RpcError("rpc-error", "getEvents: startLedger is after the latest ledger"));
    const after = "cursor" in query.start ? query.start.cursor : "";
    const endLedger = Math.min(fromLedger + window, latest + 1);
    const inWindow = (this.options.events ?? [])
      .filter((event) => event.contractId === query.contractId && event.ledger >= fromLedger && event.ledger < endLedger && event.id > after)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    const events = inWindow.slice(0, query.limit);
    const last = events[events.length - 1];
    const cursor = inWindow.length > events.length && last !== undefined ? last.id : `${pad((BigInt(endLedger) << 32n) - 1n, 19)}-4294967295`;
    return Promise.resolve({ events, cursor, latestLedger: latest });
  }

  getTransaction(hash: string): Promise<RawTransaction> {
    this.requests.push("getTransaction");
    this.transactionCalls.push(hash);
    if (this.options.failTransaction !== undefined) return Promise.reject(this.options.failTransaction);
    return Promise.resolve(this.options.transactions?.get(hash) ?? { status: "NOT_FOUND" });
  }
}
