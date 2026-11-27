import { canonicalJson, findDuplicateKeys, isRecord, type JsonValue } from "./json.ts";
import { isNetwork, NETWORK_PASSPHRASES, networkIdOf, type Network } from "./network.ts";
import { isContractAddress } from "./strkey.ts";

export const LOCKFILE_VERSION = 1;
export const LOCKFILE_NAME = "wasmlock.json";

/** The instance runs a Wasm code entry directly. */
export interface WasmReach {
  readonly kind: "wasm";
}

/**
 * The instance points at an owner contract and a tag (CAP-85). The owner's persistent tag entry
 * holds the hash, so it is pinned too: repointing the tag changes the code without touching the
 * instance.
 */
export interface ExternalReach {
  readonly kind: "external";
  readonly owner: string;
  readonly tag: string;
  readonly ownerEntry: {
    readonly hash: string;
    readonly lastModifiedLedger: number;
  };
}

export type Reach = WasmReach | ExternalReach;

/** One named object of the normalized interface, such as a function or a type. */
export type SnapshotItem = { readonly name: string } & { readonly [key: string]: JsonValue };

/** The normalized contract spec. The item fields are fixed by the interface diff, not here. */
export interface InterfaceSnapshot {
  readonly functions: readonly SnapshotItem[];
  readonly types: readonly SnapshotItem[];
  readonly errors: readonly SnapshotItem[];
  readonly events: readonly SnapshotItem[];
}

export interface InterfaceRecord {
  /** `sha256:` plus 64 lowercase hex characters, over the normalized snapshot. */
  readonly digest: string;
  readonly snapshot?: InterfaceSnapshot;
}

export interface MetaEntry {
  readonly key: string;
  readonly value: string;
}

export interface ContractEntry {
  readonly id: string;
  readonly label?: string;
  readonly reach: Reach;
  /** The code hash the pin trusts. For an external reach, the hash the owner's tag entry held. */
  readonly wasmHash: string;
  /** `lastModifiedLedgerSeq` of the code entry when pinned: where to find the code in ledger history. */
  readonly codeLedgerHint: number;
  /** `lastModifiedLedgerSeq` of the instance entry when pinned. Weak: storage writes move it too. */
  readonly instanceLedgerHint: number;
  /** The latest ledger the pin was read at. */
  readonly pinnedAt: number;
  readonly interface: InterfaceRecord;
  readonly meta?: readonly MetaEntry[];
  /** The functions the integrator calls. Absent means undeclared, not "none". */
  readonly uses?: readonly string[];
  /** Names of pending-upgrade rules to apply to this contract. */
  readonly pending?: readonly string[];
}

export interface Lockfile {
  readonly version: typeof LOCKFILE_VERSION;
  readonly network: Network;
  /** sha256 of the network passphrase, hex. Must agree with `network`. */
  readonly networkId: string;
  readonly contracts: readonly ContractEntry[];
}

export interface LockfileIssue {
  readonly path: string;
  readonly message: string;
}

export class LockfileError extends Error {
  readonly issues: readonly LockfileIssue[];

  constructor(issues: readonly LockfileIssue[]) {
    super(
      `invalid lockfile:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`,
    );
    this.name = "LockfileError";
    this.issues = issues;
  }
}

const HEX_HASH = /^[0-9a-f]{64}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const SNAPSHOT_KEYS = ["functions", "types", "errors", "events"] as const;

class Collector {
  readonly issues: LockfileIssue[] = [];

  add(path: string, message: string): void {
    this.issues.push({ path, message });
  }

  /** Rejects keys outside the schema, so a typo never silently drops a field. */
  keys(
    path: string,
    obj: Record<string, unknown>,
    required: readonly string[],
    optional: readonly string[],
  ): void {
    for (const key of required) {
      if (!Object.hasOwn(obj, key)) this.add(`${path}.${key}`, "is required");
    }
    for (const key of Object.keys(obj)) {
      if (!required.includes(key) && !optional.includes(key)) {
        this.add(`${path}.${key}`, "is not a known field");
      }
    }
  }

  /** A missing value is already reported by `keys`, so the typed readers stay quiet about it. */
  string(path: string, value: unknown): string | undefined {
    if (typeof value === "string") return value;
    if (value === undefined) return undefined;
    this.add(path, "must be a string");
    return undefined;
  }

  nonEmptyString(path: string, value: unknown): string | undefined {
    const text = this.string(path, value);
    if (text === undefined) return undefined;
    if (text.length === 0) {
      this.add(path, "must not be empty");
      return undefined;
    }
    return text;
  }

  positiveInt(path: string, value: unknown): number | undefined {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 1) return value;
    if (value === undefined) return undefined;
    this.add(path, "must be a positive integer");
    return undefined;
  }

  hash(path: string, value: unknown): string | undefined {
    const text = this.string(path, value);
    if (text === undefined) return undefined;
    if (!HEX_HASH.test(text)) {
      this.add(path, "must be 64 lowercase hex characters");
      return undefined;
    }
    return text;
  }

  contractId(path: string, value: unknown): string | undefined {
    const text = this.string(path, value);
    if (text === undefined) return undefined;
    if (!isContractAddress(text)) {
      this.add(path, "must be a valid contract address (C..., 56 characters, valid checksum)");
      return undefined;
    }
    return text;
  }

  record(path: string, value: unknown): Record<string, unknown> | undefined {
    if (isRecord(value)) return value;
    if (value === undefined) return undefined;
    this.add(path, "must be an object");
    return undefined;
  }

  array(path: string, value: unknown): readonly unknown[] | undefined {
    if (Array.isArray(value)) return value as readonly unknown[];
    if (value === undefined) return undefined;
    this.add(path, "must be an array");
    return undefined;
  }
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null || typeof value === "string" || typeof value === "boolean") return true;
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return (value as unknown[]).every(isJsonValue);
  return isRecord(value) && Object.values(value).every(isJsonValue);
}

function readReach(c: Collector, path: string, value: unknown): Reach | undefined {
  const obj = c.record(path, value);
  if (!obj) return undefined;
  if (obj["kind"] === "wasm") {
    c.keys(path, obj, ["kind"], []);
    return { kind: "wasm" };
  }
  if (obj["kind"] !== "external") {
    c.add(`${path}.kind`, 'must be "wasm" or "external"');
    return undefined;
  }
  c.keys(path, obj, ["kind", "owner", "tag", "ownerEntry"], []);
  const owner = c.contractId(`${path}.owner`, obj["owner"]);
  const tag = c.nonEmptyString(`${path}.tag`, obj["tag"]);
  const entry = c.record(`${path}.ownerEntry`, obj["ownerEntry"]);
  if (!entry) return undefined;
  c.keys(`${path}.ownerEntry`, entry, ["hash", "lastModifiedLedger"], []);
  const hash = c.hash(`${path}.ownerEntry.hash`, entry["hash"]);
  const ledger = c.positiveInt(`${path}.ownerEntry.lastModifiedLedger`, entry["lastModifiedLedger"]);
  if (owner === undefined || tag === undefined || hash === undefined || ledger === undefined) {
    return undefined;
  }
  return { kind: "external", owner, tag, ownerEntry: { hash, lastModifiedLedger: ledger } };
}

function readSnapshot(c: Collector, path: string, value: unknown): InterfaceSnapshot | undefined {
  const obj = c.record(path, value);
  if (!obj) return undefined;
  c.keys(path, obj, SNAPSHOT_KEYS, []);
  const lists: Record<(typeof SNAPSHOT_KEYS)[number], SnapshotItem[]> = {
    functions: [],
    types: [],
    errors: [],
    events: [],
  };
  let ok = true;
  for (const key of SNAPSHOT_KEYS) {
    if (!Object.hasOwn(obj, key)) {
      ok = false;
      continue;
    }
    const items = c.array(`${path}.${key}`, obj[key]);
    if (!items) {
      ok = false;
      continue;
    }
    const names = new Set<string>();
    items.forEach((item, index) => {
      const itemPath = `${path}.${key}[${String(index)}]`;
      if (!isJsonValue(item) || !isRecord(item) || typeof item["name"] !== "string") {
        c.add(itemPath, "must be a JSON object with a string name");
        ok = false;
        return;
      }
      if (names.has(item["name"])) c.add(`${itemPath}.name`, `duplicate name "${item["name"]}"`);
      names.add(item["name"]);
      lists[key].push(item as SnapshotItem);
    });
  }
  return ok ? lists : undefined;
}

function readInterface(c: Collector, path: string, value: unknown): InterfaceRecord | undefined {
  const obj = c.record(path, value);
  if (!obj) return undefined;
  c.keys(path, obj, ["digest"], ["snapshot"]);
  const digest = c.string(`${path}.digest`, obj["digest"]);
  if (digest !== undefined && !DIGEST.test(digest)) {
    c.add(`${path}.digest`, "must be sha256: followed by 64 lowercase hex characters");
  }
  const snapshot = Object.hasOwn(obj, "snapshot")
    ? readSnapshot(c, `${path}.snapshot`, obj["snapshot"])
    : undefined;
  if (digest === undefined || !DIGEST.test(digest)) return undefined;
  if (Object.hasOwn(obj, "snapshot") && snapshot === undefined) return undefined;
  return snapshot ? { digest, snapshot } : { digest };
}

function readNames(
  c: Collector,
  path: string,
  value: unknown,
  pattern: RegExp,
  what: string,
): readonly string[] | undefined {
  const items = c.array(path, value);
  if (!items) return undefined;
  const seen = new Set<string>();
  const out: string[] = [];
  items.forEach((item, index) => {
    const itemPath = `${path}[${String(index)}]`;
    const text = c.string(itemPath, item);
    if (text === undefined) return;
    if (!pattern.test(text)) c.add(itemPath, `is not a valid ${what}`);
    else if (seen.has(text)) c.add(itemPath, `duplicate "${text}"`);
    else {
      seen.add(text);
      out.push(text);
    }
  });
  return out.sort();
}

function readMeta(c: Collector, path: string, value: unknown): readonly MetaEntry[] | undefined {
  const items = c.array(path, value);
  if (!items) return undefined;
  const seen = new Set<string>();
  const out: MetaEntry[] = [];
  items.forEach((item, index) => {
    const itemPath = `${path}[${String(index)}]`;
    const obj = c.record(itemPath, item);
    if (!obj) return;
    c.keys(itemPath, obj, ["key", "value"], []);
    const key = c.nonEmptyString(`${itemPath}.key`, obj["key"]);
    const val = c.string(`${itemPath}.value`, obj["value"]);
    if (key === undefined || val === undefined) return;
    if (seen.has(key)) c.add(`${itemPath}.key`, `duplicate key "${key}"`);
    seen.add(key);
    out.push({ key, value: val });
  });
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function readContract(c: Collector, path: string, value: unknown): ContractEntry | undefined {
  const obj = c.record(path, value);
  if (!obj) return undefined;
  c.keys(
    path,
    obj,
    ["id", "reach", "wasmHash", "codeLedgerHint", "instanceLedgerHint", "pinnedAt", "interface"],
    ["label", "meta", "uses", "pending"],
  );
  const id = c.contractId(`${path}.id`, obj["id"]);
  const label = Object.hasOwn(obj, "label") ? c.nonEmptyString(`${path}.label`, obj["label"]) : undefined;
  const reach = readReach(c, `${path}.reach`, obj["reach"]);
  const wasmHash = c.hash(`${path}.wasmHash`, obj["wasmHash"]);
  const codeLedgerHint = c.positiveInt(`${path}.codeLedgerHint`, obj["codeLedgerHint"]);
  const instanceLedgerHint = c.positiveInt(`${path}.instanceLedgerHint`, obj["instanceLedgerHint"]);
  const pinnedAt = c.positiveInt(`${path}.pinnedAt`, obj["pinnedAt"]);
  const iface = readInterface(c, `${path}.interface`, obj["interface"]);
  const meta = Object.hasOwn(obj, "meta") ? readMeta(c, `${path}.meta`, obj["meta"]) : undefined;
  const uses = Object.hasOwn(obj, "uses")
    ? readNames(c, `${path}.uses`, obj["uses"], FUNCTION_NAME, "function name")
    : undefined;
  const pending = Object.hasOwn(obj, "pending")
    ? readNames(c, `${path}.pending`, obj["pending"], /^[a-z][a-z0-9-]{0,63}$/, "rule name")
    : undefined;

  if (reach?.kind === "external" && wasmHash !== undefined && reach.ownerEntry.hash !== wasmHash) {
    c.add(`${path}.wasmHash`, "must equal reach.ownerEntry.hash: the tag entry holds the pinned hash");
  }
  if (
    id === undefined ||
    reach === undefined ||
    wasmHash === undefined ||
    codeLedgerHint === undefined ||
    instanceLedgerHint === undefined ||
    pinnedAt === undefined ||
    iface === undefined
  ) {
    return undefined;
  }
  return {
    id,
    ...(label !== undefined && { label }),
    reach,
    wasmHash,
    codeLedgerHint,
    instanceLedgerHint,
    pinnedAt,
    interface: iface,
    ...(meta !== undefined && { meta }),
    ...(uses !== undefined && { uses }),
    ...(pending !== undefined && { pending }),
  };
}

/** Validates an already-parsed value. Throws {@link LockfileError} listing every problem found. */
export function validateLockfile(value: unknown): Lockfile {
  const c = new Collector();
  const root = c.record("$", value);
  if (!root) throw new LockfileError(c.issues);
  c.keys("$", root, ["version", "network", "networkId", "contracts"], []);

  if (Object.hasOwn(root, "version") && root["version"] !== LOCKFILE_VERSION) {
    c.add("$.version", `unsupported version, this tool reads version ${String(LOCKFILE_VERSION)}`);
  }
  let network: Network | undefined;
  if (isNetwork(root["network"])) network = root["network"];
  else if (Object.hasOwn(root, "network")) c.add("$.network", 'must be "mainnet" or "testnet"');
  const networkId = c.hash("$.networkId", root["networkId"]);
  if (network && networkId !== undefined && networkId !== networkIdOf(NETWORK_PASSPHRASES[network])) {
    c.add("$.networkId", `does not match the ${network} passphrase: the file is for another network`);
  }

  const contracts: ContractEntry[] = [];
  const list = c.array("$.contracts", root["contracts"]);
  const ids = new Set<string>();
  list?.forEach((item, index) => {
    const path = `$.contracts[${String(index)}]`;
    const entry = readContract(c, path, item);
    if (!entry) return;
    if (ids.has(entry.id)) c.add(`${path}.id`, `duplicate contract ${entry.id}`);
    ids.add(entry.id);
    contracts.push(entry);
  });

  if (c.issues.length > 0 || network === undefined || networkId === undefined) {
    throw new LockfileError(c.issues);
  }
  contracts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { version: LOCKFILE_VERSION, network, networkId, contracts };
}

/** Parses lockfile text: rejects invalid JSON, repeated keys and anything outside the schema. */
export function parseLockfile(text: string): Lockfile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new LockfileError([
      { path: "$", message: `not valid JSON: ${error instanceof Error ? error.message : "parse error"}` },
    ]);
  }
  const duplicates = findDuplicateKeys(text);
  if (duplicates.length > 0) {
    throw new LockfileError(duplicates.map((path) => ({ path, message: "repeated key" })));
  }
  return validateLockfile(value);
}

/** The one canonical text of a lockfile: sorted keys, sorted contracts, trailing newline. */
export function serializeLockfile(lockfile: Lockfile): string {
  return canonicalJson(validateLockfile(lockfile));
}

/** An empty lockfile for a network. */
export function emptyLockfile(network: Network): Lockfile {
  return {
    version: LOCKFILE_VERSION,
    network,
    networkId: networkIdOf(NETWORK_PASSPHRASES[network]),
    contracts: [],
  };
}
