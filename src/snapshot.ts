import { createHash } from "node:crypto";
import { canonicalJson } from "./json.ts";
import { typeRefs } from "./typestring.ts";

/**
 * The normalized interface of a contract: what the lockfile stores under `interface.snapshot`.
 * Every type is a canonical type string (see `typestring.ts`). Doc strings are not part of the
 * interface and are never stored. The lists are sorted by name; the order inside an item is the
 * order of the spec, because it is meaningful there (function arguments, tuple-struct fields,
 * enum cases).
 */

/** A named, typed slot: a function argument, a struct field or an event parameter. */
export interface Param {
  readonly name: string;
  readonly type: string;
}

export interface FunctionItem {
  readonly name: string;
  /** Arguments in call order. */
  readonly inputs: readonly Param[];
  /** Zero or one type; an empty list is a function that returns nothing. */
  readonly outputs: readonly string[];
}

export interface StructItem {
  readonly name: string;
  readonly kind: "struct";
  /** Only present when the spec entry names a library. */
  readonly lib?: string;
  readonly fields: readonly Param[];
}

export interface UnionCase {
  readonly name: string;
  /** The payload types; empty for a case without payload. */
  readonly types: readonly string[];
}

export interface UnionItem {
  readonly name: string;
  readonly kind: "union";
  readonly lib?: string;
  readonly cases: readonly UnionCase[];
}

export interface EnumCase {
  readonly name: string;
  readonly value: number;
}

export interface EnumItem {
  readonly name: string;
  readonly kind: "enum";
  readonly lib?: string;
  readonly cases: readonly EnumCase[];
}

export type TypeItem = StructItem | UnionItem | EnumItem;

/** An error enum: the `contracterror` codes a contract can fail with. */
export interface ErrorItem {
  readonly name: string;
  readonly lib?: string;
  readonly cases: readonly EnumCase[];
}

export type EventLocation = "topic" | "data";
export type EventDataFormat = "single-value" | "vec" | "map";

export interface EventParam {
  readonly name: string;
  readonly type: string;
  readonly location: EventLocation;
}

export interface EventItem {
  readonly name: string;
  readonly lib?: string;
  /** The fixed leading topics, such as the event name. */
  readonly prefixTopics: readonly string[];
  readonly dataFormat: EventDataFormat;
  readonly params: readonly EventParam[];
}

export interface Snapshot {
  readonly functions: readonly FunctionItem[];
  readonly types: readonly TypeItem[];
  readonly errors: readonly ErrorItem[];
  readonly events: readonly EventItem[];
}

export const SNAPSHOT_KEYS = ["functions", "types", "errors", "events"] as const;

/** Code unit order, never locale order, so the result is the same everywhere. */
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const byName = <T extends { readonly name: string }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => compareNames(a.name, b.name));

/** The snapshot with every list sorted by name. The digest is taken over this form. */
export function sortSnapshot(snapshot: Snapshot): Snapshot {
  return {
    functions: byName(snapshot.functions),
    types: byName(snapshot.types),
    errors: byName(snapshot.errors),
    events: byName(snapshot.events),
  };
}

/**
 * `sha256:` plus the hex digest of the canonical JSON text of the snapshot (sorted keys, two-space
 * indent, trailing newline), with the lists sorted by name. Reordering items does not change it;
 * changing any type string, name, code or field does.
 */
export function interfaceDigest(snapshot: Snapshot): string {
  const text = canonicalJson(sortSnapshot(snapshot));
  return `sha256:${createHash("sha256").update(text).digest("hex")}`;
}

/** The user-defined type names a function signature refers to. */
export function functionRefs(fn: FunctionItem): string[] {
  const refs = new Set<string>();
  for (const type of [...fn.inputs.map((input) => input.type), ...fn.outputs]) {
    for (const ref of typeRefs(type)) refs.add(ref);
  }
  return [...refs].sort();
}

/** The user-defined type names a type or error item refers to. */
export function typeItemRefs(item: TypeItem): string[] {
  const refs = new Set<string>();
  const add = (type: string): void => {
    for (const ref of typeRefs(type)) refs.add(ref);
  };
  if (item.kind === "struct") for (const field of item.fields) add(field.type);
  else if (item.kind === "union") for (const unionCase of item.cases) unionCase.types.forEach(add);
  return [...refs].sort();
}

/**
 * Every type or error name reachable from the signatures of the named functions, through the type
 * graph (struct fields, union payloads). A name that no item defines is kept in the result as a
 * dangling reference. Cycles terminate: each name is visited once.
 */
export function reachableFrom(snapshot: Snapshot, functionNames: ReadonlySet<string>): Set<string> {
  const graph = new Map<string, readonly string[]>();
  for (const item of snapshot.types) graph.set(item.name, typeItemRefs(item));
  for (const item of snapshot.errors) if (!graph.has(item.name)) graph.set(item.name, []);
  const seen = new Set<string>();
  const queue: string[] = [];
  for (const fn of snapshot.functions) {
    if (functionNames.has(fn.name)) queue.push(...functionRefs(fn));
  }
  for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
    if (seen.has(name)) continue;
    seen.add(name);
    queue.push(...(graph.get(name) ?? []));
  }
  return seen;
}
