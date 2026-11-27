import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { stripWasm } from "../scripts/strip-wasm.ts";
import { MAX_WASM_BYTES, parseWasm, scanSections, WasmError } from "../src/wasm.ts";
import { customSection, HEADER, importSection, leb, module, section } from "./support/wasm.ts";

const bytes = (...values: number[]): Uint8Array => Uint8Array.from(values);
const ROUTER_NEW = "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107";
const stripped = (hash: string): Uint8Array => readFileSync(new URL(`./fixtures/wasm/${hash}.stripped.wasm`, import.meta.url));

function rejects(input: Uint8Array, message: RegExp): void {
  expect(() => parseWasm(input)).toThrow(WasmError);
  expect(() => parseWasm(input)).toThrow(message);
}

describe("header", () => {
  test("a module with no sections parses to nothing", () => {
    const parsed = parseWasm(module());
    expect(parsed.customSections.size).toBe(0);
    expect(parsed.imports).toEqual([]);
  });
  test("bad magic is rejected", () => {
    rejects(bytes(0x01, 0x61, 0x73, 0x6d, 0x01, 0, 0, 0), /bad magic/);
    rejects(bytes(...new Array<number>(8).fill(0)), /bad magic/);
  });
  test("a wrong version is rejected", () => {
    rejects(bytes(0x00, 0x61, 0x73, 0x6d, 0x02, 0, 0, 0), /version/);
    rejects(bytes(0x00, 0x61, 0x73, 0x6d, 0x01, 0, 0, 1), /version/);
  });
  test("a file shorter than the header is rejected, including the empty file", () => {
    rejects(new Uint8Array(), /shorter/);
    rejects(bytes(0x00, 0x61, 0x73), /shorter/);
    rejects(bytes(0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00), /shorter/);
  });
});

describe("sections", () => {
  test("custom sections come back by name, other sections are skipped", () => {
    const parsed = parseWasm(module(section(1, [0, 0, 0]), customSection("alpha", [1, 2]), section(10, [9, 9]), customSection("beta", [])));
    expect([...parsed.customSections.keys()]).toEqual(["alpha", "beta"]);
    expect([...(parsed.customSections.get("alpha") ?? [])[0] ?? []]).toEqual([1, 2]);
    expect(parsed.customSections.get("beta")).toEqual([new Uint8Array()]);
  });
  test("a custom section name that repeats keeps every body, in file order", () => {
    const parsed = parseWasm(module(customSection("contractspecv0", [1]), customSection("other", [7]), customSection("contractspecv0", [2, 3])));
    expect((parsed.customSections.get("contractspecv0") ?? []).map((body) => [...body])).toEqual([[1], [2, 3]]);
  });
  test("a section that is cut off in its size is rejected", () => {
    rejects(bytes(...HEADER, 0x00), /size of section 0/);
    rejects(bytes(...HEADER, 0x00, 0x80), /size of section 0/);
  });
  test("a section whose payload is cut off is rejected", () => {
    const whole = module(customSection("contractspecv0", [1, 2, 3, 4]));
    rejects(whole.subarray(0, whole.length - 1), /remain/);
  });
  test("a section size past the end of the buffer is rejected, even a huge one", () => {
    rejects(bytes(...HEADER, 0x01, ...leb(5), 0x00), /remain/);
    rejects(bytes(...HEADER, 0x01, 0xff, 0xff, 0xff, 0xff, 0x0f), /remain/);
  });
  test("a custom section whose name runs past its payload is rejected", () => {
    rejects(module(section(0, [...leb(10), 0x61, 0x62])), /bytes declared/);
  });
  test("a custom section name that is not UTF-8 is rejected", () => {
    rejects(module(section(0, [2, 0xff, 0xfe])), /UTF-8/);
  });
  test("a custom section with no room for a name is rejected", () => {
    rejects(module(section(0, [])), /truncated/);
  });
});

describe("LEB128", () => {
  test("a size of more than five bytes is rejected", () => {
    rejects(bytes(...HEADER, 0x01, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00), /longer than 5 bytes/);
  });
  test("a fifth byte with bits past the 32nd is rejected", () => {
    rejects(bytes(...HEADER, 0x01, 0xff, 0xff, 0xff, 0xff, 0x1f), /does not fit 32 bits/);
  });
  test("a padded but in-range encoding is accepted", () => {
    const padded = bytes(...HEADER, 0x01, 0x81, 0x80, 0x80, 0x80, 0x00, 0x00);
    expect(parseWasm(padded).customSections.size).toBe(0);
  });
  test("the largest 32-bit value is read as 4294967295, not wrapped", () => {
    rejects(bytes(...HEADER, 0x01, 0xff, 0xff, 0xff, 0xff, 0x0f), /declares 4294967295 bytes/);
  });
});

describe("size cap", () => {
  test("a module of exactly the cap is read, one byte more is refused", () => {
    const overhead = module(customSection("x", [])).length;
    const body = new Array<number>(MAX_WASM_BYTES - overhead - 2).fill(0);
    // The size LEB grows with the body, so build, measure and pad to the exact cap.
    let exact = module(customSection("x", body));
    exact = module(customSection("x", new Array<number>(body.length + (MAX_WASM_BYTES - exact.length)).fill(0)));
    expect(exact.length).toBe(MAX_WASM_BYTES);
    expect(parseWasm(exact).customSections.has("x")).toBe(true);
    rejects(new Uint8Array(MAX_WASM_BYTES + 1), /byte limit/);
  });

  test("a module of the most possible same-named sections is read in linear time", () => {
    // Three bytes per section: id 0, size 1, an empty name. About 349,000 of them fit the cap;
    // copying the section list on every one took over a minute.
    const count = Math.floor((MAX_WASM_BYTES - HEADER.length) / 3);
    const input = new Uint8Array(HEADER.length + count * 3);
    input.set(HEADER, 0);
    for (let index = 0; index < count; index++) input.set([0x00, 0x01, 0x00], HEADER.length + index * 3);
    const started = performance.now();
    const parsed = parseWasm(input);
    expect(parsed.customSections.get("")?.length).toBe(count);
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe("imports", () => {
  test("module and name pairs are returned in file order", () => {
    const parsed = parseWasm(module(importSection([["l", "_"], ["x", "1"], ["l", "0"]])));
    expect(parsed.imports).toEqual([
      { module: "l", name: "_" },
      { module: "x", name: "1" },
      { module: "l", name: "0" },
    ]);
  });
  test("table, memory, global and tag imports are skipped over correctly", () => {
    const payload = [
      ...leb(5),
      ...[1, 0x61, 1, 0x62, 0x01, 0x70, 0x00, 0x01], // table funcref, limits min 1
      ...[1, 0x61, 1, 0x63, 0x02, 0x01, 0x01, 0x02], // memory limits min 1 max 2
      ...[1, 0x61, 1, 0x64, 0x03, 0x7f, 0x00], // global i32 const
      ...[1, 0x61, 1, 0x65, 0x04, 0x00, 0x00], // tag
      ...[1, 0x61, 1, 0x66, 0x00, 0x07], // function, type index 7
    ];
    expect(parseWasm(module(section(2, payload))).imports.map((entry) => entry.name)).toEqual(["b", "c", "d", "e", "f"]);
  });
  test("an unknown import kind, a count past the data and trailing bytes are rejected", () => {
    rejects(module(section(2, [1, 1, 0x61, 1, 0x62, 0x09])), /unknown import kind/);
    rejects(module(section(2, [...leb(3), 1, 0x61, 1, 0x62, 0x00, 0x00])), /truncated/);
    rejects(module(section(2, [1, 1, 0x61, 1, 0x62, 0x00, 0x00, 0xaa])), /trailing/);
  });
  test("unsupported limits flags are rejected", () => {
    rejects(module(section(2, [1, 1, 0x61, 1, 0x62, 0x02, 0x07, 0x00])), /limits flags/);
  });
  test("two import sections are rejected", () => {
    rejects(module(importSection([["a", "b"]]), importSection([["c", "d"]])), /more than one import section/);
  });
});

describe("hostile input never raises an untyped error", () => {
  const real = stripped(ROUTER_NEW);

  test("every prefix of a real module either parses or throws WasmError", () => {
    for (let length = 0; length <= real.length; length += 7) {
      try {
        parseWasm(real.subarray(0, length));
      } catch (error) {
        expect(error).toBeInstanceOf(WasmError);
      }
    }
  });

  test("random byte flips in a real module either parse or throw WasmError", () => {
    let seed = 0x2545f491;
    const next = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    for (let round = 0; round < 3000; round++) {
      const copy = Uint8Array.from(real);
      for (let flips = 0; flips < 1 + (next() % 4); flips++) copy[next() % copy.length] = next() & 0xff;
      try {
        parseWasm(copy);
      } catch (error) {
        expect(error).toBeInstanceOf(WasmError);
      }
    }
  });
});

describe("stripWasm", () => {
  test("keeps the import section and the spec and meta sections, in order, and parses back the same", () => {
    const full = module(
      section(1, [0, 0]),
      importSection([["l", "_"]]),
      section(3, [0]),
      section(10, [1, 2, 3]),
      customSection("contractenvmetav0", [1]),
      customSection("contractspecv0", [4, 5]),
      customSection("name", [9]),
      customSection("contractmetav0", [6]),
    );
    const out = stripWasm(full);
    expect(scanSections(out).map((span) => span.id)).toEqual([2, 0, 0]);
    const parsed = parseWasm(out);
    expect(parsed.imports).toEqual([{ module: "l", name: "_" }]);
    expect([...parsed.customSections.keys()]).toEqual(["contractspecv0", "contractmetav0"]);
  });
  test("a committed stripped fixture is a fixed point of the stripper", () => {
    expect(Buffer.from(stripWasm(real()))).toEqual(Buffer.from(real()));
    function real(): Uint8Array {
      return stripped(ROUTER_NEW);
    }
  });
});
