import type { RpcError, LedgerEntriesResult, LatestLedger, NetworkInfo, RawLedgerEntry, RpcTransport } from "../../src/rpc.ts";
import { NETWORK_PASSPHRASES } from "../../src/network.ts";

export interface FakeOptions {
  readonly passphrase?: string;
  readonly latestLedger?: number;
  /** Throws this on the n-th (0-based) getLedgerEntries call. */
  readonly failEntriesCall?: ReadonlyMap<number, RpcError>;
  readonly failNetwork?: RpcError;
}

/** An in-memory provider: answers getLedgerEntries from a pool of entries, like a real one would. */
export class FakeLedger implements RpcTransport {
  readonly pool = new Map<string, RawLedgerEntry>();
  /** The keys of each getLedgerEntries call, in order. */
  readonly calls: string[][] = [];

  constructor(
    entries: Iterable<RawLedgerEntry>,
    private readonly options: FakeOptions = {},
  ) {
    for (const entry of entries) this.pool.set(entry.key, entry);
  }

  getNetwork(): Promise<NetworkInfo> {
    if (this.options.failNetwork !== undefined) return Promise.reject(this.options.failNetwork);
    return Promise.resolve({ passphrase: this.options.passphrase ?? NETWORK_PASSPHRASES.mainnet });
  }

  getLatestLedger(): Promise<LatestLedger> {
    return Promise.resolve({ sequence: this.options.latestLedger ?? 1_000 });
  }

  getLedgerEntries(keys: readonly string[]): Promise<LedgerEntriesResult> {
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
}
