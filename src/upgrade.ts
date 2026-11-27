import { Address, SignerKey, StrKey, TransactionBuilder, xdr } from "@stellar/stellar-sdk/base";
import type { ContractResult } from "./check.ts";
import type { ContractEntry } from "./lockfile.ts";
import { NETWORK_PASSPHRASES, type Network } from "./network.ts";
import { readLedgerEntries, RpcError, type RawEvent, type RpcTransport } from "./rpc.ts";

/**
 * Finds the transaction that upgraded a contract, using only the RPC, and reads who authorized it.
 * Everything here is read-only. Nothing is guessed: when no event matches, the location is
 * unavailable and says why.
 *
 * Bounds, because contract events and transactions are attacker-controlled data:
 * - the scan makes at most {@link MAX_EVENT_PAGES} calls of {@link EVENTS_PER_PAGE} events;
 * - the events are walked once, never nested or copied inside a loop;
 * - at most {@link MAX_AUTH_LISTED} authorizing addresses are listed, plus the two source accounts,
 *   so at most {@link MAX_AUTH_LISTED} + 2 accounts are read, in one call; the rest are only counted.
 */

export const UPGRADE_TOPIC = "executable_update";
export const EVENTS_PER_PAGE = 200;
/** The provider scans 10000 ledgers per call, so a 7 day window (about 121000 ledgers) needs 13. */
export const MAX_EVENT_PAGES = 60;
export const MAX_AUTH_LISTED = 100;
export const MAX_SIGNATURES_LISTED = 20;

/** Printed with every signer list: the accounts are read when the tool runs, not at the upgrade. */
export const AS_OF_NOTE = "as of the check, not as of the upgrade ledger: signers and thresholds may have changed since";

/** Printed with every transaction: the tool does not follow the call tree. */
export const NESTING_NOTE =
  "the nested call path is not reconstructed: only the event's contract id identifies what changed, because an upgrade can be nested several contracts deep below the function the transaction invoked";

export const NO_EVENT_NOTE = "no upgrade event exists for this kind of change: the owner's tag entry was repointed, which emits no event on the referencing contract";

/** An executable named in an upgrade event. `hash` is set for the `Wasm` form only. */
export interface ExecutableRef {
  readonly kind: string;
  readonly hash: string | null;
}

export interface UpgradeEvent {
  readonly id: string;
  readonly ledger: number;
  readonly closedAt: string;
  readonly txHash: string;
  readonly operationIndex: number | null;
  readonly from: ExecutableRef;
  readonly to: ExecutableRef;
}

export interface ScanInfo {
  /** The first ledger scanned: the oldest the provider retains. */
  readonly fromLedger: number;
  readonly latestLedger: number;
  readonly pages: number;
  readonly pageCap: number;
  /** Events the provider returned. */
  readonly eventsSeen: number;
  /** Returned events that were not a well formed upgrade of this contract. */
  readonly ignored: number;
  /** False when the page cap stopped the scan before the latest ledger. */
  readonly complete: boolean;
}

export interface Hints {
  readonly instanceLedgerHint: number;
  readonly codeLedgerHint: number;
}

export interface AuthAddress {
  readonly address: string;
  readonly kind: "account" | "contract" | "other";
  /** How many authorization entries carry this address. */
  readonly entries: number;
}

export interface SignatureInfo {
  readonly count: number;
  /** The first four bytes of each signing key, hex, up to {@link MAX_SIGNATURES_LISTED}. */
  readonly hints: readonly string[];
}

export type HostFunctionInfo =
  | { readonly kind: "invoke-contract"; readonly contractId: string; readonly functionName: string }
  | { readonly kind: "other"; readonly type: string };

export interface TransactionInfo {
  readonly status: "found";
  readonly hash: string;
  readonly ledger: number;
  /** ISO 8601, or null when the provider did not say. */
  readonly createdAt: string | null;
  /** Set for a fee bump: who paid, and the outer signatures. The upgrade's authority is below it. */
  readonly feeBump: { readonly feeSource: string; readonly signatures: SignatureInfo } | null;
  /** The transaction source account. */
  readonly source: string;
  readonly operationIndex: number;
  readonly operationCount: number;
  readonly operationSource: string | null;
  readonly hostFunction: HostFunctionInfo;
  readonly auth: {
    readonly total: number;
    /** Entries that rely on the transaction source account's signature. */
    readonly sourceAccount: number;
    /** Entries of other credentials, grouped by address; the first {@link MAX_AUTH_LISTED}. */
    readonly addresses: readonly AuthAddress[];
    readonly addressesOmitted: number;
  };
  readonly signatures: SignatureInfo;
  readonly nesting: string;
}

export type TransactionState = TransactionInfo | { readonly status: "unavailable"; readonly reason: string };

export interface Signer {
  readonly key: string;
  readonly weight: number;
}

export type AccountState =
  | {
      readonly status: "found";
      readonly address: string;
      readonly roles: readonly string[];
      readonly readAtLedger: number;
      readonly lastModifiedLedgerSeq: number;
      readonly thresholds: { readonly master: number; readonly low: number; readonly medium: number; readonly high: number };
      readonly signers: readonly Signer[];
    }
  | { readonly status: "absent"; readonly address: string; readonly roles: readonly string[]; readonly readAtLedger: number }
  | { readonly status: "unreadable"; readonly address: string; readonly roles: readonly string[]; readonly reason: string };

export interface Authorizers {
  readonly asOf: string;
  readonly accounts: readonly AccountState[];
  /** Contract addresses in the authorization entries: listed, not read. */
  readonly contracts: readonly string[];
  /** Authorizing addresses that were not read: those beyond the {@link MAX_AUTH_LISTED} listed. */
  readonly addressesNotRead: number;
}

export interface FoundLocation {
  readonly status: "found";
  readonly hints: Hints;
  readonly scan: ScanInfo;
  /** The upgrade event that made the live code current. */
  readonly event: UpgradeEvent;
  /** Every upgrade from the pinned code to the live code that left an event, in ledger order. */
  readonly chain: readonly UpgradeEvent[];
  /** True when the chain leads back to the pinned hash; null when the pin was not a Wasm hash. */
  readonly pinReached: boolean | null;
  /** True when the chain holds more than one upgrade: the pin skipped intermediate versions. */
  readonly skippedIntermediate: boolean;
  readonly transaction: TransactionState;
  readonly authorizers: Authorizers | null;
}

export interface NoEventLocation {
  readonly status: "no-event";
  readonly reason: string;
  readonly hints: Hints;
  /** `lastModifiedLedgerSeq` of the owner's tag entry, where the repoint happened. */
  readonly ownerEntryLedger: number | null;
}

export interface UnavailableLocation {
  readonly status: "unavailable";
  readonly reason: string;
  readonly hints: Hints;
  readonly scan: ScanInfo | null;
}

export type UpgradeLocation = FoundLocation | NoEventLocation | UnavailableLocation;

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

function decodeScVal(base64: string): xdr.ScVal | null {
  try {
    return xdr.ScVal.fromXdr(base64, "base64");
  } catch {
    return null;
  }
}

function symbolOf(value: xdr.ScVal): string | null {
  if (value.type !== "scvSymbol") return null;
  try {
    return value.sym.toStringStrict();
  } catch {
    return null;
  }
}

/** `["Wasm", <32 bytes>]` is a Wasm executable; any other vector headed by a symbol is named but not matched. */
function decodeExecutable(value: xdr.ScVal): ExecutableRef | null {
  if (value.type !== "scvVec" || value.vec === null) return null;
  const [head, body] = value.vec;
  const kind = head === undefined ? null : symbolOf(head);
  if (kind === null) return null;
  if (kind !== "Wasm") return { kind, hash: null };
  if (value.vec.length !== 2 || body?.type !== "scvBytes" || body.bytes.toBytes().length !== 32) return null;
  return { kind, hash: hex(body.bytes.toBytes()) };
}

const TX_HASH = /^[0-9a-f]{64}$/;

/** An `executable_update` event of this contract, decoded; null for anything else. Never throws. */
export function parseUpgradeEvent(raw: RawEvent, contractId: string): UpgradeEvent | null {
  if (raw.type !== "system" || raw.contractId !== contractId || raw.topic.length !== 3 || !TX_HASH.test(raw.txHash)) return null;
  const [name, from, to] = raw.topic.map(decodeScVal);
  if (name === undefined || from === undefined || to === undefined || name === null || from === null || to === null) return null;
  if (symbolOf(name) !== UPGRADE_TOPIC) return null;
  const fromRef = decodeExecutable(from);
  const toRef = decodeExecutable(to);
  if (fromRef === null || toRef === null) return null;
  return {
    id: raw.id,
    ledger: raw.ledger,
    closedAt: raw.ledgerClosedAt,
    txHash: raw.txHash,
    operationIndex: raw.operationIndex ?? null,
    from: fromRef,
    to: toRef,
  };
}

/** The ledger a provider cursor points into: the ledger is the high 32 bits of the first number. */
export function cursorLedger(cursor: string): number {
  const match = /^(\d{1,20})-(\d{1,10})$/.exec(cursor);
  if (match?.[1] === undefined) throw new RpcError("malformed", "getEvents: the cursor is not in the provider's format");
  return Number(BigInt(match[1]) >> 32n);
}

const byId = (a: UpgradeEvent, b: UpgradeEvent): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * Scans every retained ledger for the contract's upgrade events, oldest first, with at most
 * {@link MAX_EVENT_PAGES} calls. Throws `RpcError` when the provider cannot be read.
 */
export async function scanUpgradeEvents(
  transport: RpcTransport,
  contractId: string,
): Promise<{ readonly events: readonly UpgradeEvent[]; readonly scan: ScanInfo }> {
  const health = await transport.getHealth();
  const topics = [xdr.ScVal.scvSymbol(UPGRADE_TOPIC).toXdr("base64"), "*", "*"];
  const found = new Map<string, UpgradeEvent>();
  let start: { readonly startLedger: number } | { readonly cursor: string } = { startLedger: health.oldestLedger };
  let previous: string | null = null;
  let pages = 0;
  let eventsSeen = 0;
  let ignored = 0;
  let complete = false;
  let latestLedger = health.latestLedger;
  while (pages < MAX_EVENT_PAGES) {
    const page = await transport.getEvents({ contractId, topics, limit: EVENTS_PER_PAGE, start });
    pages += 1;
    if (page.events.length > EVENTS_PER_PAGE) throw new RpcError("malformed", "getEvents: more events than the limit asked for");
    latestLedger = page.latestLedger;
    eventsSeen += page.events.length;
    for (const raw of page.events) {
      const event = parseUpgradeEvent(raw, contractId);
      if (event === null) ignored += 1;
      else found.set(event.id, event);
    }
    if (page.cursor === null || page.cursor === previous) {
      complete = page.events.length === 0;
      break;
    }
    if (page.events.length === 0 && cursorLedger(page.cursor) >= page.latestLedger - 1) {
      complete = true;
      break;
    }
    previous = page.cursor;
    start = { cursor: page.cursor };
  }
  const events = [...found.values()].sort(byId);
  return { events, scan: { fromLedger: health.oldestLedger, latestLedger, pages, pageCap: MAX_EVENT_PAGES, eventsSeen, ignored, complete } };
}

export interface Chain {
  /** In ledger order; the last one made the live code current. */
  readonly events: readonly UpgradeEvent[];
  readonly pinReached: boolean | null;
}

/**
 * The upgrades that lead from the pinned code to the live code. Starts at the last event whose new
 * executable is the live hash and walks the events once, backwards, following each event's old
 * executable to the event that produced it, until it reaches the pinned hash. `pinnedHash` is
 * null when the pin was not a Wasm hash (the old side of the first event cannot be compared).
 * Returns null when no event upgrades to the live hash.
 */
export function buildChain(events: readonly UpgradeEvent[], liveHash: string, pinnedHash: string | null): Chain | null {
  let last = -1;
  for (let index = events.length - 1; index >= 0; index--) {
    if (events[index]?.to.hash === liveHash) {
      last = index;
      break;
    }
  }
  const final = events[last];
  if (final === undefined) return null;
  const backwards: UpgradeEvent[] = [final];
  let want = final.from.hash;
  let reached = want !== null && want === pinnedHash;
  for (let index = last - 1; index >= 0 && !reached && want !== null; index--) {
    const event = events[index];
    if (event === undefined || event.to.hash !== want) continue;
    backwards.push(event);
    want = event.from.hash;
    reached = want !== null && want === pinnedHash;
  }
  return { events: backwards.reverse(), pinReached: pinnedHash === null ? null : reached };
}

function addressOfMuxed(account: xdr.MuxedAccount): string {
  const bytes = account.type === "keyTypeEd25519" ? account.ed25519.toBytes() : account.med25519.ed25519.toBytes();
  return StrKey.encodeEd25519PublicKey(Buffer.from(bytes));
}

function classifyAddress(sc: xdr.ScAddress): { readonly address: string; readonly kind: AuthAddress["kind"] } {
  if (sc.type === "scAddressTypeAccount" || sc.type === "scAddressTypeContract") {
    return { address: Address.fromScAddress(sc).toString(), kind: sc.type === "scAddressTypeAccount" ? "account" : "contract" };
  }
  if (sc.type === "scAddressTypeMuxedAccount") {
    return { address: StrKey.encodeEd25519PublicKey(Buffer.from(sc.muxedAccount.ed25519.toBytes())), kind: "account" };
  }
  return { address: sc.type, kind: "other" };
}

/** The addresses an authorization entry's credentials name, delegates included, walked iteratively. */
function credentialAddresses(credentials: xdr.SorobanCredentials): xdr.ScAddress[] {
  switch (credentials.type) {
    case "sorobanCredentialsSourceAccount":
      return [];
    case "sorobanCredentialsAddress":
      return [credentials.address.address];
    case "sorobanCredentialsAddressV2":
      return [credentials.addressV2.address];
    case "sorobanCredentialsAddressWithDelegates": {
      const out = [credentials.addressWithDelegates.addressCredentials.address];
      const pending = [...credentials.addressWithDelegates.delegates];
      for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
        out.push(next.address);
        for (const nested of next.nestedDelegates) pending.push(nested);
      }
      return out;
    }
  }
}

function signaturesOf(signatures: readonly xdr.DecoratedSignature[]): SignatureInfo {
  return { count: signatures.length, hints: signatures.slice(0, MAX_SIGNATURES_LISTED).map((signature) => hex(signature.hint.toBytes())) };
}

function describeAuth(entries: readonly xdr.SorobanAuthorizationEntry[]): TransactionInfo["auth"] {
  const byAddress = new Map<string, { address: string; kind: AuthAddress["kind"]; entries: number }>();
  let sourceAccount = 0;
  for (const entry of entries) {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") {
      sourceAccount += 1;
      continue;
    }
    for (const sc of credentialAddresses(entry.credentials)) {
      const { address, kind } = classifyAddress(sc);
      const known = byAddress.get(address);
      if (known === undefined) byAddress.set(address, { address, kind, entries: 1 });
      else known.entries += 1;
    }
  }
  const all = [...byAddress.values()];
  return {
    total: entries.length,
    sourceAccount,
    addresses: all.slice(0, MAX_AUTH_LISTED),
    addressesOmitted: Math.max(0, all.length - MAX_AUTH_LISTED),
  };
}

function innerEnvelope(envelope: xdr.TransactionEnvelope): { readonly tx: xdr.Transaction; readonly signatures: readonly xdr.DecoratedSignature[]; readonly feeBump: TransactionInfo["feeBump"] } | null {
  if (envelope.type === "envelopeTypeTx") return { tx: envelope.v1.tx, signatures: envelope.v1.signatures, feeBump: null };
  if (envelope.type === "envelopeTypeTxFeeBump") {
    const inner = envelope.feeBump.tx.innerTx.v1;
    return {
      tx: inner.tx,
      signatures: inner.signatures,
      feeBump: { feeSource: addressOfMuxed(envelope.feeBump.tx.feeSource), signatures: signaturesOf(envelope.feeBump.signatures) },
    };
  }
  return null;
}

/**
 * Reads the upgrade transaction out of a `getTransaction` answer. The envelope is hashed and must
 * hash to the event's transaction hash: an answer for another transaction is never reported.
 */
export function decodeTransaction(
  raw: { readonly status: string; readonly txHash?: string; readonly ledger?: number; readonly createdAt?: number; readonly envelopeXdr?: string },
  event: UpgradeEvent,
  network: Network,
): TransactionState {
  const unavailable = (reason: string): TransactionState => ({ status: "unavailable", reason });
  if (raw.status === "NOT_FOUND") return unavailable("the provider no longer holds this transaction");
  if (raw.status !== "SUCCESS") return unavailable(`the transaction status is ${raw.status}, not SUCCESS`);
  if (raw.envelopeXdr === undefined) return unavailable("the answer carries no envelope");
  if (raw.txHash !== undefined && raw.txHash !== event.txHash) return unavailable("the provider answered for another transaction hash");
  if (raw.ledger !== undefined && raw.ledger !== event.ledger) return unavailable("the transaction is in another ledger than the event");
  let envelope: xdr.TransactionEnvelope;
  try {
    const computed = Buffer.from(TransactionBuilder.fromXdr(raw.envelopeXdr, NETWORK_PASSPHRASES[network]).hash()).toString("hex");
    if (computed !== event.txHash) return unavailable("the envelope does not hash to the event's transaction hash");
    envelope = xdr.TransactionEnvelope.fromXdr(raw.envelopeXdr, "base64");
  } catch {
    return unavailable("the envelope cannot be decoded");
  }
  const inner = innerEnvelope(envelope);
  if (inner === null) return unavailable("the envelope is a legacy transaction, which cannot hold a contract call");
  const operationIndex = event.operationIndex ?? 0;
  const operation = inner.tx.operations[operationIndex];
  if (operation === undefined) return unavailable("the event's operation index is not in the transaction");
  let hostFunction: HostFunctionInfo = { kind: "other", type: operation.body.type };
  let auth = describeAuth([]);
  if (operation.body.type === "invokeHostFunction") {
    const { hostFunction: host, auth: entries } = operation.body.invokeHostFunctionOp;
    auth = describeAuth(entries);
    if (host.type === "hostFunctionTypeInvokeContract") {
      let functionName: string;
      try {
        functionName = host.invokeContract.functionName.toStringStrict();
      } catch {
        return unavailable("the invoked function name is not valid UTF-8");
      }
      hostFunction = { kind: "invoke-contract", contractId: Address.fromScAddress(host.invokeContract.contractAddress).toString(), functionName };
    } else {
      hostFunction = { kind: "other", type: host.type };
    }
  }
  return {
    status: "found",
    hash: event.txHash,
    ledger: event.ledger,
    createdAt: raw.createdAt === undefined ? null : new Date(raw.createdAt * 1000).toISOString(),
    feeBump: inner.feeBump,
    source: addressOfMuxed(inner.tx.sourceAccount),
    operationIndex,
    operationCount: inner.tx.operations.length,
    operationSource: operation.sourceAccount === null ? null : addressOfMuxed(operation.sourceAccount),
    hostFunction,
    auth,
    signatures: signaturesOf(inner.signatures),
    nesting: NESTING_NOTE,
  };
}

export function accountKey(address: string): string {
  const sc = new Address(address).toScAddress();
  if (sc.type !== "scAddressTypeAccount") throw new Error("an account address was expected");
  return xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId: sc.accountId })).toXdr("base64");
}

/**
 * The classic accounts that authorized the transaction (its source, the operation source and the
 * addresses of its authorization entries) read from the ledger now, with their thresholds and
 * signers. Throws `RpcError` when the provider cannot be read.
 */
export async function readAuthorizers(transport: RpcTransport, info: TransactionInfo): Promise<Authorizers> {
  const roles = new Map<string, string[]>();
  const addRole = (address: string, role: string): void => {
    const known = roles.get(address);
    if (known === undefined) roles.set(address, [role]);
    else if (!known.includes(role)) known.push(role);
  };
  addRole(info.source, "transaction source");
  if (info.operationSource !== null) addRole(info.operationSource, "operation source");
  const contracts: string[] = [];
  for (const item of info.auth.addresses) {
    if (item.kind === "account") addRole(item.address, "authorization entry");
    else if (item.kind === "contract") contracts.push(item.address);
  }
  const read = [...roles.keys()];
  const keys = read.map(accountKey);
  const states = new Map<string, AccountState>();
  const keyOf = new Map(keys.map((key, index) => [key, read[index] ?? ""]));
  for (const outcome of await readLedgerEntries(transport, keys)) {
    if (outcome.result instanceof RpcError) throw outcome.result;
    const { latestLedger, entries } = outcome.result;
    for (const entry of entries) {
      const address = keyOf.get(entry.key);
      if (address === undefined) continue;
      const accountRoles = roles.get(address) ?? [];
      try {
        const data = xdr.LedgerEntryData.fromXdr(entry.xdr, "base64");
        if (data.type !== "account") throw new Error("not an account entry");
        const [master, low, medium, high] = data.account.thresholds.toBytes();
        states.set(address, {
          status: "found",
          address,
          roles: accountRoles,
          readAtLedger: latestLedger,
          lastModifiedLedgerSeq: entry.lastModifiedLedgerSeq,
          thresholds: { master: master ?? 0, low: low ?? 0, medium: medium ?? 0, high: high ?? 0 },
          signers: data.account.signers.map((signer) => ({ key: SignerKey.encodeSignerKey(signer.key), weight: signer.weight })),
        });
      } catch {
        states.set(address, { status: "unreadable", address, roles: accountRoles, reason: "the account entry cannot be decoded" });
      }
    }
    for (const key of outcome.keys) {
      const address = keyOf.get(key);
      if (address !== undefined && !states.has(address)) {
        states.set(address, { status: "absent", address, roles: roles.get(address) ?? [], readAtLedger: latestLedger });
      }
    }
  }
  return { asOf: AS_OF_NOTE, accounts: read.flatMap((address) => states.get(address) ?? []), contracts, addressesNotRead: info.auth.addressesOmitted };
}

export interface LocateInput {
  readonly network: Network;
  readonly entry: ContractEntry;
  /** The check result of a drifted contract whose live code is known. */
  readonly result: ContractResult;
}

const plural = (count: number, word: string): string => `${String(count)} ${word}${count === 1 ? "" : "s"}`;

/**
 * Finds the upgrade of a drifted contract. Throws `RpcError` when the provider cannot be read (the
 * contract is then reported incomplete). Everything else, including "not found", is a location.
 */
export async function locateUpgrade(transport: RpcTransport, input: LocateInput): Promise<UpgradeLocation> {
  const { entry, result, network } = input;
  const hints: Hints = { instanceLedgerHint: entry.instanceLedgerHint, codeLedgerHint: entry.codeLedgerHint };
  const live = result.live;
  if (live === null || live.reach.kind === "stellar-asset") {
    return { status: "unavailable", reason: "the contract does not run Wasm code, so there is no code upgrade to locate", hints, scan: null };
  }
  if (live.reach.kind === "external") {
    const pinned = entry.reach;
    if (pinned.kind === "external" && pinned.owner === live.reach.owner && pinned.tag === live.reach.tag) {
      return { status: "no-event", reason: NO_EVENT_NOTE, hints, ownerEntryLedger: result.entries.ownerEntry?.lastModifiedLedgerSeq ?? null };
    }
    return {
      status: "unavailable",
      reason: "the instance now reaches its code through an external reference; this version does not match upgrade events to that target",
      hints,
      scan: null,
    };
  }
  const liveHash = live.wasmHash;
  if (liveHash === null) return { status: "unavailable", reason: "the live code hash is not known", hints, scan: null };

  const { events, scan } = await scanUpgradeEvents(transport, entry.id);
  const window = `ledgers ${String(scan.fromLedger)} to ${String(scan.latestLedger)} (the provider retains about 7 days)`;
  const chain = buildChain(events, liveHash, entry.reach.kind === "wasm" ? entry.wasmHash : null);
  if (chain === null) {
    const seen = events.length === 0 ? "no upgrade event" : `${plural(events.length, "upgrade event")}, none to the live code`;
    const stopped = scan.complete ? "" : `; the scan stopped at the page cap (${String(scan.pageCap)} pages) before the latest ledger`;
    return { status: "unavailable", reason: `${seen} for this contract in ${window}${stopped}; the upgrade may be older than the retained window`, hints, scan };
  }
  const event = chain.events[chain.events.length - 1];
  if (event === undefined) throw new Error("a chain always holds its final event");
  const transaction = decodeTransaction(await transport.getTransaction(event.txHash), event, network);
  const authorizers = transaction.status === "found" ? await readAuthorizers(transport, transaction) : null;
  return {
    status: "found",
    hints,
    scan,
    event,
    chain: chain.events,
    pinReached: chain.pinReached,
    skippedIntermediate: chain.events.length > 1,
    transaction,
    authorizers,
  };
}
