import { xdr } from "@stellar/stellar-sdk/base";
import {
  compareNames,
  interfaceDigest,
  sortSnapshot,
  type EnumCase,
  type ErrorItem,
  type EventItem,
  type EventParam,
  type FunctionItem,
  type Param,
  type Snapshot,
  type TypeItem,
  type UnionCase,
} from "./snapshot.ts";
import { isReservedTypeName, MAX_TYPE_DEPTH, UDT_NAME } from "./typestring.ts";
import { parseWasm, type ImportRef } from "./wasm.ts";
import { META_DROPPED_KEY, META_ENTRIES_MAX, META_KEY_MAX, META_VALUE_MAX, type MetaEntry } from "./lockfile.ts";
import { isNotableMetaKey } from "./interface-diff.ts";
import { clip } from "./untrusted.ts";

/** The spec or meta bytes do not decode, or do not describe a coherent interface. */
export class SpecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SpecError";
  }
}

export const SPEC_SECTION = "contractspecv0";
export const META_SECTION = "contractmetav0";

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * Decodes a concatenation of `ScSpecEntry` values. A stream that ends inside a value, or has
 * bytes that are not a value, is rejected: nothing is skipped and nothing is guessed.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function decodeSpecEntries(bytes: Uint8Array): xdr.ScSpecEntry[] {
  try {
    return xdr.decodeStream(xdr.ScSpecEntry, bytes);
  } catch (error) {
    throw new SpecError(`${SPEC_SECTION} does not decode: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

/** Decodes a concatenation of `ScMetaEntry` values, with the same strictness. */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function decodeMetaEntries(bytes: Uint8Array): xdr.ScMetaEntry[] {
  try {
    return xdr.decodeStream(xdr.ScMetaEntry, bytes);
  } catch (error) {
    throw new SpecError(`${META_SECTION} does not decode: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}

function text(value: xdr.XdrString, what: string): string {
  try {
    return value.toStringStrict();
  } catch {
    throw new SpecError(`${what} is not valid UTF-8`);
  }
}

function nonEmpty(value: xdr.XdrString, what: string): string {
  const out = text(value, what);
  if (out.length === 0) throw new SpecError(`${what} is empty`);
  return out;
}

function typeString(def: xdr.ScSpecTypeDef, depth = 0): string {
  if (depth > MAX_TYPE_DEPTH) throw new SpecError("a type nests deeper than the supported limit");
  const next = depth + 1;
  switch (def.type) {
    case "scSpecTypeVal":
      return "val";
    case "scSpecTypeBool":
      return "bool";
    case "scSpecTypeVoid":
      return "void";
    case "scSpecTypeError":
      return "error";
    case "scSpecTypeU32":
      return "u32";
    case "scSpecTypeI32":
      return "i32";
    case "scSpecTypeU64":
      return "u64";
    case "scSpecTypeI64":
      return "i64";
    case "scSpecTypeTimepoint":
      return "timepoint";
    case "scSpecTypeDuration":
      return "duration";
    case "scSpecTypeU128":
      return "u128";
    case "scSpecTypeI128":
      return "i128";
    case "scSpecTypeU256":
      return "u256";
    case "scSpecTypeI256":
      return "i256";
    case "scSpecTypeBytes":
      return "bytes";
    case "scSpecTypeString":
      return "string";
    case "scSpecTypeSymbol":
      return "symbol";
    case "scSpecTypeAddress":
      return "address";
    case "scSpecTypeMuxedAddress":
      return "muxed_address";
    case "scSpecTypeOption":
      return `Option<${typeString(def.option.valueType, next)}>`;
    case "scSpecTypeResult":
      return `Result<${typeString(def.result.okType, next)},${typeString(def.result.errorType, next)}>`;
    case "scSpecTypeVec":
      return `Vec<${typeString(def.vec.elementType, next)}>`;
    case "scSpecTypeMap":
      return `Map<${typeString(def.map.keyType, next)},${typeString(def.map.valueType, next)}>`;
    case "scSpecTypeTuple": {
      const parts = def.tuple.valueTypes.map((inner) => typeString(inner, next));
      return `(${parts.join(",")}${parts.length === 1 ? "," : ""})`;
    }
    case "scSpecTypeBytesN":
      return `BytesN<${String(def.bytesN.n)}>`;
    case "scSpecTypeUdt": {
      const name = text(def.udt.name, "a type reference");
      if (!UDT_NAME.test(name) || isReservedTypeName(name)) {
        throw new SpecError(`the type reference "${name}" is not a usable type name`);
      }
      return name;
    }
    default: {
      const arm: string = (def as { readonly type: string }).type;
      throw new SpecError(`unknown type arm ${arm}`);
    }
  }
}

function uniqueNames(items: readonly { readonly name: string }[], what: string): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.name)) throw new SpecError(`duplicate ${what} "${item.name}"`);
    seen.add(item.name);
  }
}

function params(
  list: readonly { readonly name: xdr.XdrString; readonly type: xdr.ScSpecTypeDef }[],
  what: string,
): Param[] {
  const out = list.map((entry) => ({ name: nonEmpty(entry.name, `${what} name`), type: typeString(entry.type) }));
  uniqueNames(out, what);
  return out;
}

function enumCases(list: readonly { readonly name: xdr.XdrString; readonly value: number }[], what: string): EnumCase[] {
  const out = list.map((entry) => ({ name: nonEmpty(entry.name, `${what} case name`), value: entry.value }));
  uniqueNames(out, `${what} case`);
  return out;
}

const withLib = (lib: xdr.XdrString): { readonly lib?: string } => {
  const value = text(lib, "a library name");
  return value === "" ? {} : { lib: value };
};

/** Normalizes decoded spec entries into the snapshot. Throws {@link SpecError} on a duplicate name. */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function normalizeSpec(entries: readonly xdr.ScSpecEntry[]): Snapshot {
  const functions: FunctionItem[] = [];
  const types: TypeItem[] = [];
  const errors: ErrorItem[] = [];
  const events: EventItem[] = [];
  for (const entry of entries) {
    switch (entry.type) {
      case "scSpecEntryFunctionV0": {
        const fn = entry.functionV0;
        const name = nonEmpty(fn.name, "a function name");
        if (fn.outputs.length > 1) throw new SpecError(`function "${name}" declares ${String(fn.outputs.length)} outputs`);
        functions.push({ name, inputs: params(fn.inputs, `argument of "${name}"`), outputs: fn.outputs.map((out) => typeString(out)) });
        break;
      }
      case "scSpecEntryUdtStructV0": {
        const item = entry.udtStructV0;
        const name = nonEmpty(item.name, "a struct name");
        types.push({ name, kind: "struct", ...withLib(item.lib), fields: params(item.fields, `field of "${name}"`) });
        break;
      }
      case "scSpecEntryUdtUnionV0": {
        const item = entry.udtUnionV0;
        const name = nonEmpty(item.name, "a union name");
        const cases: UnionCase[] = item.cases.map((unionCase) =>
          unionCase.type === "scSpecUdtUnionCaseVoidV0"
            ? { name: nonEmpty(unionCase.voidCase.name, `case of "${name}"`), types: [] }
            : {
                name: nonEmpty(unionCase.tupleCase.name, `case of "${name}"`),
                types: unionCase.tupleCase.type.map((payload) => typeString(payload)),
              },
        );
        uniqueNames(cases, `case of "${name}"`);
        types.push({ name, kind: "union", ...withLib(item.lib), cases });
        break;
      }
      case "scSpecEntryUdtEnumV0": {
        const item = entry.udtEnumV0;
        const name = nonEmpty(item.name, "an enum name");
        types.push({ name, kind: "enum", ...withLib(item.lib), cases: enumCases(item.cases, `enum "${name}"`) });
        break;
      }
      case "scSpecEntryUdtErrorEnumV0": {
        const item = entry.udtErrorEnumV0;
        const name = nonEmpty(item.name, "an error enum name");
        errors.push({ name, ...withLib(item.lib), cases: enumCases(item.cases, `error enum "${name}"`) });
        break;
      }
      case "scSpecEntryEventV0": {
        const item = entry.eventV0;
        const name = nonEmpty(item.name, "an event name");
        const eventParams: EventParam[] = item.params.map((param) => ({
          name: nonEmpty(param.name, `parameter of event "${name}"`),
          type: typeString(param.type),
          location: param.location.name === "scSpecEventParamLocationTopicList" ? "topic" : "data",
        }));
        uniqueNames(eventParams, `parameter of event "${name}"`);
        const format = item.dataFormat.name;
        events.push({
          name,
          ...withLib(item.lib),
          prefixTopics: item.prefixTopics.map((topic) => text(topic, `topic of event "${name}"`)),
          dataFormat: format === "scSpecEventDataFormatVec" ? "vec" : format === "scSpecEventDataFormatMap" ? "map" : "single-value",
          params: eventParams,
        });
        break;
      }
      default: {
        const arm: string = (entry as { readonly type: string }).type;
        throw new SpecError(`unknown spec entry arm ${arm}`);
      }
    }
  }
  uniqueNames(functions, "function");
  uniqueNames(types, "type");
  uniqueNames(errors, "error enum");
  uniqueNames(events, "event");
  const clash = types.find((item) => errors.some((error) => error.name === item.name));
  if (clash !== undefined) throw new SpecError(`"${clash.name}" is both a type and an error enum`);
  return sortSnapshot({ functions, types, errors, events });
}

/**
 * Normalizes the meta entries into sorted key and value pairs. A key that repeats has its values
 * joined with a newline in order of appearance: meta is informational and must not make a
 * contract unreadable.
 *
 * Meta is free-form text that the contract's admin controls, so what is kept is bounded: a key is
 * clipped to {@link META_KEY_MAX} code points and a value to {@link META_VALUE_MAX} (each with a
 * visible marker of what was dropped), and at most {@link META_ENTRIES_MAX} entries are kept: the
 * keys that record the toolchain, the source or the build first, then the others in sorted order.
 * When entries were left out, one entry under {@link META_DROPPED_KEY} says how many. Deterministic:
 * the same module always gives the same result.
 */
/** @internal Not part of the published types: its signature names a Stellar SDK type. */
export function normalizeMeta(entries: readonly xdr.ScMetaEntry[]): MetaEntry[] {
  const byKey = new Map<string, string[]>();
  let dropped = 0;
  for (const entry of entries) {
    const rawKey = nonEmpty(entry.v0.key, "a meta key");
    const key = clip(rawKey, META_KEY_MAX);
    const value = text(entry.v0.val, `the value of meta key "${key}"`);
    const values = byKey.get(key);
    if (values === undefined) byKey.set(key, [value]);
    else values.push(value);
  }
  // A key that is the tool's own record of what it left out cannot be a contract's: it is dropped.
  if (byKey.delete(META_DROPPED_KEY)) dropped += 1;
  const all = [...byKey.entries()].map(([key, values]) => ({ key, value: clip(values.join("\n"), META_VALUE_MAX) })).sort((a, b) => compareNames(a.key, b.key));
  if (all.length <= META_ENTRIES_MAX) return dropped === 0 ? all : [...all, droppedEntry(dropped)].sort((a, b) => compareNames(a.key, b.key));
  const notable = all.filter((entry) => isNotableMetaKey(entry.key)).slice(0, META_ENTRIES_MAX);
  const others = all.filter((entry) => !isNotableMetaKey(entry.key)).slice(0, META_ENTRIES_MAX - notable.length);
  const kept = [...notable, ...others].sort((a, b) => compareNames(a.key, b.key));
  return [...kept, droppedEntry(dropped + all.length - kept.length)].sort((a, b) => compareNames(a.key, b.key));
}

const droppedEntry = (count: number): MetaEntry => ({ key: META_DROPPED_KEY, value: `${String(count)} more meta ${count === 1 ? "entry was" : "entries were"} not stored` });

/** Everything the lockfile and the diff read from a module's bytes. */
export interface WasmInterface {
  readonly snapshot: Snapshot;
  /** `sha256:` digest of the snapshot, as the lockfile stores it. */
  readonly digest: string;
  readonly meta: readonly MetaEntry[];
  /** Host imports, sorted by module then name. */
  readonly imports: readonly ImportRef[];
}

/**
 * The interface of a module: parses the sections, decodes and normalizes the spec and the meta.
 * A module with more than one `contractspecv0` (or `contractmetav0`) section has them concatenated
 * in file order before decoding. Throws `WasmError` or `SpecError`; a module without a
 * `contractspecv0` section is a `SpecError`, because "no spec" must never read as "no interface".
 */
export function snapshotFromWasm(bytes: Uint8Array): WasmInterface {
  const { customSections, imports } = parseWasm(bytes);
  const specParts = customSections.get(SPEC_SECTION);
  if (specParts === undefined) throw new SpecError(`the module has no ${SPEC_SECTION} section`);
  const snapshot = normalizeSpec(decodeSpecEntries(concat(specParts)));
  const meta = normalizeMeta(decodeMetaEntries(concat(customSections.get(META_SECTION) ?? [])));
  const unique = new Map(imports.map((entry) => [JSON.stringify([entry.module, entry.name]), entry]));
  const sortedImports = [...unique.values()].sort((a, b) => compareNames(a.module, b.module) || compareNames(a.name, b.name));
  return { snapshot, digest: interfaceDigest(snapshot), meta, imports: sortedImports };
}
