/**
 * A small, defensive reader for the parts of a Wasm module the interface diff needs: the custom
 * sections by name and the import list. It reads bytes that come from a ledger and are hostile
 * until proven otherwise, so every read is bounds checked and every failure is a {@link WasmError}.
 * It never executes, validates or compiles the module.
 */

/**
 * The largest module accepted. Contract code is far below 1 MiB (the Aquarius router is about
 * 50 KB), so the cap leaves a wide margin while bounding the work a hostile entry can cause.
 */
export const MAX_WASM_BYTES = 1024 * 1024;

/** The module cannot be read as Wasm. Always a typed error, never a stray exception. */
export class WasmError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WasmError";
  }
}

export interface ImportRef {
  readonly module: string;
  readonly name: string;
}

/** One section as it sits in the module: its id, and where its payload starts and ends. */
export interface SectionSpan {
  readonly id: number;
  /** Offset of the section id byte. */
  readonly start: number;
  /** Offset of the first payload byte. */
  readonly payloadStart: number;
  /** Offset one past the last payload byte. */
  readonly end: number;
}

export interface WasmSections {
  /** Custom sections by name. A name that appears more than once keeps every body, in order. */
  readonly customSections: ReadonlyMap<string, readonly Uint8Array[]>;
  readonly imports: readonly ImportRef[];
}

const MAGIC = [0x00, 0x61, 0x73, 0x6d];
const VERSION = [0x01, 0x00, 0x00, 0x00];
const CUSTOM_SECTION = 0;
const IMPORT_SECTION = 2;
const UTF8 = new TextDecoder("utf-8", { fatal: true });

class Reader {
  offset: number;

  constructor(
    private readonly bytes: Uint8Array,
    start: number,
    readonly end: number,
  ) {
    this.offset = start;
  }

  get remaining(): number {
    return this.end - this.offset;
  }

  byte(what: string): number {
    if (this.offset >= this.end) throw new WasmError(`truncated while reading ${what}`);
    const value = this.bytes[this.offset];
    if (value === undefined) throw new WasmError(`truncated while reading ${what}`);
    this.offset += 1;
    return value;
  }

  /** An unsigned LEB128 that must fit 32 bits: at most five bytes, no bits past the 32nd. */
  u32(what: string): number {
    let result = 0;
    for (let index = 0; index < 5; index++) {
      const byte = this.byte(what);
      const payload = byte & 0x7f;
      if (index === 4 && payload > 0x0f) throw new WasmError(`${what}: LEB128 value does not fit 32 bits`);
      result += payload * 2 ** (7 * index);
      if ((byte & 0x80) === 0) return result;
    }
    throw new WasmError(`${what}: LEB128 value is longer than 5 bytes`);
  }

  take(length: number, what: string): Uint8Array {
    if (length > this.remaining) throw new WasmError(`${what}: ${String(length)} bytes declared, ${String(this.remaining)} left`);
    const slice = this.bytes.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  name(what: string): string {
    const bytes = this.take(this.u32(`${what} length`), what);
    try {
      return UTF8.decode(bytes);
    } catch {
      throw new WasmError(`${what} is not valid UTF-8`);
    }
  }
}

function checkHeader(bytes: Uint8Array): void {
  if (bytes.length > MAX_WASM_BYTES) {
    throw new WasmError(`the module is ${String(bytes.length)} bytes, above the ${String(MAX_WASM_BYTES)} byte limit`);
  }
  if (bytes.length < 8) throw new WasmError("the module is shorter than the 8 byte header");
  if (!MAGIC.every((value, index) => bytes[index] === value)) throw new WasmError("bad magic: not a Wasm module");
  if (!VERSION.every((value, index) => bytes[4 + index] === value)) throw new WasmError("unsupported Wasm version (only version 1 is read)");
}

/** Where every section sits. Throws on a truncated section or one that runs past the end. */
export function scanSections(bytes: Uint8Array): SectionSpan[] {
  checkHeader(bytes);
  const spans: SectionSpan[] = [];
  const reader = new Reader(bytes, 8, bytes.length);
  while (reader.remaining > 0) {
    const start = reader.offset;
    const id = reader.byte("a section id");
    const size = reader.u32(`the size of section ${String(id)}`);
    if (size > reader.remaining) {
      throw new WasmError(`section ${String(id)} declares ${String(size)} bytes but only ${String(reader.remaining)} remain`);
    }
    spans.push({ id, start, payloadStart: reader.offset, end: reader.offset + size });
    reader.offset += size;
  }
  return spans;
}

function skipLimits(reader: Reader, what: string): void {
  const flags = reader.byte(`${what} limits flags`);
  if (flags !== 0 && flags !== 1) throw new WasmError(`${what}: unsupported limits flags ${String(flags)}`);
  reader.u32(`${what} minimum`);
  if (flags === 1) reader.u32(`${what} maximum`);
}

function readImports(bytes: Uint8Array, span: SectionSpan): ImportRef[] {
  const reader = new Reader(bytes, span.payloadStart, span.end);
  const count = reader.u32("the import count");
  const imports: ImportRef[] = [];
  for (let index = 0; index < count; index++) {
    const module = reader.name("an import module name");
    const name = reader.name("an import name");
    const kind = reader.byte("an import kind");
    switch (kind) {
      case 0x00: // function: type index
        reader.u32("an import type index");
        break;
      case 0x01: // table: reference type, limits
        reader.byte("a table element type");
        skipLimits(reader, "table");
        break;
      case 0x02: // memory: limits
        skipLimits(reader, "memory");
        break;
      case 0x03: // global: value type, mutability
        reader.byte("a global value type");
        reader.byte("a global mutability flag");
        break;
      case 0x04: // tag: attribute, type index
        reader.byte("a tag attribute");
        reader.u32("a tag type index");
        break;
      default:
        throw new WasmError(`unknown import kind ${String(kind)}`);
    }
    imports.push({ module, name });
  }
  if (reader.remaining !== 0) throw new WasmError("the import section has trailing bytes");
  return imports;
}

/** Reads the custom sections and the import list. Throws {@link WasmError} on anything malformed. */
export function parseWasm(bytes: Uint8Array): WasmSections {
  const spans = scanSections(bytes);
  const customSections = new Map<string, Uint8Array[]>();
  let imports: ImportRef[] | undefined;
  for (const span of spans) {
    if (span.id === CUSTOM_SECTION) {
      const reader = new Reader(bytes, span.payloadStart, span.end);
      const name = reader.name("a custom section name");
      const body = bytes.subarray(reader.offset, span.end);
      const bodies = customSections.get(name);
      if (bodies === undefined) customSections.set(name, [body]);
      else bodies.push(body);
    } else if (span.id === IMPORT_SECTION) {
      if (imports !== undefined) throw new WasmError("more than one import section");
      imports = readImports(bytes, span);
    }
  }
  return { customSections, imports: imports ?? [] };
}

/** The custom section name of a span, or undefined for another kind of section. */
export function customSectionName(bytes: Uint8Array, span: SectionSpan): string | undefined {
  if (span.id !== CUSTOM_SECTION) return undefined;
  return new Reader(bytes, span.payloadStart, span.end).name("a custom section name");
}
