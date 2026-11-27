import { Address, type xdr } from "@stellar/stellar-sdk/base";
import { MAX_KEY_PARTS, partFingerprint, type KeyPart, type Rule, type ValueType } from "./rules.ts";

/**
 * Evaluates pending-upgrade rules against the instance storage of one contract. Pure: it reads
 * nothing, it only looks at the storage entries it is given.
 */

/** Printed with every pending report, in every format. */
export const PENDING_STATEMENT =
  "This is a signal, not a guarantee. The admin can revert the upgrade, or the contract can allow an emergency path that applies it " +
  "before the deadline, and a contract that exposes no such state in its instance storage gives no notice at all: some protocols upgrade in one step.";

/** A value as reported: 128 bit integers and hashes are strings, so nothing is rounded. */
export type DecodedValue = string | boolean;

export type OutcomeState = "pending" | "idle" | "absent" | "unreadable";

export interface RuleOutcome {
  readonly rule: string;
  /**
   * `pending`: the rule fired. `idle`: its keys are there and it did not fire. `absent`: none of
   * its keys is in the instance storage. `unreadable`: a key is there but cannot be understood.
   */
  readonly state: OutcomeState;
  /** Why the state is `unreadable`, or why a firing rule was held back. Null otherwise. */
  readonly reason: string | null;
  /** The code hash the contract will run, from the rule's candidate key. Null when the rule has none or it is not set. */
  readonly candidateHash: string | null;
  /** Unix seconds, from the rule's deadline key. */
  readonly deadline: number | null;
  /** Deadline minus the ledger close time, in seconds: negative when the deadline has passed. Null when either is unknown. */
  readonly secondsLeft: number | null;
  /** True when the ledger close time is at or after the deadline. Null when either is unknown. */
  readonly canBeAppliedNow: boolean | null;
  /** The decoded value of every key of the rule that is in the storage, by key name. */
  readonly values: Readonly<Record<string, DecodedValue>>;
}

export interface PendingState {
  /** The close time of the latest ledger the RPC reported, in unix seconds. Null when it did not report one. */
  readonly ledgerCloseTime: number | null;
  readonly rules: readonly RuleOutcome[];
  /** Things the reader should know: keys that are absent, a close time that could not be read. */
  readonly notes: readonly string[];
  /** Present when a rule fired. */
  readonly statement?: string;
}

/** Marks a storage key that appears twice, so a rule that needs it cannot be answered. */
const DUPLICATE = Symbol("duplicate");
type Slot = xdr.ScVal | typeof DUPLICATE;

/**
 * The text that identifies a storage key, equal to {@link specFingerprint} of the rule key it
 * matches. Null for a key shape no rule can name (a map, a number, a Vec of more than the allowed
 * parts or of parts that are not simple), which are skipped.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function keyFingerprint(key: xdr.ScVal): string | null {
  if (key.type === "scvSymbol") {
    const text = symbolText(key.sym);
    return text === null ? null : `S:${text}`;
  }
  if (key.type !== "scvVec" || key.vec === null || key.vec.length === 0 || key.vec.length > MAX_KEY_PARTS) return null;
  const parts: string[] = [];
  for (const item of key.vec) {
    const part = partOf(item);
    if (part === null) return null;
    parts.push(partFingerprint(part));
  }
  return `V[${parts.join(",")}]`;
}

function symbolText(sym: { toStringStrict(): string }): string | null {
  try {
    return sym.toStringStrict();
  } catch {
    return null;
  }
}

function partOf(item: xdr.ScVal): KeyPart | null {
  switch (item.type) {
    case "scvSymbol": {
      const value = symbolText(item.sym);
      return value === null ? null : { kind: "symbol", value };
    }
    case "scvU32":
      return { kind: "u32", value: item.u32 };
    case "scvBool":
      return { kind: "bool", value: item.b };
    case "scvAddress":
      return { kind: "address", value: Address.fromScAddress(item.address).toString() };
    default:
      return null;
  }
}

/**
 * Indexes the storage by fingerprint, once: matching a rule key is then one Map lookup, never a
 * scan of the storage.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function indexStorage(storage: readonly xdr.ScMapEntry[]): ReadonlyMap<string, Slot> {
  const index = new Map<string, Slot>();
  for (const entry of storage) {
    const fingerprint = keyFingerprint(entry.key);
    if (fingerprint === null) continue;
    index.set(fingerprint, index.has(fingerprint) ? DUPLICATE : entry.val);
  }
  return index;
}

const MAX_STRING_CHARS = 256;
const MAX_UNIX_SECONDS = 8_640_000_000_000;

class Undecodable extends Error {}

const found = (val: xdr.ScVal): string => val.type.replace(/^scv/, "").toLowerCase();

function decodeValue(val: xdr.ScVal, type: ValueType): DecodedValue {
  const wrong = (): never => {
    throw new Undecodable(`expected ${type}, found ${found(val)}`);
  };
  switch (type) {
    case "u32":
      return val.type === "scvU32" ? String(val.u32) : wrong();
    case "u64":
      return val.type === "scvU64" ? val.u64.toString() : wrong();
    case "u128":
      return val.type === "scvU128" ? ((val.u128.hi << 64n) | val.u128.lo).toString() : wrong();
    case "i128":
      return val.type === "scvI128" ? (val.i128.hi * (1n << 64n) + val.i128.lo).toString() : wrong();
    case "bool":
      return val.type === "scvBool" ? val.b : wrong();
    case "address":
      return val.type === "scvAddress" ? Address.fromScAddress(val.address).toString() : wrong();
    case "hash": {
      if (val.type !== "scvBytes") return wrong();
      const bytes = val.bytes.toBytes();
      if (bytes.length !== 32) throw new Undecodable(`expected a 32-byte hash, found ${String(bytes.length)} bytes`);
      return Buffer.from(bytes).toString("hex");
    }
    case "symbol":
      return val.type === "scvSymbol" ? readText(val.sym, type) : wrong();
    case "string":
      return val.type === "scvString" ? readText(val.str, type) : wrong();
  }
}

function readText(raw: { toStringStrict(): string }, type: ValueType): string {
  let text: string;
  try {
    text = raw.toStringStrict();
  } catch {
    throw new Undecodable(`the ${type} is not valid UTF-8`);
  }
  if (text.length > MAX_STRING_CHARS) throw new Undecodable(`the ${type} is longer than ${String(MAX_STRING_CHARS)} characters`);
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) throw new Undecodable(`the ${type} holds a control character`);
  }
  return text;
}

const isZero = (value: DecodedValue): boolean => value === false || value === "0";

function unreadable(rule: Rule, reason: string, values: Record<string, DecodedValue> = {}): RuleOutcome {
  return { rule: rule.name, state: "unreadable", reason, candidateHash: null, deadline: null, secondsLeft: null, canBeAppliedNow: null, values };
}

/**
 * Evaluates one rule. It fires only when its condition holds and, when it names a candidate, the
 * candidate differs from the live code hash. A key that is present but cannot be decoded makes the
 * rule `unreadable`, never idle: a contract is not called clean on a value that was not understood.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function evaluateRule(
  rule: Rule,
  index: ReadonlyMap<string, Slot>,
  liveHash: string,
  closeTime: number | null,
): RuleOutcome {
  const values: Record<string, DecodedValue> = {};
  for (const key of rule.keys) {
    const slot = index.get(key.fingerprint);
    if (slot === undefined) continue;
    if (slot === DUPLICATE) return unreadable(rule, `the key "${key.name}" appears more than once in the instance storage`, values);
    try {
      values[key.name] = decodeValue(slot, key.type);
    } catch (error) {
      if (!(error instanceof Undecodable)) throw error;
      return unreadable(rule, `the key "${key.name}" holds a value that cannot be read: ${error.message}`, values);
    }
  }
  const idle = (reason: string | null = null): RuleOutcome => ({
    rule: rule.name,
    state: Object.keys(values).length === 0 ? "absent" : "idle",
    reason,
    candidateHash: null,
    deadline: null,
    secondsLeft: null,
    canBeAppliedNow: null,
    values,
  });

  const trigger = values[rule.fires.key];
  const holds = trigger !== undefined && (rule.fires.when === "present" || !isZero(trigger));
  if (!holds) return idle();

  let candidateHash: string | null = null;
  if (rule.candidate !== undefined) {
    const candidate = values[rule.candidate];
    if (typeof candidate !== "string") {
      return unreadable(rule, `the rule fires but its candidate key "${rule.candidate}" is not in the instance storage`, values);
    }
    if (candidate === liveHash) {
      return { ...idle(`the rule's condition holds but the candidate equals the live code hash: nothing is pending`), candidateHash: candidate };
    }
    candidateHash = candidate;
  }

  let deadline: number | null = null;
  if (rule.deadline !== undefined) {
    const raw = values[rule.deadline];
    if (typeof raw === "string") {
      const seconds = BigInt(raw);
      if (seconds > BigInt(MAX_UNIX_SECONDS)) {
        return unreadable(rule, `the deadline key "${rule.deadline}" holds ${raw}, which is not a plausible unix time in seconds`, values);
      }
      deadline = Number(seconds);
    }
  }
  const timed = deadline !== null && closeTime !== null ? { left: deadline - closeTime, now: closeTime >= deadline } : null;
  return {
    rule: rule.name,
    state: "pending",
    reason: null,
    candidateHash,
    deadline,
    secondsLeft: timed === null ? null : timed.left,
    canBeAppliedNow: timed === null ? null : timed.now,
    values,
  };
}

/**
 * Evaluates the rules a contract names. `storage` is the decoded instance storage; `liveHash` is
 * the code the contract runs now. `closeTime` is the close time of the latest ledger, from the RPC
 * and never from the machine clock.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function evaluateRules(
  rules: readonly Rule[],
  storage: readonly xdr.ScMapEntry[],
  liveHash: string,
  closeTime: number | null,
  closeTimeNote: string | null,
): PendingState {
  const index = indexStorage(storage);
  const outcomes = rules.map((rule) => evaluateRule(rule, index, liveHash, closeTime));
  const notes: string[] = [];
  for (const [position, outcome] of outcomes.entries()) {
    const rule = rules[position];
    if (rule === undefined) continue;
    if (outcome.state === "absent") {
      notes.push(
        `rule "${rule.name}": none of its keys (${rule.keys.map((key) => key.name).join(", ")}) is in the instance storage; that is normal before a first commit, and a contract that keeps this state elsewhere is not covered`,
      );
    } else if (outcome.state === "idle" && outcome.reason !== null) {
      notes.push(`rule "${rule.name}": ${outcome.reason}`);
    }
  }
  const fired = outcomes.some((outcome) => outcome.state === "pending");
  if (fired && closeTime === null && closeTimeNote !== null) notes.push(closeTimeNote);
  return { ledgerCloseTime: closeTime, rules: outcomes, notes, ...(fired && { statement: PENDING_STATEMENT }) };
}
