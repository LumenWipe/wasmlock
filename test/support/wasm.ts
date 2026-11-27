import { xdr } from "@stellar/stellar-sdk/base";

/** Builders for synthetic Wasm modules and spec entries. Everything built here is synthetic. */

export const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

export function leb(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  do {
    let byte = rest % 128;
    rest = Math.floor(rest / 128);
    if (rest > 0) byte |= 0x80;
    out.push(byte);
  } while (rest > 0);
  return out;
}

const text = (value: string): number[] => [...Buffer.from(value, "utf8")];

export function section(id: number, payload: readonly number[]): number[] {
  return [id, ...leb(payload.length), ...payload];
}

export function customSection(name: string, body: Uint8Array | readonly number[]): number[] {
  return section(0, [...leb(Buffer.byteLength(name)), ...text(name), ...body]);
}

/** An import section of function imports. */
export function importSection(imports: readonly (readonly [string, string])[]): number[] {
  const payload = [...leb(imports.length)];
  for (const [module, name] of imports) {
    payload.push(...leb(Buffer.byteLength(module)), ...text(module), ...leb(Buffer.byteLength(name)), ...text(name), 0x00, 0x00);
  }
  return section(2, payload);
}

export function module(...sections: readonly (readonly number[])[]): Uint8Array {
  return Uint8Array.from([...HEADER, ...sections.flat()]);
}

export const udt = (name: string): xdr.ScSpecTypeDef => xdr.ScSpecTypeDef.scSpecTypeUdt(new xdr.ScSpecTypeUdt({ name }));
export const u32 = (): xdr.ScSpecTypeDef => xdr.ScSpecTypeDef.scSpecTypeU32();
export const vec = (inner: xdr.ScSpecTypeDef): xdr.ScSpecTypeDef =>
  xdr.ScSpecTypeDef.scSpecTypeVec(new xdr.ScSpecTypeVec({ elementType: inner }));

export function fnEntry(name: string, inputs: readonly (readonly [string, xdr.ScSpecTypeDef])[], outputs: readonly xdr.ScSpecTypeDef[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryFunctionV0(
    new xdr.ScSpecFunctionV0({
      doc: "a doc string that is not interface",
      name,
      inputs: inputs.map(([inputName, type]) => new xdr.ScSpecFunctionInputV0({ doc: "", name: inputName, type })),
      outputs: [...outputs],
    }),
  );
}

export function structEntry(name: string, fields: readonly (readonly [string, xdr.ScSpecTypeDef])[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtStructV0(
    new xdr.ScSpecUdtStructV0({
      doc: "",
      lib: "",
      name,
      fields: fields.map(([fieldName, type]) => new xdr.ScSpecUdtStructFieldV0({ doc: "", name: fieldName, type })),
    }),
  );
}

export function errorEntry(name: string, cases: readonly (readonly [string, number])[]): xdr.ScSpecEntry {
  return xdr.ScSpecEntry.scSpecEntryUdtErrorEnumV0(
    new xdr.ScSpecUdtErrorEnumV0({
      doc: "",
      lib: "",
      name,
      cases: cases.map(([caseName, value]) => new xdr.ScSpecUdtErrorEnumCaseV0({ doc: "", name: caseName, value })),
    }),
  );
}

export const specBytes = (entries: readonly xdr.ScSpecEntry[]): Uint8Array =>
  Buffer.concat(entries.map((entry) => entry.toXdr()));

export function metaEntry(key: string, val: string): xdr.ScMetaEntry {
  return xdr.ScMetaEntry.scMetaV0(new xdr.ScMetaV0({ key, val }));
}

export const metaBytes = (entries: readonly xdr.ScMetaEntry[]): Uint8Array =>
  Buffer.concat(entries.map((entry) => entry.toXdr()));
