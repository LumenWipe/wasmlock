import { canonicalJson, findDuplicateKeys, isRecord } from "./json.ts";
import { isNetwork, NETWORK_PASSPHRASES, networkIdOf, type Network } from "./network.ts";
import { codePointLength, MARKER_ALLOWANCE } from "./untrusted.ts";
import { interfaceDigest, SNAPSHOT_KEYS, type EnumCase, type ErrorItem, type EventItem, type EventParam, type FunctionItem, type Param, type Snapshot, type TypeItem, type UnionCase } from "./snapshot.ts";
import { isContractAddress } from "./strkey.ts";
import { isTypeString } from "./typestring.ts";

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

/** The normalized contract spec. The item shapes are documented in the README and in `snapshot.ts`. */
export type InterfaceSnapshot = Snapshot;

export interface InterfaceRecord {
  /**
   * `sha256:` plus 64 lowercase hex characters, over the canonical JSON of the snapshot. When the
   * snapshot is present the validator recomputes it and rejects a file whose digest differs.
   */
  readonly digest: string;
  readonly snapshot?: InterfaceSnapshot;
}

/** A host function a module imports. Informational: it says nothing about behavior. */
export interface ImportEntry {
  readonly module: string;
  readonly name: string;
}

/**
 * What the lockfile stores of a contract's meta, which is free-form text the contract's admin
 * controls. A key longer than {@link META_KEY_MAX} or a value longer than {@link META_VALUE_MAX}
 * code points is stored truncated, with a visible marker that says how many characters were dropped.
 * At most {@link META_ENTRIES_MAX} entries are stored (keys that record the toolchain, source or
 * build first, then the rest in sorted order), and when more existed one more entry, under
 * {@link META_DROPPED_KEY}, records how many were left out. The validator holds a file to the same
 * bounds, so a hostile contract cannot bloat the lockfile or a pull request.
 */
export const META_KEY_MAX = 256;
export const META_VALUE_MAX = 1024;
export const META_ENTRIES_MAX = 64;
export const META_DROPPED_KEY = "wasmlock.meta.dropped";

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
  /** The module's host imports when pinned, sorted by module then name. */
  readonly imports?: readonly ImportEntry[];
  /**
   * Present, and `true`, when an entry the pin rests on was archived when it was pinned. Absent
   * means it was live; `false` is never written. Informational: `check` compares hashes only.
   */
  readonly archivedWhenPinned?: true;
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
export const FUNCTION_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const U32_MAX = 4_294_967_295;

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

function u32(c: Collector, path: string, value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= U32_MAX) return value;
  if (value === undefined) return undefined;
  c.add(path, "must be an unsigned 32-bit integer");
  return undefined;
}

function typeText(c: Collector, path: string, value: unknown): string | undefined {
  const text = c.string(path, value);
  if (text === undefined) return undefined;
  if (!isTypeString(text)) {
    c.add(path, "is not a canonical type string");
    return undefined;
  }
  return text;
}

/** A list of items read by `read`, with names that must be unique. Undefined if any item is bad. */
function readList<T extends { readonly name: string }>(
  c: Collector,
  path: string,
  value: unknown,
  what: string,
  read: (itemPath: string, item: Record<string, unknown>) => T | undefined,
): T[] | undefined {
  const items = c.array(path, value);
  if (!items) return undefined;
  const issuesBefore = c.issues.length;
  const names = new Set<string>();
  const out: T[] = [];
  items.forEach((item, index) => {
    const itemPath = `${path}[${String(index)}]`;
    const obj = c.record(itemPath, item);
    const entry = obj === undefined ? undefined : read(itemPath, obj);
    if (entry === undefined) return;
    if (names.has(entry.name)) c.add(`${itemPath}.name`, `duplicate ${what} "${entry.name}"`);
    names.add(entry.name);
    out.push(entry);
  });
  return c.issues.length === issuesBefore ? out : undefined;
}

function readParams(c: Collector, path: string, value: unknown, what: string): Param[] | undefined {
  return readList(c, path, value, what, (itemPath, obj) => {
    c.keys(itemPath, obj, ["name", "type"], []);
    const name = c.nonEmptyString(`${itemPath}.name`, obj["name"]);
    const type = typeText(c, `${itemPath}.type`, obj["type"]);
    return name === undefined || type === undefined ? undefined : { name, type };
  });
}

function readEnumCases(c: Collector, path: string, value: unknown): EnumCase[] | undefined {
  return readList(c, path, value, "case", (itemPath, obj) => {
    c.keys(itemPath, obj, ["name", "value"], []);
    const name = c.nonEmptyString(`${itemPath}.name`, obj["name"]);
    const code = u32(c, `${itemPath}.value`, obj["value"]);
    return name === undefined || code === undefined ? undefined : { name, value: code };
  });
}

function readLib(c: Collector, path: string, obj: Record<string, unknown>): { readonly lib?: string } | undefined {
  if (!Object.hasOwn(obj, "lib")) return {};
  const lib = c.nonEmptyString(`${path}.lib`, obj["lib"]);
  return lib === undefined ? undefined : { lib };
}

function readFunction(c: Collector, path: string, obj: Record<string, unknown>): FunctionItem | undefined {
  c.keys(path, obj, ["name", "inputs", "outputs"], []);
  const name = c.nonEmptyString(`${path}.name`, obj["name"]);
  const inputs = readParams(c, `${path}.inputs`, obj["inputs"], "argument");
  const outputs = c.array(`${path}.outputs`, obj["outputs"]);
  const outTypes: string[] = [];
  let outputsOk = outputs !== undefined;
  outputs?.forEach((out, index) => {
    const type = typeText(c, `${path}.outputs[${String(index)}]`, out);
    if (type === undefined) outputsOk = false;
    else outTypes.push(type);
  });
  if (outputs !== undefined && outputs.length > 1) {
    c.add(`${path}.outputs`, "must hold at most one type");
    outputsOk = false;
  }
  if (name === undefined || inputs === undefined || !outputsOk) return undefined;
  return { name, inputs, outputs: outTypes };
}

function readType(c: Collector, path: string, obj: Record<string, unknown>): TypeItem | undefined {
  const kind = obj["kind"];
  if (kind !== "struct" && kind !== "union" && kind !== "enum") {
    c.add(`${path}.kind`, 'must be "struct", "union" or "enum"');
    return undefined;
  }
  const body = kind === "struct" ? "fields" : "cases";
  c.keys(path, obj, ["name", "kind", body], ["lib"]);
  const name = c.nonEmptyString(`${path}.name`, obj["name"]);
  const lib = readLib(c, path, obj);
  if (kind === "struct") {
    const fields = readParams(c, `${path}.fields`, obj["fields"], "field");
    if (name === undefined || lib === undefined || fields === undefined) return undefined;
    return { name, kind, ...lib, fields };
  }
  if (kind === "enum") {
    const cases = readEnumCases(c, `${path}.cases`, obj["cases"]);
    if (name === undefined || lib === undefined || cases === undefined) return undefined;
    return { name, kind, ...lib, cases };
  }
  const cases = readList<UnionCase>(c, `${path}.cases`, obj["cases"], "case", (casePath, item) => {
    c.keys(casePath, item, ["name", "types"], []);
    const caseName = c.nonEmptyString(`${casePath}.name`, item["name"]);
    const list = c.array(`${casePath}.types`, item["types"]);
    const types: string[] = [];
    let ok = list !== undefined;
    list?.forEach((entry, index) => {
      const type = typeText(c, `${casePath}.types[${String(index)}]`, entry);
      if (type === undefined) ok = false;
      else types.push(type);
    });
    return caseName === undefined || !ok ? undefined : { name: caseName, types };
  });
  if (name === undefined || lib === undefined || cases === undefined) return undefined;
  return { name, kind, ...lib, cases };
}

function readError(c: Collector, path: string, obj: Record<string, unknown>): ErrorItem | undefined {
  c.keys(path, obj, ["name", "cases"], ["lib"]);
  const name = c.nonEmptyString(`${path}.name`, obj["name"]);
  const lib = readLib(c, path, obj);
  const cases = readEnumCases(c, `${path}.cases`, obj["cases"]);
  if (name === undefined || lib === undefined || cases === undefined) return undefined;
  return { name, ...lib, cases };
}

function readEvent(c: Collector, path: string, obj: Record<string, unknown>): EventItem | undefined {
  c.keys(path, obj, ["name", "prefixTopics", "dataFormat", "params"], ["lib"]);
  const name = c.nonEmptyString(`${path}.name`, obj["name"]);
  const lib = readLib(c, path, obj);
  const topics = c.array(`${path}.prefixTopics`, obj["prefixTopics"]);
  const prefixTopics: string[] = [];
  let topicsOk = topics !== undefined;
  topics?.forEach((topic, index) => {
    const text = c.string(`${path}.prefixTopics[${String(index)}]`, topic);
    if (text === undefined) topicsOk = false;
    else prefixTopics.push(text);
  });
  const format = obj["dataFormat"];
  const formatOk = format === "single-value" || format === "vec" || format === "map";
  if (!formatOk && Object.hasOwn(obj, "dataFormat")) c.add(`${path}.dataFormat`, 'must be "single-value", "vec" or "map"');
  const params = readList<EventParam>(c, `${path}.params`, obj["params"], "parameter", (paramPath, item) => {
    c.keys(paramPath, item, ["name", "type", "location"], []);
    const paramName = c.nonEmptyString(`${paramPath}.name`, item["name"]);
    const type = typeText(c, `${paramPath}.type`, item["type"]);
    const location = item["location"];
    const locationOk = location === "topic" || location === "data";
    if (!locationOk && Object.hasOwn(item, "location")) c.add(`${paramPath}.location`, 'must be "topic" or "data"');
    if (paramName === undefined || type === undefined || !locationOk) return undefined;
    return { name: paramName, type, location };
  });
  if (
    name === undefined ||
    lib === undefined ||
    !topicsOk ||
    !formatOk ||
    params === undefined
  ) {
    return undefined;
  }
  return { name, ...lib, prefixTopics, dataFormat: format, params };
}

function readSnapshot(c: Collector, path: string, value: unknown): InterfaceSnapshot | undefined {
  const obj = c.record(path, value);
  if (!obj) return undefined;
  c.keys(path, obj, SNAPSHOT_KEYS, []);
  const functions = readList(c, `${path}.functions`, obj["functions"], "function", (p, o) => readFunction(c, p, o));
  const types = readList(c, `${path}.types`, obj["types"], "type", (p, o) => readType(c, p, o));
  const errors = readList(c, `${path}.errors`, obj["errors"], "error enum", (p, o) => readError(c, p, o));
  const events = readList(c, `${path}.events`, obj["events"], "event", (p, o) => readEvent(c, p, o));
  if (functions === undefined || types === undefined || errors === undefined || events === undefined) return undefined;
  const clash = types.find((item) => errors.some((error) => error.name === item.name));
  if (clash !== undefined) {
    c.add(`${path}.errors`, `"${clash.name}" is defined as both a type and an error enum`);
    return undefined;
  }
  return { functions, types, errors, events };
}

/** What the top-level `snapshots` table holds while a file is read. */
interface SnapshotTable {
  /** Every key present, valid or not, so an orphan or a double copy is reported once. */
  readonly keys: ReadonlySet<string>;
  /** The snapshots that passed validation and whose digest matches their key. */
  readonly snapshots: ReadonlyMap<string, InterfaceSnapshot>;
}

const NO_TABLE: SnapshotTable = { keys: new Set(), snapshots: new Map() };

function readInterface(c: Collector, path: string, value: unknown, table: SnapshotTable): InterfaceRecord | undefined {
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
  if (Object.hasOwn(obj, "snapshot") && table.keys.has(digest)) {
    c.add(`${path}.snapshot`, "is also stored under $.snapshots: keep one copy, the one in the table");
    return undefined;
  }
  if (Object.hasOwn(obj, "snapshot") && snapshot === undefined) return undefined;
  if (snapshot === undefined) {
    const shared = table.snapshots.get(digest);
    return shared === undefined ? { digest } : { digest, snapshot: shared };
  }
  const expected = interfaceDigest(snapshot);
  if (digest !== expected) {
    c.add(`${path}.digest`, `does not match the snapshot: expected ${expected}`);
    return undefined;
  }
  return { digest, snapshot };
}

/**
 * Reads `snapshots`, the table of interface snapshots keyed by their digest. Every snapshot is held
 * to the shape of an inline one and its digest is recomputed and must equal its key. The table
 * cannot hold more snapshots than the file has contracts, which is checked before any of them is
 * read, so a hostile file cannot make the validator hash more than the file's own size.
 */
function readSnapshotTable(c: Collector, value: unknown, contractCount: number): SnapshotTable {
  const path = "$.snapshots";
  const obj = c.record(path, value);
  if (!obj) return NO_TABLE;
  const keys = Object.keys(obj);
  if (keys.length > contractCount) {
    c.add(path, `holds ${String(keys.length)} snapshots for ${String(contractCount)} contracts: at most one per contract`);
    return { keys: new Set(keys), snapshots: new Map() };
  }
  const snapshots = new Map<string, InterfaceSnapshot>();
  for (const key of keys) {
    const keyPath = `${path}[${JSON.stringify(key)}]`;
    if (!DIGEST.test(key)) {
      c.add(keyPath, "the key must be sha256: followed by 64 lowercase hex characters");
      continue;
    }
    const snapshot = readSnapshot(c, keyPath, obj[key]);
    if (snapshot === undefined) continue;
    const expected = interfaceDigest(snapshot);
    if (key !== expected) {
      c.add(keyPath, `does not match its key: the digest of this snapshot is ${expected}`);
      continue;
    }
    snapshots.set(key, snapshot);
  }
  return { keys: new Set(keys), snapshots };
}

function readImports(c: Collector, path: string, value: unknown): readonly ImportEntry[] | undefined {
  const items = c.array(path, value);
  if (!items) return undefined;
  const seen = new Set<string>();
  const out: ImportEntry[] = [];
  items.forEach((item, index) => {
    const itemPath = `${path}[${String(index)}]`;
    const obj = c.record(itemPath, item);
    if (!obj) return;
    c.keys(itemPath, obj, ["module", "name"], []);
    const module = c.string(`${itemPath}.module`, obj["module"]);
    const name = c.string(`${itemPath}.name`, obj["name"]);
    if (module === undefined || name === undefined) return;
    const id = JSON.stringify([module, name]);
    if (seen.has(id)) c.add(itemPath, `duplicate import ${module}.${name}`);
    seen.add(id);
    out.push({ module, name });
  });
  return out.sort((a, b) => (a.module < b.module ? -1 : a.module > b.module ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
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
  if (items.length > META_ENTRIES_MAX + 1) c.add(path, `holds more than ${String(META_ENTRIES_MAX)} entries`);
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
    if (codePointLength(key) > META_KEY_MAX + MARKER_ALLOWANCE) c.add(`${itemPath}.key`, `is longer than ${String(META_KEY_MAX)} characters`);
    if (codePointLength(val) > META_VALUE_MAX + MARKER_ALLOWANCE) c.add(`${itemPath}.value`, `is longer than ${String(META_VALUE_MAX)} characters`);
    if (seen.has(key)) c.add(`${itemPath}.key`, `duplicate key "${key}"`);
    seen.add(key);
    out.push({ key, value: val });
  });
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function readContract(c: Collector, path: string, value: unknown, table: SnapshotTable): ContractEntry | undefined {
  const obj = c.record(path, value);
  if (!obj) return undefined;
  c.keys(
    path,
    obj,
    ["id", "reach", "wasmHash", "codeLedgerHint", "instanceLedgerHint", "pinnedAt", "interface"],
    ["label", "meta", "imports", "uses", "pending", "archivedWhenPinned"],
  );
  const id = c.contractId(`${path}.id`, obj["id"]);
  const label = Object.hasOwn(obj, "label") ? c.nonEmptyString(`${path}.label`, obj["label"]) : undefined;
  const reach = readReach(c, `${path}.reach`, obj["reach"]);
  const wasmHash = c.hash(`${path}.wasmHash`, obj["wasmHash"]);
  const codeLedgerHint = c.positiveInt(`${path}.codeLedgerHint`, obj["codeLedgerHint"]);
  const instanceLedgerHint = c.positiveInt(`${path}.instanceLedgerHint`, obj["instanceLedgerHint"]);
  const pinnedAt = c.positiveInt(`${path}.pinnedAt`, obj["pinnedAt"]);
  const iface = readInterface(c, `${path}.interface`, obj["interface"], table);
  const meta = Object.hasOwn(obj, "meta") ? readMeta(c, `${path}.meta`, obj["meta"]) : undefined;
  const imports = Object.hasOwn(obj, "imports") ? readImports(c, `${path}.imports`, obj["imports"]) : undefined;
  const uses = Object.hasOwn(obj, "uses")
    ? readNames(c, `${path}.uses`, obj["uses"], FUNCTION_NAME, "function name")
    : undefined;
  const pending = Object.hasOwn(obj, "pending")
    ? readNames(c, `${path}.pending`, obj["pending"], /^[a-z][a-z0-9-]{0,63}$/, "rule name")
    : undefined;

  let archivedWhenPinned: true | undefined;
  if (Object.hasOwn(obj, "archivedWhenPinned")) {
    if (obj["archivedWhenPinned"] === true) archivedWhenPinned = true;
    else c.add(`${path}.archivedWhenPinned`, "must be true when present; leave it out for a contract that was live");
  }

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
    ...(imports !== undefined && { imports }),
    ...(uses !== undefined && { uses }),
    ...(pending !== undefined && { pending }),
    ...(archivedWhenPinned !== undefined && { archivedWhenPinned }),
  };
}

/** Validates an already-parsed value. Throws {@link LockfileError} listing every problem found. */
export function validateLockfile(value: unknown): Lockfile {
  const c = new Collector();
  const root = c.record("$", value);
  if (!root) throw new LockfileError(c.issues);
  c.keys("$", root, ["version", "network", "networkId", "contracts"], ["snapshots"]);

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

  const list = c.array("$.contracts", root["contracts"]);
  const table = Object.hasOwn(root, "snapshots") ? readSnapshotTable(c, root["snapshots"], list?.length ?? 0) : NO_TABLE;
  const read: ContractEntry[] = [];
  const ids = new Set<string>();
  const referenced = new Set<string>();
  list?.forEach((item, index) => {
    const path = `$.contracts[${String(index)}]`;
    const entry = readContract(c, path, item, table);
    if (!entry) return;
    if (ids.has(entry.id)) c.add(`${path}.id`, `duplicate contract ${entry.id}`);
    ids.add(entry.id);
    referenced.add(entry.interface.digest);
    read.push(entry);
  });
  for (const key of table.keys) {
    if (DIGEST.test(key) && !referenced.has(key) && list !== undefined && read.length === list.length) {
      c.add(`$.snapshots[${JSON.stringify(key)}]`, "is not referenced by any contract: remove it");
    }
  }
  const contracts = shareSnapshots(read);

  if (c.issues.length > 0 || network === undefined || networkId === undefined) {
    throw new LockfileError(c.issues);
  }
  contracts.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { version: LOCKFILE_VERSION, network, networkId, contracts };
}

/**
 * A snapshot depends only on its digest, so every entry with a digest gets the snapshot any entry
 * or the table holds for it. A legacy file and its migrated form therefore read the same.
 */
function shareSnapshots(entries: readonly ContractEntry[]): ContractEntry[] {
  const known = new Map<string, InterfaceSnapshot>();
  for (const entry of entries) {
    if (entry.interface.snapshot !== undefined) known.set(entry.interface.digest, entry.interface.snapshot);
  }
  return entries.map((entry) => {
    const snapshot = known.get(entry.interface.digest);
    if (snapshot === undefined || entry.interface.snapshot !== undefined) return entry;
    return { ...entry, interface: { digest: entry.interface.digest, snapshot } };
  });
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

/**
 * The one canonical text of a lockfile: sorted keys, sorted contracts, trailing newline. Every
 * snapshot is stored once under `snapshots`, keyed by its digest, and the entries hold only the
 * digest, so contracts that share an interface share one copy and a legacy file is migrated.
 */
export function serializeLockfile(lockfile: Lockfile): string {
  const valid = validateLockfile(lockfile);
  const snapshots: Record<string, InterfaceSnapshot> = {};
  for (const entry of valid.contracts) {
    if (entry.interface.snapshot !== undefined) snapshots[entry.interface.digest] = entry.interface.snapshot;
  }
  const contracts = valid.contracts.map((entry) => ({ ...entry, interface: { digest: entry.interface.digest } }));
  return canonicalJson({
    version: valid.version,
    network: valid.network,
    networkId: valid.networkId,
    contracts,
    ...(Object.keys(snapshots).length > 0 && { snapshots }),
  });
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
