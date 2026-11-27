import { describe, expect, test } from "bun:test";
import { diffImports, diffMeta, diffSnapshots, isNotableMetaKey, UsesError, type InterfaceChange } from "../src/interface-diff.ts";
import type { Snapshot } from "../src/snapshot.ts";
import { enumOf, errorOf, event, fn, snap, struct, union } from "./support/snapshots.ts";

/** Every case here is SYNTHETIC: snapshots written by hand to exercise one rule at a time. */

function classes(oldS: Snapshot, newS: Snapshot, uses: readonly string[] | undefined): string[] {
  return diffSnapshots(oldS, newS, uses).changes.map((c) => `${c.classification}:${c.change}:${c.name}${c.member === undefined ? "" : `.${c.member}`}`);
}

const only = (changes: readonly InterfaceChange[]): InterfaceChange => {
  expect(changes).toHaveLength(1);
  const [first] = changes;
  if (first === undefined) throw new Error("unreachable");
  return first;
};

describe("functions", () => {
  const f = fn("swap", [["user", "address"], ["amount", "u128"]], "u128");

  test("identical interfaces have no changes", () => {
    const s = snap({ functions: [f] });
    expect(diffSnapshots(s, s, ["swap"])).toEqual({ changes: [], unreferencedRemovals: [] });
    expect(diffSnapshots(s, s, undefined).changes).toEqual([]);
  });
  test("an added function is informational, used or not, declared or not", () => {
    const next = snap({ functions: [f, fn("extra", [])] });
    expect(classes(snap({ functions: [f] }), next, ["swap"])).toEqual(["informational:added:extra"]);
    expect(classes(snap({ functions: [f] }), next, undefined)).toEqual(["informational:added:extra"]);
  });
  test("a removed function is breaking when used, potentially breaking when uses is undeclared, non-breaking otherwise", () => {
    const old = snap({ functions: [f, fn("other", [])] });
    const next = snap({ functions: [fn("other", [])] });
    expect(classes(old, next, ["swap"])).toEqual(["breaking:removed:swap"]);
    expect(classes(old, next, undefined)).toEqual(["potentially-breaking:removed:swap"]);
    expect(classes(old, next, ["other"])).toEqual(["non-breaking:removed:swap"]);
    expect(classes(old, next, [])).toEqual(["non-breaking:removed:swap"]);
  });
  test.each([
    ["an added argument", fn("swap", [["user", "address"], ["amount", "u128"], ["min", "u128"]], "u128"), /argument count 2 -> 3/],
    ["a removed argument", fn("swap", [["user", "address"]], "u128"), /argument count 2 -> 1/],
    ["a retyped argument", fn("swap", [["user", "address"], ["amount", "u64"]], "u128"), /argument amount type u128 -> u64/],
    ["a renamed argument", fn("swap", [["user", "address"], ["qty", "u128"]], "u128"), /argument 2 renamed amount -> qty/],
    ["reordered arguments", fn("swap", [["amount", "u128"], ["user", "address"]], "u128"), /arguments reordered/],
    ["a changed return type", fn("swap", [["user", "address"], ["amount", "u128"]], "i128"), /return type u128 -> i128/],
    ["a dropped return value", fn("swap", [["user", "address"], ["amount", "u128"]]), /return type u128 -> \(\)/],
  ])("%s is breaking when used, potentially breaking when undeclared, non-breaking when not used", (_label, changed, pattern) => {
    const old = snap({ functions: [f] });
    const next = snap({ functions: [changed] });
    const used = only(diffSnapshots(old, next, ["swap"]).changes);
    expect(used.classification).toBe("breaking");
    expect(used.message).toMatch(pattern);
    expect(only(diffSnapshots(old, next, undefined).changes).classification).toBe("potentially-breaking");
    expect(only(diffSnapshots({ functions: [f, fn("o", [])], types: [], errors: [], events: [] }, { functions: [changed, fn("o", [])], types: [], errors: [], events: [] }, ["o"]).changes).classification).toBe("non-breaking");
  });
  test("a change in a function that is not used says so", () => {
    const old = snap({ functions: [f, fn("o", [])] });
    const next = snap({ functions: [fn("swap", [], "u128"), fn("o", [])] });
    expect(only(diffSnapshots(old, next, ["o"]).changes).message).toContain("not in uses");
  });
  test("an undeclared uses is said in the message of a serious change", () => {
    const change = only(diffSnapshots(snap({ functions: [f] }), snap(), undefined).changes);
    expect(change.message).toContain("uses is not declared");
  });
});

describe("uses", () => {
  const s = snap({ functions: [fn("a", []), fn("b", [])] });
  test("a function that does not exist is a UsesError that names it", () => {
    expect(() => diffSnapshots(s, s, ["a", "typo"])).toThrow(UsesError);
    expect(() => diffSnapshots(s, s, ["a", "typo"])).toThrow(/typo/);
    try {
      diffSnapshots(s, s, ["zz", "yy", "a"]);
    } catch (error) {
      expect(error instanceof UsesError && error.unknown).toEqual(["yy", "zz"]);
    }
  });
  test("a function that exists only in the new interface is not in the pinned interface", () => {
    expect(() => diffSnapshots(s, snap({ functions: [fn("a", []), fn("b", []), fn("c", [])] }), ["c"])).toThrow(/does not have: c/);
  });
  test("a function removed in the new interface is fine to name", () => {
    expect(() => diffSnapshots(s, snap(), ["a"])).not.toThrow();
  });
  test("an empty declared list uses nothing", () => {
    expect(classes(s, snap(), [])).toEqual(["non-breaking:removed:a", "non-breaking:removed:b"]);
  });
});

describe("struct changes", () => {
  const oldS = snap({ functions: [fn("f", [["a", "S"]]), fn("g", [])], types: [struct("S", [["x", "u32"], ["y", "u64"]])] });
  const withFields = (fields: readonly (readonly [string, string])[]): Snapshot => snap({ functions: [fn("f", [["a", "S"]]), fn("g", [])], types: [struct("S", fields)] });

  test("a field added, removed or retyped is breaking when the struct is reachable from a used function", () => {
    expect(classes(oldS, withFields([["x", "u32"], ["y", "u64"], ["z", "u32"]]), ["f"])).toEqual(["breaking:field-added:S.z"]);
    expect(classes(oldS, withFields([["x", "u32"]]), ["f"])).toEqual(["breaking:field-removed:S.y"]);
    expect(classes(oldS, withFields([["x", "u32"], ["y", "i64"]]), ["f"])).toEqual(["breaking:field-retyped:S.y"]);
  });
  test("a renamed field is a removal and an addition, and the removal is breaking", () => {
    expect(classes(oldS, withFields([["x", "u32"], ["w", "u64"]]), ["f"])).toEqual(["breaking:field-added:S.w", "breaking:field-removed:S.y"]);
  });
  test("reordering the fields of a named struct is not a change", () => {
    expect(classes(oldS, withFields([["y", "u64"], ["x", "u32"]]), ["f"])).toEqual([]);
  });
  test("the same change is non-breaking when no used function reaches the struct, and an addition is informational", () => {
    expect(classes(oldS, withFields([["x", "u32"]]), ["g"])).toEqual(["non-breaking:field-removed:S.y"]);
    expect(classes(oldS, withFields([["x", "u32"], ["y", "u64"], ["z", "u32"]]), ["g"])).toEqual(["informational:field-added:S.z"]);
  });
  test("with uses undeclared every function counts, and the class is potentially breaking", () => {
    expect(classes(oldS, withFields([["x", "u32"]]), undefined)).toEqual(["potentially-breaking:field-removed:S.y"]);
  });
  test("a type added is informational, a type that changed kind is breaking when reachable", () => {
    expect(classes(snap(), snap({ types: [struct("N", [])] }), undefined)).toEqual(["informational:added:N"]);
    const asEnum = snap({ functions: [fn("f", [["a", "S"]])], types: [enumOf("S", [["A", 0]])] });
    const asStruct = snap({ functions: [fn("f", [["a", "S"]])], types: [struct("S", [])] });
    expect(classes(asStruct, asEnum, ["f"])).toEqual(["breaking:kind-changed:S"]);
  });
});

describe("reachability decides which types matter", () => {
  const types = [
    struct("Top", [["mid", "Vec<Mid>"]]),
    union("Mid", [["A", "Leaf"], ["B"]]),
    struct("Leaf", [["n", "u32"]]),
    struct("Cyc", [["me", "Option<Cyc>"], ["leaf", "Map<u32,Leaf>"]]),
    struct("Island", [["n", "u32"]]),
  ];
  const functions = [fn("deep", [["t", "Top"]]), fn("cycle", [["c", "(u32,Cyc)"]]), fn("plain", [])];
  const oldS = snap({ functions, types });
  const changedLeaf = snap({ functions, types: types.map((t) => (t.name === "Leaf" ? struct("Leaf", [["n", "u64"]]) : t)) });
  const changedIsland = snap({ functions, types: types.map((t) => (t.name === "Island" ? struct("Island", [["n", "u64"]]) : t)) });

  test("a type three levels down, through Vec, a union and a struct, is reachable", () => {
    expect(classes(oldS, changedLeaf, ["deep"])).toEqual(["breaking:field-retyped:Leaf.n"]);
  });
  test("a type inside a cycle, through Option, Map and a tuple, is reachable", () => {
    expect(classes(oldS, changedLeaf, ["cycle"])).toEqual(["breaking:field-retyped:Leaf.n"]);
  });
  test("a function that reaches nothing makes the change non-breaking", () => {
    expect(classes(oldS, changedLeaf, ["plain"])).toEqual(["non-breaking:field-retyped:Leaf.n"]);
  });
  test("a type nothing references is never reached, even when every function is used", () => {
    expect(classes(oldS, changedIsland, undefined)).toEqual(["non-breaking:field-retyped:Island.n"]);
  });
  test("a type that a used function reaches only in the new interface still matters", () => {
    const old = snap({ functions: [fn("f", [])], types: [struct("S", [["a", "u32"]])] });
    const next = snap({ functions: [fn("f", [["s", "S"]])], types: [struct("S", [["a", "u64"]])] });
    expect(classes(old, next, ["f"])).toEqual(["breaking:changed:f", "breaking:field-retyped:S.a"]);
  });
});

describe("union changes", () => {
  const mk = (cases: readonly (readonly [string, ...string[]])[]): Snapshot =>
    snap({ functions: [fn("f", [["a", "U"]]), fn("g", [])], types: [union("U", cases)] });
  const oldS = mk([["A"], ["B", "u32"]]);

  test("a case added may break exhaustive matchers and is not breaking", () => {
    const change = only(diffSnapshots(oldS, mk([["A"], ["B", "u32"], ["C", "u64"]]), ["f"]).changes);
    expect(change.classification).toBe("may-break-matchers");
    expect(change.message).toContain("may break exhaustive matchers");
  });
  test("a case added stays may-break-matchers when uses is undeclared", () => {
    expect(classes(oldS, mk([["A"], ["B", "u32"], ["C"]]), undefined)).toEqual(["may-break-matchers:case-added:U.C"]);
  });
  test("a case removed or retyped is breaking", () => {
    expect(classes(oldS, mk([["A"]]), ["f"])).toEqual(["breaking:case-removed:U.B"]);
    expect(classes(oldS, mk([["A"], ["B", "u64"]]), ["f"])).toEqual(["breaking:case-retyped:U.B"]);
    expect(classes(oldS, mk([["A", "u32"], ["B", "u32"]]), ["f"])).toEqual(["breaking:case-retyped:U.A"]);
  });
  test("reordering the cases is not a change", () => {
    expect(classes(oldS, mk([["B", "u32"], ["A"]]), ["f"])).toEqual([]);
  });
  test("an unreachable union: additions are informational, removals non-breaking", () => {
    expect(classes(oldS, mk([["A"], ["B", "u32"], ["C"]]), ["g"])).toEqual(["informational:case-added:U.C"]);
    expect(classes(oldS, mk([["A"]]), ["g"])).toEqual(["non-breaking:case-removed:U.B"]);
  });
});

describe("enum changes", () => {
  const mk = (cases: readonly (readonly [string, number])[]): Snapshot =>
    snap({ functions: [fn("f", [["a", "E"]]), fn("g", [])], types: [enumOf("E", cases)] });
  const oldS = mk([["A", 0], ["B", 1]]);

  test("a value renumbered or a case removed is breaking, a case added is informational", () => {
    expect(classes(oldS, mk([["A", 0], ["B", 2]]), ["f"])).toEqual(["breaking:case-renumbered:E.B"]);
    expect(classes(oldS, mk([["A", 0]]), ["f"])).toEqual(["breaking:case-removed:E.B"]);
    expect(classes(oldS, mk([["A", 0], ["B", 1], ["C", 2]]), ["f"])).toEqual(["informational:case-added:E.C"]);
  });
  test("the same changes are non-breaking when the enum is not reachable", () => {
    expect(classes(oldS, mk([["A", 0], ["B", 2]]), ["g"])).toEqual(["non-breaking:case-renumbered:E.B"]);
  });
  test("undeclared uses reads potentially breaking", () => {
    expect(classes(oldS, mk([["A", 5], ["B", 1]]), undefined)).toEqual(["potentially-breaking:case-renumbered:E.A"]);
  });
});

describe("error enums", () => {
  const mk = (cases: readonly (readonly [string, number])[], output = "Result<u32,Err>"): Snapshot =>
    snap({ functions: [fn("f", [], output), fn("g", [], "u32")], errors: [errorOf("Err", cases)] });
  const oldS = mk([["Bad", 1], ["Worse", 2]]);

  test("added codes are informational and listed", () => {
    expect(classes(oldS, mk([["Bad", 1], ["Worse", 2], ["New", 3]]), ["f"])).toEqual(["informational:code-added:Err.New"]);
  });
  test("a code removed or renumbered is breaking when the enum is the error type of a used function", () => {
    expect(classes(oldS, mk([["Bad", 1]]), ["f"])).toEqual(["breaking:code-removed:Err.Worse"]);
    expect(classes(oldS, mk([["Bad", 1], ["Worse", 9]]), ["f"])).toEqual(["breaking:code-renumbered:Err.Worse"]);
  });
  test("it is breaking when the enum is only reachable from a used function, through another type", () => {
    const wrap = (cases: readonly (readonly [string, number])[]): Snapshot =>
      snap({ functions: [fn("f", [["w", "Wrapper"]])], types: [struct("Wrapper", [["e", "Err"]])], errors: [errorOf("Err", cases)] });
    expect(classes(wrap([["Bad", 1]]), wrap([["Bad", 2]]), ["f"])).toEqual(["breaking:code-renumbered:Err.Bad"]);
  });
  test("it is non-breaking when the used functions do not reach the enum", () => {
    expect(classes(oldS, mk([["Bad", 1]]), ["g"])).toEqual(["non-breaking:code-removed:Err.Worse"]);
    expect(classes(oldS, mk([["Bad", 7], ["Worse", 2]]), ["g"])).toEqual(["non-breaking:code-renumbered:Err.Bad"]);
  });
  test("an enum no function mentions is non-breaking even with uses undeclared", () => {
    const orphan = snap({ functions: [fn("g", [], "u32")], errors: [errorOf("Err", [["Bad", 1]])] });
    const renumbered = snap({ functions: [fn("g", [], "u32")], errors: [errorOf("Err", [["Bad", 2]])] });
    expect(classes(orphan, renumbered, undefined)).toEqual(["non-breaking:code-renumbered:Err.Bad"]);
  });
  test("an undeclared uses reads potentially breaking for a reachable enum", () => {
    expect(classes(oldS, mk([["Bad", 1]]), undefined)).toEqual(["potentially-breaking:code-removed:Err.Worse"]);
  });
  test("a whole error enum added is informational", () => {
    expect(classes(snap(), snap({ errors: [errorOf("Fresh", [["A", 1]])] }), undefined)).toEqual(["informational:added:Fresh"]);
  });
});

describe("spec shaking", () => {
  const types = [struct("Used", [["a", "u32"]]), struct("Gone", [["a", "u32"]]), enumOf("GoneEnum", [["A", 0]]), union("GoneUnion", [["A"]])];
  const errors = [errorOf("GoneErr", [["A", 1]])];

  test("a type no old function referenced, that left the spec, is listed and never breaking", () => {
    const old = snap({ functions: [fn("f", [["u", "Used"]])], types, errors });
    const next = snap({ functions: [fn("f", [["u", "Used"]])], types: [struct("Used", [["a", "u32"]])] });
    const diff = diffSnapshots(old, next, ["f"]);
    expect(diff.changes).toEqual([]);
    expect(diff.unreferencedRemovals).toEqual([
      { name: "Gone", kind: "struct" },
      { name: "GoneEnum", kind: "enum" },
      { name: "GoneErr", kind: "error" },
      { name: "GoneUnion", kind: "union" },
    ]);
    expect(diffSnapshots(old, next, undefined).changes).toEqual([]);
  });
  test("a type that an old function referenced is reported through that function, not as a type removal", () => {
    const old = snap({ functions: [fn("f", [["g", "Gone"]])], types: [struct("Gone", [["a", "u32"]])] });
    const next = snap({ functions: [fn("f", [["g", "u32"]])] });
    const diff = diffSnapshots(old, next, ["f"]);
    expect(diff.unreferencedRemovals).toEqual([]);
    expect(diff.changes.map((c) => `${c.classification}:${c.change}:${c.name}`)).toEqual(["breaking:changed:f"]);
  });
  test("a type reachable only through a removed function is covered by that removal", () => {
    const old = snap({ functions: [fn("f", [["g", "Outer"]])], types: [struct("Outer", [["i", "Inner"]]), struct("Inner", [])] });
    const diff = diffSnapshots(old, snap(), ["f"]);
    expect(diff.unreferencedRemovals).toEqual([]);
    expect(diff.changes.map((c) => c.change)).toEqual(["removed"]);
  });
  test("a type that is referenced only through another type counts as referenced", () => {
    const old = snap({ functions: [fn("f", [["g", "Outer"]])], types: [struct("Outer", [["i", "Inner"]]), struct("Inner", [])] });
    const next = snap({ functions: [fn("f", [["g", "Outer"]])], types: [struct("Outer", [])] });
    const diff = diffSnapshots(old, next, ["f"]);
    expect(diff.unreferencedRemovals).toEqual([]);
    expect(diff.changes.map((c) => `${c.classification}:${c.change}`)).toEqual(["breaking:field-removed"]);
  });
  test("a type that left the spec while the new signatures still name it is reported", () => {
    const old = snap({ functions: [fn("f", [["g", "Gone"]])], types: [struct("Gone", [])] });
    const next = snap({ functions: [fn("f", [["g", "Gone"]])] });
    expect(classes(old, next, ["f"])).toEqual(["breaking:removed:Gone"]);
    expect(classes(old, next, undefined)).toEqual(["potentially-breaking:removed:Gone"]);
    const other = snap({ functions: [fn("f", [["g", "Gone"]]), fn("o", [])], types: [struct("Gone", [])] });
    const otherNext = snap({ functions: [fn("f", [["g", "Gone"]]), fn("o", [])] });
    expect(classes(other, otherNext, ["o"])).toEqual(["non-breaking:removed:Gone"]);
  });
});

describe("events", () => {
  const e1 = event("Swap", ["swap"], [["token", "address", "topic"], ["amount", "i128", "data"]]);
  test("added, removed and changed events are informational, never breaking", () => {
    expect(classes(snap(), snap({ events: [e1] }), undefined)).toEqual(["informational:added:Swap"]);
    expect(classes(snap({ events: [e1] }), snap(), undefined)).toEqual(["informational:removed:Swap"]);
    const changed = event("Swap", ["swap"], [["token", "address", "topic"], ["amount", "u128", "data"]]);
    const result = diffSnapshots(snap({ events: [e1] }), snap({ events: [changed] }), undefined).changes;
    expect(only(result).classification).toBe("informational");
    expect(only(result).message).toContain("never classified as breaking");
  });
});

describe("meta", () => {
  test("added, removed and changed keys are informational", () => {
    const out = diffMeta([{ key: "a", value: "1" }, { key: "b", value: "2" }], [{ key: "b", value: "3" }, { key: "c", value: "4" }]);
    expect(out.map((c) => `${c.classification}:${c.change}:${c.name}`)).toEqual(["informational:removed:a", "informational:changed:b", "informational:added:c"]);
  });
  test("toolchain, source and build keys are flagged notable", () => {
    for (const key of ["rsver", "rssdkver", "rssdk_spec_shaking", "source_repo", "home_domain", "source_rev", "bldimg", "bldenv_0"]) {
      expect(isNotableMetaKey(key)).toBe(true);
      expect(only(diffMeta([], [{ key, value: "x" }])).notable).toBe(true);
    }
    expect(isNotableMetaKey("cliver")).toBe(false);
    expect(Object.hasOwn(only(diffMeta([], [{ key: "cliver", value: "x" }])), "notable")).toBe(false);
  });
  test("no difference, no change", () => {
    expect(diffMeta([{ key: "a", value: "1" }], [{ key: "a", value: "1" }])).toEqual([]);
  });
});

describe("imports", () => {
  test("added and removed names are informational", () => {
    const out = diffImports([{ module: "l", name: "_" }, { module: "x", name: "1" }], [{ module: "l", name: "_" }, { module: "m", name: "4" }]);
    expect(out.map((c) => `${c.classification}:${c.change}:${c.name}`)).toEqual(["informational:added:m.4", "informational:removed:x.1"]);
  });
  test("identical lists have no changes", () => {
    expect(diffImports([{ module: "l", name: "_" }], [{ module: "l", name: "_" }])).toEqual([]);
  });
});
