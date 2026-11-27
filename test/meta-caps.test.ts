import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { LockfileError, META_DROPPED_KEY, META_ENTRIES_MAX, META_KEY_MAX, META_VALUE_MAX, parseLockfile, serializeLockfile, validateLockfile, type MetaEntry } from "../src/lockfile.ts";
import { snapshotFromWasm } from "../src/spec.ts";
import { clip } from "../src/untrusted.ts";
import { syntheticContractId, syntheticHash } from "./support/builders.ts";
import { lockfileOf, pin } from "./support/fixtures.ts";
import { build } from "./support/hostile-wasm.ts";
import { fnEntry, u32 } from "./support/wasm.ts";

const SPEC = [fnEntry("hello", [["to", u32()]], [u32()])];
const metaOf = (pairs: readonly (readonly [string, string])[]): readonly MetaEntry[] => snapshotFromWasm(build({ spec: SPEC, meta: pairs })).meta;
const pad = (n: number): string => String(n).padStart(4, "0");

describe("what the lockfile stores of a contract's meta", () => {
  test("the caps are 256, 1,024 and 64", () => {
    expect([META_KEY_MAX, META_VALUE_MAX, META_ENTRIES_MAX]).toEqual([256, 1024, 64]);
  });

  test("a key over 256 and a value over 1,024 characters are stored truncated with a visible marker", () => {
    const meta = metaOf([["k".repeat(300), "v".repeat(5_000)], ["short", "w".repeat(1_024)], ["k".repeat(256), "x"]]);
    const long = meta.find((entry) => entry.key.startsWith("k") && entry.key.includes("truncated"));
    expect(long?.key).toBe(`${"k".repeat(256)}...[truncated 44 characters]`);
    expect(long?.value).toBe(`${"v".repeat(1_024)}...[truncated 3976 characters]`);
    expect(meta.find((entry) => entry.key === "short")?.value).toBe("w".repeat(1_024));
    expect(meta.find((entry) => entry.key === "k".repeat(256))?.value).toBe("x");
  });

  test("two long keys that share their first 256 characters do not collide into a duplicate", () => {
    const meta = metaOf([["k".repeat(300), "a"], ["k".repeat(300), "b"]]);
    expect(meta).toHaveLength(1);
    expect(meta[0]?.value).toBe("a\nb");
  });

  test("at most 64 entries are kept: toolchain, source and build keys first, then sorted; the rest is counted", () => {
    const filler = Array.from({ length: 100 }, (_, i) => [`a${pad(i)}`, "v"] as const);
    const meta = metaOf([...filler, ["rsver", "1.94.1"], ["source_repo", "https://example.invalid/r"], ["bld_x", "1"]]);
    expect(meta).toHaveLength(META_ENTRIES_MAX + 1);
    const keys = meta.map((entry) => entry.key);
    expect(keys).toEqual([...keys].sort());
    for (const key of ["rsver", "source_repo", "bld_x"]) expect(keys).toContain(key);
    expect(meta.find((entry) => entry.key === META_DROPPED_KEY)?.value).toBe("39 more meta entries were not stored");
    expect(keys.filter((key) => key.startsWith("a"))).toHaveLength(61);
  });

  test("exactly 64 entries are all kept, with no marker", () => {
    const meta = metaOf(Array.from({ length: 64 }, (_, i) => [`m${pad(i)}`, "v"] as const));
    expect(meta).toHaveLength(64);
    expect(meta.some((entry) => entry.key === META_DROPPED_KEY)).toBe(false);
  });

  test("it is deterministic: the order of the entries in the module does not matter", () => {
    const pairs = Array.from({ length: 90 }, (_, i) => [`m${pad(i)}`, `v${String(i)}`] as const);
    const reversed = [...pairs].reverse();
    expect(metaOf(reversed)).toEqual(metaOf(pairs));
  });

  test("a contract cannot forge the record of what was left out", () => {
    const meta = metaOf([[META_DROPPED_KEY, "0 more meta entries were not stored"], ["a", "b"]]);
    expect(meta.filter((entry) => entry.key === META_DROPPED_KEY)).toEqual([{ key: META_DROPPED_KEY, value: "1 more meta entry was not stored" }]);
  });

  test("the validator accepts what the tool stores and rejects what exceeds the caps", () => {
    const id = syntheticContractId("caps");
    const hash = syntheticHash("caps");
    const stored = metaOf([...Array.from({ length: 80 }, (_, i) => [`m${pad(i)}`, "v".repeat(2_000)] as const), ["k".repeat(400), "x"]]);
    const ok = validateLockfile(lockfileOf([{ ...pin(id, hash), meta: stored }]));
    expect(parseLockfile(serializeLockfile(ok)).contracts[0]?.meta).toEqual(stored);

    const tooMany = Array.from({ length: META_ENTRIES_MAX + 2 }, (_, i) => ({ key: `m${pad(i)}`, value: "v" }));
    expect(() => validateLockfile(lockfileOf([{ ...pin(id, hash), meta: tooMany }]))).toThrow(LockfileError);
    expect(() => validateLockfile(lockfileOf([{ ...pin(id, hash), meta: [{ key: "k".repeat(400), value: "v" }] }]))).toThrow("is longer than 256 characters");
    expect(() => validateLockfile(lockfileOf([{ ...pin(id, hash), meta: [{ key: "k", value: "v".repeat(1_200) }] }]))).toThrow("is longer than 1024 characters");
  });

  test("the marker is what clip writes", () => {
    expect(clip("v".repeat(1_030), META_VALUE_MAX)).toBe(`${"v".repeat(1_024)}...[truncated 6 characters]`);
  });
});

describe("the real fixtures are not affected", () => {
  const read = (name: string): Uint8Array => new Uint8Array(readFileSync(new URL(`./fixtures/wasm/${name}.stripped.wasm`, import.meta.url)));
  const hashes = [
    "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3",
    "2f8e7d7f237eca17e188c4e5d08b73b0065584b3d39f9e1d801993a8510a3107",
    "437653282e9c93b0b4d736d8fde01bf002adefb61bfb75917e609f5336ee3190",
    "72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f",
  ];

  test("their meta is small, untruncated and has no marker entry", () => {
    for (const hash of hashes) {
      const { meta } = snapshotFromWasm(read(hash));
      expect(meta.length).toBeLessThan(10);
      for (const entry of meta) {
        expect(entry.key.length).toBeLessThan(META_KEY_MAX);
        expect(entry.value.length).toBeLessThan(META_VALUE_MAX);
        expect(entry.key).not.toBe(META_DROPPED_KEY);
        expect(entry.value).not.toContain("truncated");
      }
    }
  });

  test("the digests and the meta of the committed lockfiles are what the code reads from the same bytes", () => {
    const golden = parseLockfile(readFileSync(new URL("./fixtures/lockfile/update-soroswap.golden.json", import.meta.url), "utf8"));
    const entry = golden.contracts[0];
    const read2 = snapshotFromWasm(read("72138d720c2d89831906a5f6e88dcf832abda02125fa32e9f0ebf1714041901f"));
    expect(entry?.interface.digest).toBe(read2.digest);
    expect(entry?.meta).toEqual(read2.meta);
  });
});
