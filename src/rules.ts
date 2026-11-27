import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Address } from "@stellar/stellar-sdk/base";
import { ConfigError } from "./config.ts";
import { findDuplicateKeys, isRecord } from "./json.ts";

/**
 * Pending-upgrade rules. A rule is data: it names instance storage keys to read, how to decode
 * each one, which key is the candidate code hash, which is the deadline, and when the rule fires.
 * There are no scripts, no expressions and no network targets in it, so a rules file can only
 * change what is looked for in a contract's own instance storage, never what the tool does.
 *
 * Only INSTANCE storage is read in this version. Persistent and temporary storage are out of
 * scope: they need one more ledger read per key, and no rule here can ask for one.
 */

export const RULES_FILE_NAME = "wasmlock.rules.json";
export const RULES_VERSION = 1;
export const MAX_RULES = 50;
export const MAX_KEYS_PER_RULE = 8;
export const MAX_KEY_PARTS = 8;
/** The most bytes a rules file may hold. */
export const MAX_RULES_FILE_BYTES = 65_536;
export const MAX_DESCRIPTION_CHARS = 200;

export const RULE_NAME = /^[a-z][a-z0-9-]{0,63}$/;
const KEY_NAME = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
/** The characters a Soroban Symbol may hold, at most 32 of them. */
const SYMBOL = /^[A-Za-z0-9_]{1,32}$/;

/** What a value is decoded as. `hash` is 32 bytes, printed as lowercase hex; 128 bit integers are decimal strings. */
export const VALUE_TYPES = ["u32", "u64", "i128", "u128", "bool", "address", "hash", "string", "symbol"] as const;
export type ValueType = (typeof VALUE_TYPES)[number];

const FIRES_NONZERO_TYPES: ReadonlySet<ValueType> = new Set(["u32", "u64", "i128", "u128", "bool"]);
const DEADLINE_TYPES: ReadonlySet<ValueType> = new Set(["u32", "u64"]);

export type KeyPart =
  | { readonly kind: "symbol"; readonly value: string }
  | { readonly kind: "u32"; readonly value: number }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "address"; readonly value: string };

/**
 * A storage key. A plain string in the rules file is a Soroban enum unit variant: an ScVal Vec of
 * one Symbol (what `#[contracttype]` makes of `Key::Name`). `{ "symbol": "name" }` is a bare Symbol
 * key and `{ "vec": [...] }` a Vec of simple parts.
 */
export type KeySpec =
  | { readonly kind: "symbol"; readonly name: string }
  | { readonly kind: "vec"; readonly parts: readonly KeyPart[] };

export interface KeyRead {
  /** The name the rule refers to this key by, and the name its decoded value is reported under. */
  readonly name: string;
  readonly spec: KeySpec;
  readonly type: ValueType;
  /** A canonical text of `spec`: two keys match exactly when their fingerprints are equal. */
  readonly fingerprint: string;
}

export type FireWhen = "nonzero" | "present";

export interface Rule {
  readonly name: string;
  readonly description?: string;
  readonly keys: readonly KeyRead[];
  /** The name of the key (a `hash`) that holds the code hash the contract will run. */
  readonly candidate?: string;
  /** The name of the key (a `u32` or `u64`) that holds the unix time, in seconds, the upgrade can be applied at. */
  readonly deadline?: string;
  readonly fires: { readonly key: string; readonly when: FireWhen };
}

export interface RulesIssue {
  readonly path: string;
  readonly message: string;
}

export class RulesError extends Error {
  readonly issues: readonly RulesIssue[];

  constructor(issues: readonly RulesIssue[], source = "rules") {
    super(`invalid ${source}:\n${issues.map((issue) => `  ${issue.path}: ${issue.message}`).join("\n")}`);
    this.name = "RulesError";
    this.issues = issues;
  }
}

/** The fingerprint of a key part, the same text for a rule's part and for the ledger's ScVal. */
export function partFingerprint(part: KeyPart): string {
  switch (part.kind) {
    case "symbol":
      return `S:${part.value}`;
    case "u32":
      return `U:${String(part.value)}`;
    case "bool":
      return `B:${part.value ? "1" : "0"}`;
    case "address":
      return `A:${part.value}`;
  }
}

export function specFingerprint(spec: KeySpec): string {
  return spec.kind === "symbol" ? `S:${spec.name}` : `V[${spec.parts.map(partFingerprint).join(",")}]`;
}

export class Issues {
  readonly list: RulesIssue[] = [];

  add(path: string, message: string): void {
    this.list.push({ path, message });
  }

  /** Rejects keys outside the format, so a typo never silently drops a field. */
  keys(path: string, obj: Record<string, unknown>, required: readonly string[], optional: readonly string[]): void {
    for (const key of required) if (!Object.hasOwn(obj, key)) this.add(`${path}.${key}`, "is required");
    for (const key of Object.keys(obj)) {
      if (!required.includes(key) && !optional.includes(key)) this.add(`${path}.${key}`, "is not a known field");
    }
  }
}

function readPart(issues: Issues, path: string, value: unknown): KeyPart | undefined {
  if (typeof value === "string") {
    if (!SYMBOL.test(value)) {
      issues.add(path, "a text part is a Symbol: 1 to 32 characters from A-Z, a-z, 0-9 and _");
      return undefined;
    }
    return { kind: "symbol", value };
  }
  if (!isRecord(value)) {
    issues.add(path, 'must be a Symbol text or one of { "u32": n }, { "bool": b }, { "address": "G..." or "C..." }');
    return undefined;
  }
  const names = Object.keys(value);
  const [name] = names;
  if (names.length !== 1 || name === undefined) {
    issues.add(path, "must have exactly one field");
    return undefined;
  }
  const inner = value[name];
  if (name === "u32") {
    if (typeof inner === "number" && Number.isInteger(inner) && inner >= 0 && inner <= 4_294_967_295) return { kind: "u32", value: inner };
    issues.add(`${path}.u32`, "must be a whole number from 0 to 4294967295");
    return undefined;
  }
  if (name === "bool") {
    if (typeof inner === "boolean") return { kind: "bool", value: inner };
    issues.add(`${path}.bool`, "must be true or false");
    return undefined;
  }
  if (name === "address") {
    if (typeof inner === "string" && /^[GC]/.test(inner)) {
      try {
        return { kind: "address", value: new Address(inner).toString() };
      } catch {
        // reported below
      }
    }
    issues.add(`${path}.address`, "must be a valid G or C address");
    return undefined;
  }
  issues.add(`${path}.${name}`, "is not a known part type (u32, bool, address)");
  return undefined;
}

function readSpec(issues: Issues, path: string, value: unknown): KeySpec | undefined {
  if (typeof value === "string") {
    if (!SYMBOL.test(value)) {
      issues.add(path, "an enum variant name is 1 to 32 characters from A-Z, a-z, 0-9 and _");
      return undefined;
    }
    return { kind: "vec", parts: [{ kind: "symbol", value }] };
  }
  if (!isRecord(value)) {
    issues.add(path, 'must be a variant name or one of { "symbol": "name" }, { "vec": [parts] }');
    return undefined;
  }
  const names = Object.keys(value);
  const [name] = names;
  if (names.length !== 1 || name === undefined) {
    issues.add(path, "must have exactly one field, symbol or vec");
    return undefined;
  }
  const inner = value[name];
  if (name === "symbol") {
    if (typeof inner === "string" && SYMBOL.test(inner)) return { kind: "symbol", name: inner };
    issues.add(`${path}.symbol`, "must be 1 to 32 characters from A-Z, a-z, 0-9 and _");
    return undefined;
  }
  if (name === "vec") {
    if (!Array.isArray(inner)) {
      issues.add(`${path}.vec`, "must be an array");
      return undefined;
    }
    const items = inner as readonly unknown[];
    if (items.length < 1 || items.length > MAX_KEY_PARTS) {
      issues.add(`${path}.vec`, `must hold 1 to ${String(MAX_KEY_PARTS)} parts`);
      return undefined;
    }
    const parts: KeyPart[] = [];
    items.forEach((item, index) => {
      const part = readPart(issues, `${path}.vec[${String(index)}]`, item);
      if (part !== undefined) parts.push(part);
    });
    return parts.length === items.length ? { kind: "vec", parts } : undefined;
  }
  issues.add(`${path}.${name}`, "is not a known key form (symbol, vec)");
  return undefined;
}

function isValueType(value: unknown): value is ValueType {
  return typeof value === "string" && (VALUE_TYPES as readonly string[]).includes(value);
}

/** Validates one rule. Pushes every problem found to `issues`; returns the rule only when there is none. */
export function readRule(issues: Issues, path: string, value: unknown): Rule | undefined {
  const before = issues.list.length;
  if (!isRecord(value)) {
    issues.add(path, "must be an object");
    return undefined;
  }
  issues.keys(path, value, ["name", "keys", "fires"], ["description", "candidate", "deadline"]);

  const name = value["name"];
  if (typeof name !== "string" || !RULE_NAME.test(name)) {
    if (Object.hasOwn(value, "name")) issues.add(`${path}.name`, "must match [a-z][a-z0-9-]{0,63}");
  }
  let description: string | undefined;
  if (Object.hasOwn(value, "description")) {
    const text = value["description"];
    if (typeof text !== "string" || text.length > MAX_DESCRIPTION_CHARS) {
      issues.add(`${path}.description`, `must be a string of at most ${String(MAX_DESCRIPTION_CHARS)} characters`);
    } else description = text;
  }

  const keys: KeyRead[] = [];
  const names = new Set<string>();
  const fingerprints = new Set<string>();
  const list = value["keys"];
  if (Object.hasOwn(value, "keys")) {
    if (!Array.isArray(list)) issues.add(`${path}.keys`, "must be an array");
    else {
      const items = list as readonly unknown[];
      if (items.length < 1 || items.length > MAX_KEYS_PER_RULE) {
        issues.add(`${path}.keys`, `must hold 1 to ${String(MAX_KEYS_PER_RULE)} keys`);
      } else {
        items.forEach((item, index) => {
          const keyPath = `${path}.keys[${String(index)}]`;
          if (!isRecord(item)) {
            issues.add(keyPath, "must be an object");
            return;
          }
          issues.keys(keyPath, item, ["name", "key", "type"], []);
          const keyName = item["name"];
          let nameOk = false;
          if (typeof keyName === "string" && KEY_NAME.test(keyName)) {
            if (names.has(keyName)) issues.add(`${keyPath}.name`, `duplicate key name "${keyName}"`);
            else nameOk = true;
            names.add(keyName);
          } else if (Object.hasOwn(item, "name")) issues.add(`${keyPath}.name`, "must match [A-Za-z][A-Za-z0-9_]{0,31}");
          const type = item["type"];
          if (Object.hasOwn(item, "type") && !isValueType(type)) issues.add(`${keyPath}.type`, `must be one of ${VALUE_TYPES.join(", ")}`);
          const spec = Object.hasOwn(item, "key") ? readSpec(issues, `${keyPath}.key`, item["key"]) : undefined;
          if (spec === undefined || !nameOk || !isValueType(type)) return;
          const fingerprint = specFingerprint(spec);
          if (fingerprints.has(fingerprint)) {
            issues.add(`${keyPath}.key`, "repeats the key of another entry of this rule");
            return;
          }
          fingerprints.add(fingerprint);
          keys.push({ name: keyName as string, spec, type, fingerprint });
        });
      }
    }
  }
  const typeOf = new Map(keys.map((key) => [key.name, key.type]));

  const named = (field: "candidate" | "deadline", allowed: ReadonlySet<ValueType>, what: string): string | undefined => {
    if (!Object.hasOwn(value, field)) return undefined;
    const ref = value[field];
    const type = typeof ref === "string" ? typeOf.get(ref) : undefined;
    if (type === undefined) {
      issues.add(`${path}.${field}`, "must name a key of this rule");
      return undefined;
    }
    if (!allowed.has(type)) {
      issues.add(`${path}.${field}`, `must name a key of type ${what}`);
      return undefined;
    }
    return ref as string;
  };
  const candidate = named("candidate", new Set<ValueType>(["hash"]), "hash");
  const deadline = named("deadline", DEADLINE_TYPES, "u32 or u64");

  let fires: Rule["fires"] | undefined;
  if (Object.hasOwn(value, "fires")) {
    const raw = value["fires"];
    if (!isRecord(raw)) issues.add(`${path}.fires`, "must be an object");
    else {
      issues.keys(`${path}.fires`, raw, ["key", "when"], []);
      const key = raw["key"];
      const when = raw["when"];
      const type = typeof key === "string" ? typeOf.get(key) : undefined;
      if (Object.hasOwn(raw, "key") && type === undefined) issues.add(`${path}.fires.key`, "must name a key of this rule");
      if (Object.hasOwn(raw, "when") && when !== "nonzero" && when !== "present") issues.add(`${path}.fires.when`, 'must be "nonzero" or "present"');
      if (type !== undefined && when === "nonzero" && !FIRES_NONZERO_TYPES.has(type)) {
        issues.add(`${path}.fires.when`, '"nonzero" applies to u32, u64, i128, u128 and bool keys only');
      } else if (type !== undefined && typeof key === "string" && (when === "nonzero" || when === "present")) {
        fires = { key, when };
      }
    }
  }

  if (issues.list.length > before || typeof name !== "string" || fires === undefined) return undefined;
  return {
    name,
    ...(description !== undefined && { description }),
    keys,
    ...(candidate !== undefined && { candidate }),
    ...(deadline !== undefined && { deadline }),
    fires,
  };
}

/** Validates an already-parsed rules file. Throws {@link RulesError} listing every problem found. */
export function validateRules(value: unknown, source = "rules file"): readonly Rule[] {
  const issues = new Issues();
  if (!isRecord(value)) {
    issues.add("$", "must be an object");
    throw new RulesError(issues.list, source);
  }
  issues.keys("$", value, ["version", "rules"], []);
  if (Object.hasOwn(value, "version") && value["version"] !== RULES_VERSION) {
    issues.add("$.version", `unsupported version, this tool reads version ${String(RULES_VERSION)}`);
  }
  const rules: Rule[] = [];
  const list = value["rules"];
  if (Object.hasOwn(value, "rules")) {
    if (!Array.isArray(list)) issues.add("$.rules", "must be an array");
    else {
      const items = list as readonly unknown[];
      if (items.length > MAX_RULES) issues.add("$.rules", `holds ${String(items.length)} rules, at most ${String(MAX_RULES)} are allowed`);
      else {
        const seen = new Set<string>();
        items.forEach((item, index) => {
          const path = `$.rules[${String(index)}]`;
          const rule = readRule(issues, path, item);
          if (rule === undefined) return;
          if (PRESETS.has(rule.name)) issues.add(`${path}.name`, `"${rule.name}" is the name of a built-in preset and cannot be reused`);
          else if (seen.has(rule.name)) issues.add(`${path}.name`, `duplicate rule name "${rule.name}"`);
          else {
            seen.add(rule.name);
            rules.push(rule);
          }
        });
      }
    }
  }
  if (issues.list.length > 0) throw new RulesError(issues.list, source);
  return rules;
}

/** Parses rules file text: rejects invalid JSON, repeated keys and anything outside the format. */
export function parseRules(text: string, source = "rules file"): readonly Rule[] {
  if (Buffer.byteLength(text, "utf8") > MAX_RULES_FILE_BYTES) {
    throw new RulesError([{ path: "$", message: `the file is larger than ${String(MAX_RULES_FILE_BYTES)} bytes` }], source);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RulesError([{ path: "$", message: `not valid JSON: ${error instanceof Error ? error.message : "parse error"}` }], source);
  }
  const duplicates = findDuplicateKeys(text);
  if (duplicates.length > 0) throw new RulesError(duplicates.map((path) => ({ path, message: "repeated key" })), source);
  return validateRules(value, source);
}

/** The built-in presets, as data, written in the rules file format and validated by the same code. */
export const PRESET_DATA: readonly unknown[] = [
  {
    name: "aquarius-timelock",
    description:
      "Two step upgrade: commit_upgrade writes the new code hash to FutureWASM and a deadline to UpgradeDeadline, apply_upgrade runs it later.",
    keys: [
      { name: "UpgradeDeadline", key: "UpgradeDeadline", type: "u64" },
      { name: "FutureWASM", key: "FutureWASM", type: "hash" },
    ],
    candidate: "FutureWASM",
    deadline: "UpgradeDeadline",
    fires: { key: "UpgradeDeadline", when: "nonzero" },
  },
];

function buildPresets(): ReadonlyMap<string, Rule> {
  const issues = new Issues();
  const out = new Map<string, Rule>();
  PRESET_DATA.forEach((source, index) => {
    const rule = readRule(issues, `$.presets[${String(index)}]`, source);
    if (rule !== undefined) out.set(rule.name, rule);
  });
  if (issues.list.length > 0) throw new RulesError(issues.list, "built-in presets");
  return out;
}

export const PRESETS: ReadonlyMap<string, Rule> = buildPresets();

/**
 * The rules the lockfile names, resolved against the presets and the user rules. Throws
 * `ConfigError` (a usage error) naming the first name that resolves to neither. Called before any
 * network read.
 */
export function resolveRules(
  contracts: readonly { readonly id: string; readonly pending?: readonly string[] }[],
  userRules: readonly Rule[],
): ReadonlyMap<string, Rule> {
  const user = new Map(userRules.map((rule) => [rule.name, rule]));
  const resolved = new Map<string, Rule>();
  for (const contract of contracts) {
    for (const name of contract.pending ?? []) {
      const rule = PRESETS.get(name) ?? user.get(name);
      if (rule === undefined) {
        throw new ConfigError(
          `${contract.id} names the pending rule "${name}", which is neither a built-in preset (${[...PRESETS.keys()].join(", ")}) nor a rule in ${RULES_FILE_NAME}`,
        );
      }
      resolved.set(name, rule);
    }
  }
  return resolved;
}

/**
 * Loads the user rules: the file `--rules` names, else `wasmlock.rules.json` next to the lockfile
 * when it exists, else none. A file named by `--rules` must exist. The path is never read from the
 * lockfile.
 */
export function loadRules(lockfilePath: string, rulesFlag: string | undefined): readonly Rule[] {
  const path = rulesFlag ?? join(dirname(lockfilePath), RULES_FILE_NAME);
  if (rulesFlag === undefined && !existsSync(path)) return [];
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    throw new ConfigError(`${path} cannot be read`);
  }
  if (size > MAX_RULES_FILE_BYTES) throw new ConfigError(`${path} is larger than ${String(MAX_RULES_FILE_BYTES)} bytes`);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    throw new ConfigError(`${path} cannot be read`);
  }
  try {
    return parseRules(text, path);
  } catch (error) {
    if (error instanceof RulesError) throw new ConfigError(error.message);
    throw error;
  }
}
