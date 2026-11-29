import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  emptyLockfile,
  LockfileError,
  parseLockfile,
  serializeLockfile,
  validateLockfile,
} from "../src/lockfile.ts";
import { isRecord } from "../src/json.ts";
import { interfaceDigest, type Snapshot } from "../src/snapshot.ts";
import { networkIdOf, NETWORK_PASSPHRASES } from "../src/network.ts";

const legacy = readFileSync(new URL("./fixtures/lockfile/legacy.json", import.meta.url), "utf8");
const canonical = readFileSync(new URL("./fixtures/lockfile/canonical.json", import.meta.url), "utf8");
const AQUARIUS = "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK";

/** The fixture as plain JSON, edited by `edit`, as text. */
function variant(edit: (root: Record<string, unknown>, contracts: Record<string, unknown>[]) => void): string {
  const root: unknown = JSON.parse(legacy);
  if (!isRecord(root) || !Array.isArray(root["contracts"])) throw new Error("fixture shape");
  edit(root, root["contracts"] as Record<string, unknown>[]);
  return JSON.stringify(root);
}

function issuesOf(text: string): string[] {
  try {
    parseLockfile(text);
  } catch (error) {
    if (error instanceof LockfileError) return error.issues.map((i) => `${i.path}: ${i.message}`);
    throw error;
  }
  return [];
}

function aqua(contracts: Record<string, unknown>[]): Record<string, unknown> {
  const found = contracts.find((c) => c["id"] === AQUARIUS);
  if (!found) throw new Error("fixture lacks the router");
  return found;
}

describe("round trip", () => {
  test("the canonical fixture serializes back to the identical bytes", () => {
    expect(serializeLockfile(parseLockfile(canonical))).toBe(canonical);
  });

  test("parse of serialize is deeply equal to the value", () => {
    const lockfile = parseLockfile(canonical);
    expect(parseLockfile(serializeLockfile(lockfile))).toEqual(lockfile);
  });

  test("an empty lockfile round-trips for both networks", () => {
    for (const network of ["mainnet", "testnet"] as const) {
      const text = serializeLockfile(emptyLockfile(network));
      expect(serializeLockfile(parseLockfile(text))).toBe(text);
    }
  });

  test("shuffled keys, contracts and lists normalize to the canonical text", () => {
    const shuffled = variant((root, contracts) => {
      contracts.reverse();
      const router = aqua(contracts);
      router["uses"] = ["swap_chained", "estimate_swap_chained"];
      router["meta"] = [
        { value: "synthetic", key: "rsver" },
        { value: "synthetic", key: "rssdkver" },
      ];
      root["contracts"] = contracts;
    });
    expect(serializeLockfile(parseLockfile(shuffled))).toBe(canonical);
  });

  test("serialize validates its input", () => {
    const lockfile = parseLockfile(canonical);
    const broken = { ...lockfile, network: "testnet" as const };
    expect(() => serializeLockfile(broken)).toThrow(LockfileError);
  });

  test("validateLockfile accepts the parsed value and rejects non-objects", () => {
    expect(validateLockfile(JSON.parse(canonical)).contracts).toHaveLength(2);
    expect(() => validateLockfile(null)).toThrow(LockfileError);
    expect(() => validateLockfile([])).toThrow(LockfileError);
  });
});

describe("rejections", () => {
  test("invalid JSON", () => {
    expect(issuesOf("{")[0]).toContain("not valid JSON");
  });

  test("unsupported version", () => {
    expect(issuesOf(variant((r) => (r["version"] = 2)))).toEqual([
      "$.version: unsupported version, this tool reads version 1",
    ]);
  });

  test("an empty object reports each missing field once", () => {
    expect(issuesOf("{}")).toEqual([
      "$.version: is required",
      "$.network: is required",
      "$.networkId: is required",
      "$.contracts: is required",
    ]);
  });

  test("unknown fields at every level", () => {
    expect(issuesOf(variant((r) => (r["extra"] = 1)))).toEqual(["$.extra: is not a known field"]);
    expect(issuesOf(variant((_, c) => (aqua(c)["typo"] = 1)))).toEqual([
      "$.contracts[1].typo: is not a known field",
    ]);
    expect(issuesOf(variant((_, c) => (aqua(c)["reach"] = { kind: "wasm", x: 1 })))).toEqual([
      "$.contracts[1].reach.x: is not a known field",
    ]);
  });

  test("missing required fields", () => {
    expect(issuesOf(variant((_, c) => delete aqua(c)["wasmHash"]))).toEqual([
      "$.contracts[1].wasmHash: is required",
    ]);
  });

  test("hash length and case", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["wasmHash"] = "abcd")))).toEqual([
      "$.contracts[1].wasmHash: must be 64 lowercase hex characters",
    ]);
    const upper = "C99539B023DF4A28D7857D33CA4C915C2E20FEC04F12B125132B84FBDF94DAD3";
    expect(issuesOf(variant((_, c) => (aqua(c)["wasmHash"] = upper)))).toEqual([
      "$.contracts[1].wasmHash: must be 64 lowercase hex characters",
    ]);
  });

  test("a network label that disagrees with the network id", () => {
    expect(issuesOf(variant((r) => (r["network"] = "testnet")))[0]).toContain(
      "does not match the testnet passphrase",
    );
    const testnetId = networkIdOf(NETWORK_PASSPHRASES.testnet);
    expect(issuesOf(variant((r) => (r["networkId"] = testnetId)))[0]).toContain(
      "does not match the mainnet passphrase",
    );
    expect(issuesOf(variant((r) => (r["network"] = "futurenet")))[0]).toContain("$.network");
  });

  test("duplicate contract ids", () => {
    const text = variant((r, c) => {
      const copy = structuredClone(aqua(c));
      c.push(copy);
      r["contracts"] = c;
    });
    expect(issuesOf(text)).toEqual([`$.contracts[2].id: duplicate contract ${AQUARIUS}`]);
  });

  test("contract ids: wrong prefix, length, checksum", () => {
    const bad = [
      `G${AQUARIUS.slice(1)}`,
      AQUARIUS.slice(0, 55),
      `${AQUARIUS.slice(0, 55)}A`,
      AQUARIUS.toLowerCase(),
    ];
    for (const id of bad) {
      expect(issuesOf(variant((_, c) => (aqua(c)["id"] = id)))[0]).toContain(
        "must be a valid contract address",
      );
    }
  });

  test("an external reach whose owner hash differs from the pinned hash", () => {
    const text = variant((_, c) => {
      const external = c.find((x) => x["label"] === "synthetic-external");
      if (!external) throw new Error("fixture lacks the external entry");
      external["wasmHash"] = "c99539b023df4a28d7857d33ca4c915c2e20fec04f12b125132b84fbdf94dad3";
    });
    expect(issuesOf(text)).toEqual([
      "$.contracts[0].wasmHash: must equal reach.ownerEntry.hash: the tag entry holds the pinned hash",
    ]);
  });

  test("reach kinds and owner", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["reach"] = { kind: "proxy" })))[0]).toContain(
      'must be "wasm" or "external"',
    );
    const text = variant((_, c) => {
      aqua(c)["reach"] = { kind: "external", owner: "nope", tag: "", ownerEntry: { hash: "x", lastModifiedLedger: 0 } };
    });
    expect(issuesOf(text)).toEqual([
      "$.contracts[1].reach.owner: must be a valid contract address (C..., 56 characters, valid checksum)",
      "$.contracts[1].reach.tag: must not be empty",
      "$.contracts[1].reach.ownerEntry.hash: must be 64 lowercase hex characters",
      "$.contracts[1].reach.ownerEntry.lastModifiedLedger: must be a positive integer",
    ]);
  });

  test("ledger numbers must be positive safe integers", () => {
    for (const value of [0, -1, 1.5, "7", Number.MAX_SAFE_INTEGER + 1]) {
      expect(issuesOf(variant((_, c) => (aqua(c)["codeLedgerHint"] = value)))).toEqual([
        "$.contracts[1].codeLedgerHint: must be a positive integer",
      ]);
    }
  });

  test("interface digest format", () => {
    for (const digest of ["sha256:abc", "md5:" + "0".repeat(64), "0".repeat(64)]) {
      expect(
        issuesOf(variant((_, c) => (aqua(c)["interface"] = { digest }))),
      ).toEqual(["$.contracts[1].interface.digest: must be sha256: followed by 64 lowercase hex characters"]);
    }
  });

  test("snapshot shape and duplicate names", () => {
    const base = { digest: `sha256:${"0".repeat(64)}` };
    expect(
      issuesOf(variant((_, c) => (aqua(c)["interface"] = { ...base, snapshot: { functions: [] } }))),
    ).toEqual([
      "$.contracts[1].interface.snapshot.types: is required",
      "$.contracts[1].interface.snapshot.errors: is required",
      "$.contracts[1].interface.snapshot.events: is required",
    ]);
    const fa = { name: "a", inputs: [], outputs: [] };
    const dup = { functions: [fa, fa], types: [], errors: [], events: [] };
    expect(
      issuesOf(variant((_, c) => (aqua(c)["interface"] = { ...base, snapshot: dup }))),
    ).toEqual(['$.contracts[1].interface.snapshot.functions[1].name: duplicate function "a"']);
    const unnamed = { functions: [{ inputs: [], outputs: [] }], types: [], errors: [], events: [] };
    expect(
      issuesOf(variant((_, c) => (aqua(c)["interface"] = { ...base, snapshot: unnamed }))),
    ).toEqual(["$.contracts[1].interface.snapshot.functions[0].name: is required"]);
  });

  test("uses: names must be valid and unique", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["uses"] = ["swap", "swap"])))).toEqual([
      '$.contracts[1].uses[1]: duplicate "swap"',
    ]);
    expect(issuesOf(variant((_, c) => (aqua(c)["uses"] = ["not a name"])))).toEqual([
      "$.contracts[1].uses[0]: is not a valid function name",
    ]);
    expect(issuesOf(variant((_, c) => (aqua(c)["uses"] = ["a".repeat(33)])))).toHaveLength(1);
  });

  test("an empty uses list is kept and differs from an absent one", () => {
    const withEmpty = parseLockfile(variant((_, c) => (aqua(c)["uses"] = [])));
    expect(withEmpty.contracts.find((c) => c.id === AQUARIUS)?.uses).toEqual([]);
    const without = parseLockfile(variant((_, c) => delete aqua(c)["uses"]));
    expect(without.contracts.find((c) => c.id === AQUARIUS)?.uses).toBeUndefined();
  });

  test("pending rule names", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["pending"] = ["Bad Name"])))).toEqual([
      "$.contracts[1].pending[0]: is not a valid rule name",
    ]);
  });

  test("meta duplicates and shape", () => {
    expect(
      issuesOf(variant((_, c) => (aqua(c)["meta"] = [{ key: "a", value: "1" }, { key: "a", value: "2" }]))),
    ).toEqual(['$.contracts[1].meta[1].key: duplicate key "a"']);
  });

  test("an empty label", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["label"] = "")))).toEqual([
      "$.contracts[1].label: must not be empty",
    ]);
  });

  test("a repeated key is an error, not a silent last-wins", () => {
    const text = canonical.replace('"network": "mainnet",', '"network": "testnet",\n  "network": "mainnet",');
    expect(text).not.toBe(canonical);
    expect(issuesOf(text)).toEqual(["$.network: repeated key"]);
    const nested = canonical.replace(
      '"kind": "wasm"',
      '"kind": "wasm", "kind": "wasm"',
    );
    expect(issuesOf(nested)).toEqual(["$.contracts[1].reach.kind: repeated key"]);
  });

  test("every issue is reported together", () => {
    const text = variant((r, c) => {
      r["version"] = 9;
      aqua(c)["wasmHash"] = "zz";
    });
    expect(issuesOf(text)).toHaveLength(2);
  });
});

describe("snapshot item shapes and the digest", () => {
  const SNAP = "$.contracts[1].interface.snapshot";

  /** Edits the router's snapshot and re-seals the digest, so only the shape is under test. */
  function withSnapshot(edit: (snapshot: Record<string, Record<string, unknown>[]>) => void, reseal = true): string {
    return variant((_, c) => {
      const iface = aqua(c)["interface"] as { digest: string; snapshot: Record<string, Record<string, unknown>[]> };
      edit(iface.snapshot);
      if (reseal) iface.digest = interfaceDigest(iface.snapshot as unknown as Snapshot);
    });
  }
  const first = (list: Record<string, unknown>[] | undefined): Record<string, unknown> => {
    const item = list?.[0];
    if (item === undefined) throw new Error("fixture lacks the item");
    return item;
  };

  test("the committed snapshot is accepted and its digest verified", () => {
    expect(issuesOf(withSnapshot(() => undefined))).toEqual([]);
  });
  test("a digest that does not match the snapshot is rejected, naming the expected one", () => {
    const text = variant((_, c) => {
      const iface = aqua(c)["interface"] as { digest: string };
      iface.digest = `sha256:${"1".repeat(64)}`;
    });
    const [issue] = issuesOf(text);
    expect(issue).toMatch(/^\$\.contracts\[1\]\.interface\.digest: does not match the snapshot: expected sha256:[0-9a-f]{64}$/);
  });
  test("any edit to the snapshot without re-sealing the digest is rejected", () => {
    const text = withSnapshot((s) => {
      first(s["functions"])["name"] = "renamed";
    }, false);
    expect(issuesOf(text)[0]).toContain("interface.digest: does not match the snapshot");
  });
  test("reordering items does not break the digest", () => {
    const text = variant((_, c) => {
      const iface = aqua(c)["interface"] as { snapshot: Record<string, unknown[]> };
      iface.snapshot["functions"]?.reverse();
    });
    expect(issuesOf(text)).toEqual([]);
  });
  test("a function with a bad type string, a missing field or an unknown field is rejected with a precise path", () => {
    expect(
      issuesOf(withSnapshot((s) => {
        first((first(s["functions"])["inputs"]) as Record<string, unknown>[])["type"] = "Vec<";
      })),
    ).toEqual([`${SNAP}.functions[0].inputs[0].type: is not a canonical type string`]);
    expect(
      issuesOf(withSnapshot((s) => {
        delete first(s["functions"])["outputs"];
      })),
    ).toEqual([`${SNAP}.functions[0].outputs: is required`]);
    expect(
      issuesOf(withSnapshot((s) => {
        first(s["functions"])["doc"] = "x";
      })),
    ).toEqual([`${SNAP}.functions[0].doc: is not a known field`]);
  });
  test("two outputs are rejected", () => {
    expect(
      issuesOf(withSnapshot((s) => {
        first(s["functions"])["outputs"] = ["u32", "u32"];
      })),
    ).toEqual([`${SNAP}.functions[0].outputs: must hold at most one type`]);
  });
  test("a type needs a known kind and its own body", () => {
    expect(
      issuesOf(withSnapshot((s) => {
        first(s["types"])["kind"] = "tuple";
      })),
    ).toEqual([`${SNAP}.types[0].kind: must be "struct", "union" or "enum"`]);
    expect(
      issuesOf(withSnapshot((s) => {
        first(s["types"])["cases"] = [];
      })),
    ).toEqual([`${SNAP}.types[0].cases: is not a known field`]);
  });
  test("error codes must be unsigned 32-bit integers and case names unique", () => {
    expect(
      issuesOf(withSnapshot((s) => {
        const cases = first(s["errors"])["cases"] as Record<string, unknown>[];
        first(cases)["value"] = -1;
      })),
    ).toEqual([`${SNAP}.errors[0].cases[0].value: must be an unsigned 32-bit integer`]);
    expect(
      issuesOf(withSnapshot((s) => {
        const cases = first(s["errors"])["cases"] as Record<string, unknown>[];
        cases.push({ ...first(cases) });
      })),
    ).toEqual([`${SNAP}.errors[0].cases[1].name: duplicate case "Unauthorized"`]);
  });
  test("an event needs a valid data format and parameter location", () => {
    expect(
      issuesOf(withSnapshot((s) => {
        first(s["events"])["dataFormat"] = "tuple";
      })),
    ).toEqual([`${SNAP}.events[0].dataFormat: must be "single-value", "vec" or "map"`]);
    expect(
      issuesOf(withSnapshot((s) => {
        first(first(s["events"])["params"] as Record<string, unknown>[])["location"] = "body";
      })),
    ).toEqual([`${SNAP}.events[0].params[0].location: must be "topic" or "data"`]);
  });
  test("a name that is both a type and an error enum is rejected", () => {
    expect(
      issuesOf(withSnapshot((s) => {
        first(s["errors"])["name"] = first(s["types"])["name"];
      })),
    ).toEqual([`${SNAP}.errors: "Route" is defined as both a type and an error enum`]);
  });
  test("a digest-only interface is still accepted", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["interface"] = { digest: `sha256:${"0".repeat(64)}` })))).toEqual([]);
  });
});

describe("imports", () => {
  test("a pinned import list is read, sorted and kept", () => {
    const text = variant((_, c) => {
      aqua(c)["imports"] = [{ module: "x", name: "1" }, { module: "l", name: "_" }];
    });
    const entry = parseLockfile(text).contracts.find((c) => c.id === AQUARIUS);
    expect(entry?.imports).toEqual([{ module: "l", name: "_" }, { module: "x", name: "1" }]);
  });
  test("duplicates and malformed entries are rejected", () => {
    expect(issuesOf(variant((_, c) => (aqua(c)["imports"] = [{ module: "l", name: "_" }, { module: "l", name: "_" }])))).toEqual([
      "$.contracts[1].imports[1]: duplicate import l._",
    ]);
    expect(issuesOf(variant((_, c) => (aqua(c)["imports"] = [{ module: "l" }])))).toEqual(["$.contracts[1].imports[0].name: is required"]);
  });
});
