import { xdr } from "@stellar/stellar-sdk/base";
import {
  customSection,
  errorEntry,
  fnEntry,
  importSection,
  metaBytes,
  metaEntry,
  module,
  specBytes,
  structEntry,
  u32,
  vec,
} from "./wasm.ts";

/** Builders for synthetic Wasm modules whose strings are hostile. Everything built here is synthetic. */

const doc = "";

export function unionEntry(name: string, cases: readonly (readonly [string, readonly xdr.ScSpecTypeDef[]])[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtUnionV0(
    new xdr.ScSpecUdtUnionV0({
      doc,
      lib: "",
      name,
      cases: cases.map(([caseName, payload]) =>
        payload.length === 0
          ? xdr.ScSpecUdtUnionCaseV0.scSpecUdtUnionCaseVoidV0(new xdr.ScSpecUdtUnionCaseVoidV0({ doc, name: caseName }))
          : xdr.ScSpecUdtUnionCaseV0.scSpecUdtUnionCaseTupleV0(new xdr.ScSpecUdtUnionCaseTupleV0({ doc, name: caseName, type: [...payload] })),
      ),
    }),
  );
}

export function enumEntry(name: string, cases: readonly (readonly [string, number])[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtEnumV0(
    new xdr.ScSpecUdtEnumV0({ doc, lib: "", name, cases: cases.map(([caseName, value]) => new xdr.ScSpecUdtEnumCaseV0({ doc, name: caseName, value })) }),
  );
}

export function eventEntry(name: string, topics: readonly string[], params: readonly (readonly [string, xdr.ScSpecTypeDef, "topic" | "data"])[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryEventV0(
    new xdr.ScSpecEventV0({
      doc,
      lib: "",
      name,
      prefixTopics: [...topics],
      params: params.map(
        ([paramName, type, location]) =>
          new xdr.ScSpecEventParamV0({
            doc,
            name: paramName,
            type,
            location: location === "topic" ? xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationTopicList : xdr.ScSpecEventParamLocationV0.scSpecEventParamLocationData,
          }),
      ),
      dataFormat: xdr.ScSpecEventDataFormat.scSpecEventDataFormatSingleValue,
    }),
  );
}

export interface ModuleParts {
  readonly spec: readonly xdr.ScSpecEntry[];
  readonly meta?: readonly (readonly [string, string])[];
  readonly imports?: readonly (readonly [string, string])[];
}

/** A module with a spec section, an optional meta section and an optional import section. */
export function build(parts: ModuleParts): Uint8Array {
  const sections: (readonly number[])[] = [];
  if (parts.imports !== undefined && parts.imports.length > 0) sections.push(importSection(parts.imports));
  sections.push(customSection("contractspecv0", specBytes(parts.spec)));
  if (parts.meta !== undefined) sections.push(customSection("contractmetav0", metaBytes(parts.meta.map(([key, value]) => metaEntry(key, value)))));
  return module(...sections);
}

/** The benign module that hostile ones are compared with. */
export const benign = (): Uint8Array =>
  build({
    spec: [fnEntry("hello", [["to", u32()]], [u32()]), structEntry("Config", [["limit", u32()]])],
    meta: [["rsver", "1.94.1"]],
    imports: [["l", "1"]],
  });

const text = (...points: readonly number[]): string => String.fromCodePoint(...points);
const ESC = text(0x1b);

/**
 * Short hostile names for the places where the XDR allows an arbitrary string (a symbol is at most
 * 32 bytes).
 */
export const SHORT_HOSTILE: readonly string[] = [
  "@everyone",
  "@org/team",
  "@a",
  "[x](https://example.invalid/p)",
  "![x](https://e.invalid/p.png)",
  "<img src=x onerror=alert(1)>",
  "<!-- hidden -->",
  "</details>",
  "a\n## Fake heading\n| a | b |",
  "`",
  "``x``",
  "```a```",
  "a|b",
  "a\\b",
  `${ESC}[2J`,
  `${ESC}]8;;https://e.invalid${ESC}\\x`,
  "a\rb",
  `a${text(0)}b`,
  `a${text(0x7f)}b`,
  `a${text(0x85)}b`,
  `a${text(0x202e)}b`,
  `a${text(0x2066)}b`,
  `a${text(0x200b, 0x200d)}b`,
  `${text(0xfeff)}a`,
  `a${text(0x2028)}b`,
  `a${text(0x2764, 0xfe0f)}b`,
];

/**
 * A spec whose every name is hostile. Names from `kept` repeat across versions, so a change in the
 * types they carry is a "changed" difference; names from `pick` rotate with `shift`, so they are
 * added and removed.
 */
export function hostileSpec(shift: number, retype: boolean): xdr.ScSpecEntry[] {
  const pick = (index: number): string => SHORT_HOSTILE[(index + shift) % SHORT_HOSTILE.length] ?? "x";
  const kept = (index: number): string => SHORT_HOSTILE[index % SHORT_HOSTILE.length] ?? "x";
  const entries: xdr.ScSpecEntry[] = [];
  entries.push(fnEntry(kept(0), [[kept(1), u32()], [pick(2), retype ? vec(u32()) : u32()]], [u32()]));
  entries.push(fnEntry(pick(3), [[pick(4), u32()]], []));
  entries.push(structEntry(kept(5), [[kept(6), retype ? vec(u32()) : u32()], [pick(7), u32()]]));
  entries.push(unionEntry(kept(8), [[kept(9), retype ? [u32()] : []], [pick(10), [u32()]]]));
  entries.push(enumEntry(kept(11), [[kept(12), retype ? 2 : 1], [pick(13), 3]]));
  entries.push(errorEntry(kept(14), [[kept(15), retype ? 2 : 1], [pick(16), 4]]));
  entries.push(eventEntry(kept(17), [kept(18), pick(19)], [[kept(20), retype ? vec(u32()) : u32(), "topic"], [pick(21), u32(), "data"]]));
  return entries;
}
