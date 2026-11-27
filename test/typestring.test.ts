import { describe, expect, test } from "bun:test";
import { isReservedTypeName, isTypeString, MAX_TYPE_DEPTH, typeRefs, TypeStringError } from "../src/typestring.ts";

describe("type strings", () => {
  test("primitives have no references", () => {
    for (const text of ["u32", "i128", "address", "muxed_address", "bytes", "val", "void", "error"]) {
      expect(typeRefs(text)).toEqual([]);
    }
  });
  test("a bare name is a reference", () => {
    expect(typeRefs("Route")).toEqual(["Route"]);
  });
  test("references are found through Vec, Option, Map, Result and tuples, sorted and unique", () => {
    expect(typeRefs("Vec<Option<A>>")).toEqual(["A"]);
    expect(typeRefs("Map<Key,Vec<Val>>")).toEqual(["Key", "Val"]);
    expect(typeRefs("Result<(A,u32,Vec<B>),E>")).toEqual(["A", "B", "E"]);
    expect(typeRefs("Vec<Vec<(Vec<(Vec<address>,BytesN<32>,address)>,u32)>>")).toEqual([]);
    expect(typeRefs("Option<(Z,A,Z)>")).toEqual(["A", "Z"]);
  });
  test("the empty tuple and the one-element tuple are written () and (T,)", () => {
    expect(isTypeString("()")).toBe(true);
    expect(typeRefs("(A,)")).toEqual(["A"]);
    expect(isTypeString("(A)")).toBe(false);
  });
  test("malformed strings are rejected with a typed error", () => {
    for (const text of ["", "Vec<", "Vec<u32", "Vec<u32>>", "Map<u32>", "Option<>", "BytesN<>", "BytesN<x>", "u32 ", " u32", "Vec<u32> x", "(u32,", "(u32,u32,)", "1abc", "Option", "Result<u32>", "BytesN<01>"]) {
      expect(() => typeRefs(text)).toThrow(TypeStringError);
      expect(isTypeString(text)).toBe(false);
    }
  });
  test("nesting beyond the limit is rejected, the limit itself is accepted", () => {
    const nest = (depth: number): string => `${"Vec<".repeat(depth)}u32${">".repeat(depth)}`;
    expect(isTypeString(nest(MAX_TYPE_DEPTH))).toBe(true);
    expect(isTypeString(nest(MAX_TYPE_DEPTH + 1))).toBe(false);
  });
  test("builtin names are reserved", () => {
    expect(isReservedTypeName("u32")).toBe(true);
    expect(isReservedTypeName("Vec")).toBe(true);
    expect(isReservedTypeName("Route")).toBe(false);
  });
});
