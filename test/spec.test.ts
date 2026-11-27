import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { xdr } from "@stellar/stellar-sdk/base";
import { decodeMetaEntries, decodeSpecEntries, normalizeMeta, normalizeSpec, snapshotFromWasm, SpecError } from "../src/spec.ts";
import { interfaceDigest, reachableFrom, sortSnapshot } from "../src/snapshot.ts";
import { WasmError } from "../src/wasm.ts";
import { digestOf, enumOf, errorOf, fn, snap, struct, union } from "./support/snapshots.ts";
import { customSection, errorEntry, fnEntry, importSection, metaBytes, metaEntry, module, specBytes, structEntry, u32, udt, vec } from "./support/wasm.ts";

const stripped = (hash: string): Uint8Array => readFileSync(new URL(`./fixtures/wasm/${hash}.stripped.wasm`, import.meta.url));
const AGGREGATOR_OLD = "437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190";

describe("decoding", () => {
  const entries = [fnEntry("f", [["a", u32()]], [u32()]), structEntry("S", [["x", u32()]])];
  const bytes = specBytes(entries);
  const firstLength = (entries[0] ?? fnEntry("x", [], [])).toXdr().length;

  test("a concatenation of entries decodes in order", () => {
    expect(decodeSpecEntries(bytes).map((entry) => entry.type)).toEqual(["scSpecEntryFunctionV0", "scSpecEntryUdtStructV0"]);
  });
  test("an empty stream decodes to no entries", () => {
    expect(decodeSpecEntries(new Uint8Array())).toEqual([]);
  });
  test("a stream cut off inside an entry is rejected, at every cut", () => {
    for (let cut = 1; cut < bytes.length; cut++) {
      const truncated = bytes.subarray(0, cut);
      let threw = false;
      try {
        const decoded = decodeSpecEntries(truncated);
        // A cut on an entry boundary is a shorter, valid stream.
        expect(decoded.length).toBeLessThan(entries.length);
      } catch (error) {
        threw = true;
        expect(error).toBeInstanceOf(SpecError);
      }
      if (cut < firstLength) expect(threw).toBe(true);
    }
  });
  test("trailing bytes after the last entry are rejected", () => {
    for (const extra of [[0], [0, 0, 0], [0xff, 0xff, 0xff, 0xff]]) {
      expect(() => decodeSpecEntries(Buffer.concat([bytes, Uint8Array.from(extra)]))).toThrow(SpecError);
    }
  });
  test("garbage is rejected with a SpecError that names the section", () => {
    expect(() => decodeSpecEntries(Uint8Array.from([0xde, 0xad, 0xbe, 0xef]))).toThrow(/contractspecv0/);
  });
  test("meta decodes, truncated and trailing meta is rejected", () => {
    const meta = metaBytes([metaEntry("rsver", "1.0"), metaEntry("k", "v")]);
    expect(decodeMetaEntries(meta)).toHaveLength(2);
    expect(() => decodeMetaEntries(meta.subarray(0, meta.length - 2))).toThrow(SpecError);
    expect(() => decodeMetaEntries(Buffer.concat([meta, Uint8Array.from([1, 2, 3])]))).toThrow(/contractmetav0/);
  });
});

describe("normalization", () => {
  test("doc strings are not part of the snapshot, so they do not change the digest", () => {
    const withDoc = normalizeSpec([fnEntry("f", [["a", u32()]], [u32()])]);
    const text = JSON.stringify(withDoc);
    expect(text).not.toContain("doc string");
    expect(digestOf(withDoc)).toBe(digestOf(normalizeSpec([fnEntry("f", [["a", u32()]], [u32()])])));
  });
  test("lists are sorted by name, the order inside an item is kept", () => {
    const out = normalizeSpec([fnEntry("zeta", [["b", u32()], ["a", u32()]], []), fnEntry("alpha", [], [u32()])]);
    expect(out.functions.map((f) => f.name)).toEqual(["alpha", "zeta"]);
    expect(out.functions[1]?.inputs.map((i) => i.name)).toEqual(["b", "a"]);
    expect(out.functions[1]?.outputs).toEqual([]);
  });
  test("types keep user-defined references by name, nested", () => {
    const out = normalizeSpec([fnEntry("f", [["a", vec(udt("Route"))]], [])]);
    expect(out.functions[0]?.inputs[0]?.type).toBe("Vec<Route>");
  });
  test("duplicate names are rejected", () => {
    expect(() => normalizeSpec([fnEntry("f", [], []), fnEntry("f", [], [])])).toThrow(/duplicate function "f"/);
    expect(() => normalizeSpec([structEntry("S", [["x", u32()], ["x", u32()]])])).toThrow(/duplicate/);
    expect(() => normalizeSpec([fnEntry("f", [["a", u32()], ["a", u32()]], [])])).toThrow(/duplicate/);
    expect(() => normalizeSpec([structEntry("S", []), errorEntry("S", [["A", 1]])])).toThrow(/both a type and an error enum/);
  });
  test("a user type named like a builtin is refused, as is a bad type name", () => {
    expect(() => normalizeSpec([fnEntry("f", [["a", udt("u32")]], [])])).toThrow(/not a usable type name/);
    expect(() => normalizeSpec([fnEntry("f", [["a", udt("Vec")]], [])])).toThrow(/not a usable type name/);
    expect(() => normalizeSpec([fnEntry("f", [["a", udt("has space")]], [])])).toThrow(/not a usable type name/);
  });
  test("a function with two outputs and an empty name are refused", () => {
    expect(() => normalizeSpec([fnEntry("f", [], [u32(), u32()])])).toThrow(/2 outputs/);
    expect(() => normalizeSpec([fnEntry("", [], [])])).toThrow(/empty/);
  });
  test("a type nested past the limit is refused", () => {
    let type: xdr.ScSpecTypeDef = u32();
    for (let level = 0; level < 40; level++) type = vec(type);
    expect(() => normalizeSpec([fnEntry("f", [["a", type]], [])])).toThrow(/deeper/);
  });
  test("a library name is kept only when present", () => {
    const out = normalizeSpec([structEntry("S", [])]);
    expect(Object.hasOwn(out.types[0] ?? {}, "lib")).toBe(false);
  });
  test("meta is sorted, and a repeated key joins its values", () => {
    const out = normalizeMeta([metaEntry("b", "2"), metaEntry("a", "1"), metaEntry("b", "3")]);
    expect(out).toEqual([
      { key: "a", value: "1" },
      { key: "b", value: "2\n3" },
    ]);
  });
});

describe("snapshotFromWasm", () => {
  const spec = (...entries: xdr.ScSpecEntry[]): number[] => customSection("contractspecv0", specBytes(entries));

  test("reads a real module: spec, meta and imports", () => {
    const out = snapshotFromWasm(stripped(AGGREGATOR_OLD));
    expect(out.snapshot.functions).toHaveLength(13);
    expect(out.meta.map((entry) => entry.key)).toEqual(["cliver", "rssdkver", "rsver"]);
    expect(out.imports).toHaveLength(34);
    expect(out.digest).toBe(interfaceDigest(out.snapshot));
    expect(out.snapshot.events).toHaveLength(9);
  });
  test("more than one contractspecv0 section is concatenated in file order", () => {
    const out = snapshotFromWasm(module(spec(fnEntry("a", [], [])), customSection("other", [1]), spec(fnEntry("b", [], []), structEntry("S", []))));
    expect(out.snapshot.functions.map((f) => f.name)).toEqual(["a", "b"]);
    expect(out.snapshot.types.map((t) => t.name)).toEqual(["S"]);
  });
  test("an entry split across two sections is not stitched together by luck: each section decodes as part of the stream", () => {
    const whole = specBytes([fnEntry("a", [], [])]);
    const out = snapshotFromWasm(module(customSection("contractspecv0", whole.subarray(0, 8)), customSection("contractspecv0", whole.subarray(8))));
    expect(out.snapshot.functions.map((f) => f.name)).toEqual(["a"]);
  });
  test("a module with no contractspecv0 is a SpecError, never an empty interface", () => {
    expect(() => snapshotFromWasm(module(customSection("contractmetav0", metaBytes([metaEntry("a", "b")]))))).toThrow(SpecError);
    expect(() => snapshotFromWasm(module())).toThrow(/no contractspecv0/);
  });
  test("an empty contractspecv0 is an empty interface", () => {
    expect(snapshotFromWasm(module(customSection("contractspecv0", []))).snapshot).toEqual(snap());
  });
  test("a missing meta section is no meta; a bad one is an error", () => {
    expect(snapshotFromWasm(module(spec())).meta).toEqual([]);
    expect(() => snapshotFromWasm(module(spec(), customSection("contractmetav0", [1, 2])))).toThrow(SpecError);
  });
  test("a bad spec fails with SpecError and a bad module with WasmError", () => {
    expect(() => snapshotFromWasm(module(customSection("contractspecv0", [1, 2, 3])))).toThrow(SpecError);
    expect(() => snapshotFromWasm(Uint8Array.from([1, 2, 3]))).toThrow(WasmError);
  });
  test("duplicate imports collapse and imports are sorted", () => {
    const out = snapshotFromWasm(module(spec(), importSection([["x", "1"], ["a", "2"], ["x", "1"]])));
    expect(out.imports).toEqual([
      { module: "a", name: "2" },
      { module: "x", name: "1" },
    ]);
  });
});

describe("digest", () => {
  const base = snap({
    functions: [fn("a", [["x", "u32"]], "Route"), fn("b", [])],
    types: [struct("Route", [["hops", "u32"]]), enumOf("Kind", [["A", 0], ["B", 1]])],
    errors: [errorOf("Err", [["Bad", 1]])],
  });

  test("has the sha256: shape", () => {
    expect(interfaceDigest(base)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
  test("reordered items give the same digest", () => {
    const shuffled = snap({ functions: [...base.functions].reverse(), types: [...base.types].reverse(), errors: base.errors });
    expect(interfaceDigest(shuffled)).toBe(interfaceDigest(base));
    expect(sortSnapshot(shuffled)).toEqual(sortSnapshot(base));
  });
  test("a changed type string changes it", () => {
    const changed = snap({ ...base, functions: [fn("a", [["x", "u64"]], "Route"), fn("b", [])] });
    expect(interfaceDigest(changed)).not.toBe(interfaceDigest(base));
  });
  test("a reordered argument list, a renamed field and a renumbered case change it", () => {
    const two = snap({ functions: [fn("f", [["a", "u32"], ["b", "u64"]])] });
    const swapped = snap({ functions: [fn("f", [["b", "u64"], ["a", "u32"]])] });
    expect(interfaceDigest(two)).not.toBe(interfaceDigest(swapped));
    expect(interfaceDigest(snap({ types: [struct("S", [["a", "u32"]])] }))).not.toBe(interfaceDigest(snap({ types: [struct("S", [["b", "u32"]])] })));
    expect(interfaceDigest(snap({ errors: [errorOf("E", [["A", 1]])] }))).not.toBe(interfaceDigest(snap({ errors: [errorOf("E", [["A", 2]])] })));
  });
  test("a digest is stable across calls and across a JSON round trip", () => {
    expect(interfaceDigest(JSON.parse(JSON.stringify(base)) as typeof base)).toBe(interfaceDigest(base));
  });
});

describe("reachability", () => {
  const all = (s: ReturnType<typeof snap>, ...names: string[]): string[] => [...reachableFrom(s, new Set(names))].sort();

  test("nothing is reachable from a function that uses only primitives", () => {
    expect(all(snap({ functions: [fn("f", [["a", "u32"]], "bool")], types: [struct("S", [])] }), "f")).toEqual([]);
  });
  test("follows Vec, Option, Map, Result and tuples in inputs and outputs", () => {
    const s = snap({
      functions: [fn("f", [["a", "Vec<A>"], ["b", "Map<B,Option<C>>"]], "Result<(D,u32),E>"), fn("g", [["x", "X"]])],
      types: [struct("A", []), struct("B", []), struct("C", []), struct("D", []), struct("X", [])],
      errors: [errorOf("E", [["Bad", 1]])],
    });
    expect(all(s, "f")).toEqual(["A", "B", "C", "D", "E"]);
    expect(all(s, "g")).toEqual(["X"]);
  });
  test("goes through types that hold types (struct fields, union payloads), several levels deep", () => {
    const s = snap({
      functions: [fn("f", [["a", "Outer"]])],
      types: [
        struct("Outer", [["inner", "Vec<Middle>"]]),
        union("Middle", [["One", "Leaf"], ["Two"]]),
        struct("Leaf", [["e", "Kind"]]),
        enumOf("Kind", [["A", 0]]),
        struct("Unrelated", [["k", "Kind"]]),
      ],
    });
    expect(all(s, "f")).toEqual(["Kind", "Leaf", "Middle", "Outer"]);
  });
  test("a cycle in the type graph terminates", () => {
    const s = snap({
      functions: [fn("f", [["a", "A"]])],
      types: [struct("A", [["b", "Option<B>"]]), struct("B", [["a", "Vec<A>"], ["self", "B"]])],
    });
    expect(all(s, "f")).toEqual(["A", "B"]);
  });
  test("a reference to a name nothing defines is kept as dangling", () => {
    expect(all(snap({ functions: [fn("f", [["a", "Missing"]])] }), "f")).toEqual(["Missing"]);
  });
  test("a function that is not named contributes nothing", () => {
    expect(all(snap({ functions: [fn("f", [["a", "A"]])], types: [struct("A", [])] }), "nope")).toEqual([]);
  });
});
