import { canonicalJson } from "./json.ts";
import type { MetaEntry, ImportEntry } from "./lockfile.ts";
import { compose, joinMessages, msg, trusted, untrusted, type Message } from "./untrusted.ts";
import {
  compareNames,
  reachableFrom,
  type EnumCase,
  type ErrorItem,
  type EventItem,
  type FunctionItem,
  type Param,
  type Snapshot,
  type StructItem,
  type UnionCase,
  type UnionItem,
  type EnumItem,
} from "./snapshot.ts";

/**
 * The interface diff: pure functions over two snapshots and the integrator's `uses`.
 *
 * Classes, from most to least serious:
 * - `breaking`: a function or type the integrator uses changed in a way that can fail a call.
 * - `potentially-breaking`: the same, but `uses` is not declared, so every function counts as used.
 * - `may-break-matchers`: a union case was added; code that matches on the union exhaustively may no longer compile.
 * - `non-breaking`: a change exists but does not touch what is used (or is a removal of unreferenced spec).
 * - `informational`: additions, meta, imports, events.
 */
export type Classification =
  | "breaking"
  | "potentially-breaking"
  | "may-break-matchers"
  | "non-breaking"
  | "informational";

export const CLASSIFICATIONS: readonly Classification[] = [
  "breaking",
  "potentially-breaking",
  "may-break-matchers",
  "non-breaking",
  "informational",
];

export type Area = "function" | "type" | "error" | "event" | "meta" | "import";

export interface InterfaceChange {
  readonly area: Area;
  /** The function, type, error enum, event, meta key or import the change belongs to. */
  readonly name: string;
  /** A struct field, union case, enum case or error code, when the change is inside an item. */
  readonly member?: string;
  /** A stable machine-readable kind, such as `removed` or `field-retyped`. */
  readonly change: string;
  readonly classification: Classification;
  /**
   * For a person. It holds names and values read from the contract's code, so it is data: a
   * formatter never writes it as it is but through `messageForTerminal` or `messageForMarkdown`.
   */
  readonly message: string;
  /** The value before and after (an item, a signature or a string). Absent for an addition or removal. */
  readonly old?: unknown;
  readonly new?: unknown;
  /** Meta only: a key worth a second look (toolchain, source or build keys). */
  readonly notable?: true;
}

/** A type that left the spec and that no function of the old interface referenced. Never breaking. */
export interface UnreferencedRemoval {
  readonly name: string;
  readonly kind: "struct" | "union" | "enum" | "error";
}

export interface InterfaceDiff {
  readonly changes: readonly InterfaceChange[];
  readonly unreferencedRemovals: readonly UnreferencedRemoval[];
}

/** `uses` names a function that the pinned interface does not have. A usage error. */
export class UsesError extends Error {
  readonly unknown: readonly string[];

  constructor(unknown: readonly string[]) {
    super(
      `uses names ${unknown.length === 1 ? "a function" : "functions"} that the pinned interface does not have: ${unknown.join(", ")}`,
    );
    this.name = "UsesError";
    this.unknown = unknown;
  }
}

/** Throws {@link UsesError} when `uses` names a function the snapshot does not have. */
export function assertUsesKnown(snapshot: Snapshot, uses: readonly string[] | undefined): void {
  if (uses === undefined) return;
  const names = new Set(snapshot.functions.map((fn) => fn.name));
  const unknown = [...new Set(uses)].filter((name) => !names.has(name)).sort(compareNames);
  if (unknown.length > 0) throw new UsesError(unknown);
}

const same = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);

/**
 * Every name and type below was read from the contract's code, so it is an untrusted part of a
 * message. The fixed words around it are trusted. See `src/untrusted.ts`.
 */
const un = untrusted;
const fx = trusted;

function signature(fn: FunctionItem): Message {
  const inputs = joinMessages(
    fn.inputs.map((input) => msg`${un(input.name)}: ${un(input.type)}`),
    ", ",
  );
  return msg`${un(fn.name)}(${inputs}) -> ${un(fn.outputs[0] ?? "()")}`;
}

/** What differs between two versions of one function, in words. */
function functionDifferences(oldFn: FunctionItem, newFn: FunctionItem): Message[] {
  const out: Message[] = [];
  if (oldFn.inputs.length !== newFn.inputs.length) {
    out.push(msg`argument count ${oldFn.inputs.length} -> ${newFn.inputs.length}`);
  } else {
    const sameSet =
      !same(oldFn.inputs, newFn.inputs) &&
      same([...oldFn.inputs].sort((a, b) => compareNames(a.name, b.name)), [...newFn.inputs].sort((a, b) => compareNames(a.name, b.name)));
    if (sameSet) out.push(msg`arguments reordered`);
    else {
      oldFn.inputs.forEach((input, index) => {
        const next = newFn.inputs[index];
        if (next === undefined) return;
        if (input.name !== next.name) out.push(msg`argument ${index + 1} renamed ${un(input.name)} -> ${un(next.name)}`);
        if (input.type !== next.type) out.push(msg`argument ${un(next.name)} type ${un(input.type)} -> ${un(next.type)}`);
      });
    }
  }
  const oldOut = oldFn.outputs[0] ?? "()";
  const newOut = newFn.outputs[0] ?? "()";
  if (oldOut !== newOut) out.push(msg`return type ${un(oldOut)} -> ${un(newOut)}`);
  return out;
}

const byName = <T extends { readonly name: string }>(items: readonly T[]): Map<string, T> =>
  new Map(items.map((item) => [item.name, item]));

type Definition =
  | { readonly category: "type"; readonly kind: "struct"; readonly item: StructItem }
  | { readonly category: "type"; readonly kind: "union"; readonly item: UnionItem }
  | { readonly category: "type"; readonly kind: "enum"; readonly item: EnumItem }
  | { readonly category: "error"; readonly kind: "error"; readonly item: ErrorItem };

function definitions(snapshot: Snapshot): Map<string, Definition> {
  const out = new Map<string, Definition>();
  for (const item of snapshot.types) {
    if (item.kind === "struct") out.set(item.name, { category: "type", kind: "struct", item });
    else if (item.kind === "union") out.set(item.name, { category: "type", kind: "union", item });
    else out.set(item.name, { category: "type", kind: "enum", item });
  }
  for (const item of snapshot.errors) out.set(item.name, { category: "error", kind: "error", item });
  return out;
}

/** The context every rule needs: how serious a used break is, and what is reachable from what is used. */
interface Rules {
  readonly declared: boolean;
  readonly used: ReadonlySet<string>;
  readonly reachable: ReadonlySet<string>;
}

const used = (rules: Rules, fn: string): boolean => rules.used.has(fn);

function seriousness(rules: Rules): Classification {
  return rules.declared ? "breaking" : "potentially-breaking";
}

const undeclaredNote = (rules: Rules): Message => msg`${trusted(rules.declared ? "" : "; uses is not declared, so every function counts as used")}`;
const notReachable: Message = msg` (not reachable from a used function)`;
const whyOf = (reachable: boolean, rules: Rules): Message => (reachable ? undeclaredNote(rules) : notReachable);

function diffFunctions(oldS: Snapshot, newS: Snapshot, rules: Rules): InterfaceChange[] {
  const out: InterfaceChange[] = [];
  const oldMap = byName(oldS.functions);
  const newMap = byName(newS.functions);
  for (const [name, fn] of newMap) {
    if (!oldMap.has(name)) {
      out.push({ area: "function", name, change: "added", classification: "informational", message: compose(msg`function added: ${signature(fn)}`), new: fn });
    }
  }
  for (const [name, fn] of oldMap) {
    const next = newMap.get(name);
    if (next === undefined) {
      const isUsed = used(rules, name);
      out.push({
        area: "function",
        name,
        change: "removed",
        classification: isUsed ? seriousness(rules) : "non-breaking",
        message: compose(isUsed ? msg`function removed: ${signature(fn)}${undeclaredNote(rules)}` : msg`function removed: ${signature(fn)} (not in uses)`),
        old: fn,
      });
    } else if (!same(fn, next)) {
      const isUsed = used(rules, name);
      const differences = joinMessages(functionDifferences(fn, next), "; ");
      out.push({
        area: "function",
        name,
        change: "changed",
        classification: isUsed ? seriousness(rules) : "non-breaking",
        message: compose(msg`function changed: ${differences}${isUsed ? undeclaredNote(rules) : msg` (not in uses)`}`),
        old: fn,
        new: next,
      });
    }
  }
  return out;
}

function paramChanges(
  owner: string,
  what: string,
  oldList: readonly Param[],
  newList: readonly Param[],
  reachable: boolean,
  rules: Rules,
): InterfaceChange[] {
  const out: InterfaceChange[] = [];
  const oldMap = byName(oldList);
  const newMap = byName(newList);
  const why = whyOf(reachable, rules);
  const hit: Classification = reachable ? seriousness(rules) : "non-breaking";
  for (const [name, param] of newMap) {
    if (!oldMap.has(name)) {
      out.push({
        area: "type",
        name: owner,
        member: name,
        change: `${what}-added`,
        classification: reachable ? seriousness(rules) : "informational",
        message: compose(msg`${un(owner)}: ${fx(what)} ${un(name)} added (${un(param.type)})${why}`),
        new: param,
      });
    }
  }
  for (const [name, param] of oldMap) {
    const next = newMap.get(name);
    if (next === undefined) {
      out.push({ area: "type", name: owner, member: name, change: `${what}-removed`, classification: hit, message: compose(msg`${un(owner)}: ${fx(what)} ${un(name)} removed (${un(param.type)})${why}`), old: param });
    } else if (next.type !== param.type) {
      out.push({
        area: "type",
        name: owner,
        member: name,
        change: `${what}-retyped`,
        classification: hit,
        message: compose(msg`${un(owner)}: ${fx(what)} ${un(name)} type ${un(param.type)} -> ${un(next.type)}${why}`),
        old: param,
        new: next,
      });
    }
  }
  return out;
}

function unionChanges(oldItem: UnionItem, newItem: UnionItem, reachable: boolean, rules: Rules): InterfaceChange[] {
  const out: InterfaceChange[] = [];
  const oldMap = byName<UnionCase>(oldItem.cases);
  const newMap = byName<UnionCase>(newItem.cases);
  const owner = oldItem.name;
  const why = whyOf(reachable, rules);
  const hit: Classification = reachable ? seriousness(rules) : "non-breaking";
  const describe = (c: UnionCase): Message =>
    c.types.length === 0 ? msg`${un(c.name)}` : msg`${un(c.name)}(${joinMessages(c.types.map((type) => msg`${un(type)}`), ",")})`;
  for (const [name, unionCase] of newMap) {
    if (!oldMap.has(name)) {
      out.push({
        area: "type",
        name: owner,
        member: name,
        change: "case-added",
        classification: reachable ? "may-break-matchers" : "informational",
        message: compose(
          reachable
            ? msg`${un(owner)}: case ${describe(unionCase)} added (may break exhaustive matchers)`
            : msg`${un(owner)}: case ${describe(unionCase)} added${notReachable}`,
        ),
        new: unionCase,
      });
    }
  }
  for (const [name, unionCase] of oldMap) {
    const next = newMap.get(name);
    if (next === undefined) {
      out.push({ area: "type", name: owner, member: name, change: "case-removed", classification: hit, message: compose(msg`${un(owner)}: case ${describe(unionCase)} removed${why}`), old: unionCase });
    } else if (!same(unionCase.types, next.types)) {
      out.push({
        area: "type",
        name: owner,
        member: name,
        change: "case-retyped",
        classification: hit,
        message: compose(msg`${un(owner)}: case ${un(name)} payload ${describe(unionCase)} -> ${describe(next)}${why}`),
        old: unionCase,
        new: next,
      });
    }
  }
  return out;
}

function codeChanges(
  area: "type" | "error",
  owner: string,
  oldCases: readonly EnumCase[],
  newCases: readonly EnumCase[],
  reachable: boolean,
  rules: Rules,
): InterfaceChange[] {
  const out: InterfaceChange[] = [];
  const oldMap = byName(oldCases);
  const newMap = byName(newCases);
  const why = whyOf(reachable, rules);
  const hit: Classification = reachable ? seriousness(rules) : "non-breaking";
  const label = area === "error" ? "code" : "case";
  for (const [name, enumCase] of newMap) {
    if (!oldMap.has(name)) {
      out.push({ area, name: owner, member: name, change: `${label}-added`, classification: "informational", message: compose(msg`${un(owner)}: ${fx(label)} ${un(name)}=${enumCase.value} added`), new: enumCase });
    }
  }
  for (const [name, enumCase] of oldMap) {
    const next = newMap.get(name);
    if (next === undefined) {
      out.push({ area, name: owner, member: name, change: `${label}-removed`, classification: hit, message: compose(msg`${un(owner)}: ${fx(label)} ${un(name)}=${enumCase.value} removed${why}`), old: enumCase });
    } else if (next.value !== enumCase.value) {
      out.push({
        area,
        name: owner,
        member: name,
        change: `${label}-renumbered`,
        classification: hit,
        message: compose(msg`${un(owner)}: ${fx(label)} ${un(name)} renumbered ${enumCase.value} -> ${next.value}${why}`),
        old: enumCase,
        new: next,
      });
    }
  }
  return out;
}

function diffTypes(oldS: Snapshot, newS: Snapshot, rules: Rules): { changes: InterfaceChange[]; unreferencedRemovals: UnreferencedRemoval[] } {
  const changes: InterfaceChange[] = [];
  const unreferencedRemovals: UnreferencedRemoval[] = [];
  const oldDefs = definitions(oldS);
  const newDefs = definitions(newS);
  const everyOld = new Set(oldS.functions.map((fn) => fn.name));
  const everyNew = new Set(newS.functions.map((fn) => fn.name));
  const referencedInOld = reachableFrom(oldS, everyOld);
  const dangling = new Set([...reachableFrom(newS, everyNew)].filter((name) => !newDefs.has(name)));

  for (const [name, def] of newDefs) {
    if (oldDefs.has(name)) continue;
    changes.push({
      area: def.category,
      name,
      change: "added",
      classification: "informational",
      message: compose(msg`${fx(def.kind === "error" ? "error enum" : def.kind)} added: ${un(name)}`),
      new: def.item,
    });
  }

  for (const [name, oldDef] of oldDefs) {
    const newDef = newDefs.get(name);
    const reachable = rules.reachable.has(name);
    if (newDef === undefined) {
      if (!referencedInOld.has(name)) {
        unreferencedRemovals.push({ name, kind: oldDef.kind });
      } else if (dangling.has(name)) {
        changes.push({
          area: oldDef.category,
          name,
          change: "removed",
          classification: reachable ? seriousness(rules) : "non-breaking",
          message: compose(msg`${fx(oldDef.kind === "error" ? "error enum" : oldDef.kind)} ${un(name)} removed from the spec but still referenced by the new signatures${reachable ? undeclaredNote(rules) : msg``}`),
          old: oldDef.item,
        });
      }
      // Otherwise a function (or a type) that referenced it changed or left, and says so itself.
      continue;
    }
    if (oldDef.kind !== newDef.kind) {
      changes.push({
        area: newDef.category,
        name,
        change: "kind-changed",
        classification: reachable ? seriousness(rules) : "non-breaking",
        message: compose(msg`${un(name)} changed from ${fx(oldDef.kind)} to ${fx(newDef.kind)}${whyOf(reachable, rules)}`),
        old: oldDef.item,
        new: newDef.item,
      });
      continue;
    }
    if (same(oldDef.item, newDef.item)) continue;
    if (oldDef.kind === "struct" && newDef.kind === "struct") {
      changes.push(...paramChanges(name, "field", oldDef.item.fields, newDef.item.fields, reachable, rules));
    } else if (oldDef.kind === "union" && newDef.kind === "union") {
      changes.push(...unionChanges(oldDef.item, newDef.item, reachable, rules));
    } else if (oldDef.kind === "enum" && newDef.kind === "enum") {
      changes.push(...codeChanges("type", name, oldDef.item.cases, newDef.item.cases, reachable, rules));
    } else if (oldDef.kind === "error" && newDef.kind === "error") {
      changes.push(...codeChanges("error", name, oldDef.item.cases, newDef.item.cases, reachable, rules));
    }
  }
  return { changes, unreferencedRemovals };
}

function diffEvents(oldS: Snapshot, newS: Snapshot): InterfaceChange[] {
  const out: InterfaceChange[] = [];
  const oldMap = byName<EventItem>(oldS.events);
  const newMap = byName<EventItem>(newS.events);
  const note = msg`events are never classified as breaking: the tool does not know what is indexed`;
  for (const [name, event] of newMap) {
    if (!oldMap.has(name)) out.push({ area: "event", name, change: "added", classification: "informational", message: compose(msg`event added: ${describeEvent(event)}`), new: event });
  }
  for (const [name, event] of oldMap) {
    const next = newMap.get(name);
    if (next === undefined) {
      out.push({ area: "event", name, change: "removed", classification: "informational", message: compose(msg`event removed: ${describeEvent(event)} (${note})`), old: event });
    } else if (!same(event, next)) {
      out.push({ area: "event", name, change: "changed", classification: "informational", message: compose(msg`event changed: ${describeEvent(event)} -> ${describeEvent(next)} (${note})`), old: event, new: next });
    }
  }
  return out;
}

function describeEvent(event: EventItem): Message {
  const params = joinMessages(
    event.params.map((param) => msg`${fx(param.location === "topic" ? "#topic " : "")}${un(param.name)}: ${un(param.type)}`),
    ", ",
  );
  const prefix = joinMessages(event.prefixTopics.map((topic) => msg`${un(topic)}`), ",");
  return msg`${un(event.name)} prefix=[${prefix}] data=${fx(event.dataFormat)} { ${params} }`;
}

const AREA_ORDER: readonly Area[] = ["function", "type", "error", "event", "meta", "import"];

function sortChanges(changes: readonly InterfaceChange[]): InterfaceChange[] {
  return [...changes].sort(
    (a, b) =>
      AREA_ORDER.indexOf(a.area) - AREA_ORDER.indexOf(b.area) ||
      compareNames(a.name, b.name) ||
      compareNames(a.member ?? "", b.member ?? "") ||
      compareNames(a.change, b.change),
  );
}

/**
 * Diffs two interfaces for an integrator. `uses` is the list of functions they call; `undefined`
 * means undeclared, and then every function counts as used and the serious classes read
 * `potentially-breaking`. Throws {@link UsesError} when `uses` names a function the old interface
 * does not have.
 */
export function diffSnapshots(oldS: Snapshot, newS: Snapshot, uses: readonly string[] | undefined): InterfaceDiff {
  assertUsesKnown(oldS, uses);
  const oldNames = new Set(oldS.functions.map((fn) => fn.name));
  const usedNames = uses === undefined ? new Set([...oldNames, ...newS.functions.map((fn) => fn.name)]) : new Set(uses);
  const reachable = new Set([...reachableFrom(oldS, usedNames), ...reachableFrom(newS, usedNames)]);
  const rules: Rules = { declared: uses !== undefined, used: usedNames, reachable };
  const types = diffTypes(oldS, newS, rules);
  return {
    changes: sortChanges([...diffFunctions(oldS, newS, rules), ...types.changes, ...diffEvents(oldS, newS)]),
    unreferencedRemovals: [...types.unreferencedRemovals].sort((a, b) => compareNames(a.name, b.name)),
  };
}

const NOTABLE_META = new Set(["rsver", "rssdkver", "rssdk_spec_shaking", "source_repo", "home_domain"]);

/** Whether a meta key records the toolchain, the source or the build, which a re-pin should look at. */
export function isNotableMetaKey(key: string): boolean {
  return NOTABLE_META.has(key) || key.startsWith("source") || key.startsWith("bld");
}

/** Meta differences. Always informational; toolchain, source and build keys are flagged notable. */
export function diffMeta(oldMeta: readonly MetaEntry[], newMeta: readonly MetaEntry[]): InterfaceChange[] {
  const out: InterfaceChange[] = [];
  const oldMap = new Map(oldMeta.map((entry) => [entry.key, entry.value]));
  const newMap = new Map(newMeta.map((entry) => [entry.key, entry.value]));
  const flag = (key: string): { readonly notable?: true } => (isNotableMetaKey(key) ? { notable: true } : {});
  for (const [key, value] of newMap) {
    if (!oldMap.has(key)) out.push({ area: "meta", name: key, change: "added", classification: "informational", message: compose(msg`meta ${un(key)} added: ${un(value)}`), new: value, ...flag(key) });
  }
  for (const [key, value] of oldMap) {
    const next = newMap.get(key);
    if (next === undefined) out.push({ area: "meta", name: key, change: "removed", classification: "informational", message: compose(msg`meta ${un(key)} removed (was ${un(value)})`), old: value, ...flag(key) });
    else if (next !== value) out.push({ area: "meta", name: key, change: "changed", classification: "informational", message: compose(msg`meta ${un(key)}: ${un(value)} -> ${un(next)}`), old: value, new: next, ...flag(key) });
  }
  return sortChanges(out);
}

/** Host import differences, by name. Informational: an import list says nothing about behavior. */
export function diffImports(oldImports: readonly ImportEntry[], newImports: readonly ImportEntry[]): InterfaceChange[] {
  const id = (entry: ImportEntry): string => `${entry.module}.${entry.name}`;
  const described = (entry: ImportEntry): Message => msg`${un(entry.module)}.${un(entry.name)}`;
  const oldIds = new Set(oldImports.map(id));
  const newIds = new Set(newImports.map(id));
  const out: InterfaceChange[] = [];
  for (const entry of newImports) {
    if (!oldIds.has(id(entry))) out.push({ area: "import", name: id(entry), change: "added", classification: "informational", message: compose(msg`host import added: ${described(entry)}`), new: entry });
  }
  for (const entry of oldImports) {
    if (!newIds.has(id(entry))) out.push({ area: "import", name: id(entry), change: "removed", classification: "informational", message: compose(msg`host import removed: ${described(entry)}`), old: entry });
  }
  return sortChanges(out);
}

export { sortChanges };
