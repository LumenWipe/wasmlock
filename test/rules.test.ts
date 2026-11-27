import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { ConfigError } from "../src/config.ts";
import {
  loadRules,
  MAX_KEYS_PER_RULE,
  MAX_RULES,
  MAX_RULES_FILE_BYTES,
  parseRules,
  PRESETS,
  resolveRules,
  RulesError,
  RULES_FILE_NAME,
  validateRules,
} from "../src/rules.ts";
import { syntheticContractId } from "./support/builders.ts";

const key = (name: string, type = "u64", spec: unknown = name): unknown => ({ name, key: spec, type });
const rule = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  name: "custom-rule",
  keys: [key("Deadline"), key("Next", "hash")],
  candidate: "Next",
  deadline: "Deadline",
  fires: { key: "Deadline", when: "nonzero" },
  ...extra,
});
const file = (...rules: unknown[]): string => JSON.stringify({ version: 1, rules });

function problems(text: string): string {
  try {
    parseRules(text);
  } catch (error) {
    if (error instanceof RulesError) return error.message;
    throw error;
  }
  return "";
}

describe("the preset", () => {
  test("aquarius-timelock encodes exactly the two instance keys", () => {
    const preset = PRESETS.get("aquarius-timelock");
    expect(preset).toBeDefined();
    expect(preset?.keys.map((k) => [k.name, k.type, k.fingerprint])).toEqual([
      ["UpgradeDeadline", "u64", "V[S:UpgradeDeadline]"],
      ["FutureWASM", "hash", "V[S:FutureWASM]"],
    ]);
    expect(preset?.fires).toEqual({ key: "UpgradeDeadline", when: "nonzero" });
    expect(preset?.candidate).toBe("FutureWASM");
    expect(preset?.deadline).toBe("UpgradeDeadline");
  });
});

describe("a valid rules file", () => {
  test("is parsed into rules with canonical key fingerprints", () => {
    const address = syntheticContractId("part");
    const [parsed] = parseRules(
      file(
        rule({
          keys: [
            key("A", "u64", "Plain"),
            key("B", "u32", { symbol: "Bare" }),
            key("C", "hash", { vec: ["Pair", { u32: 7 }, { bool: true }, { address }] }),
          ],
          candidate: "C",
          deadline: "A",
          fires: { key: "A", when: "present" },
          description: "a rule",
        }),
      ),
    );
    expect(parsed?.keys.map((k) => k.fingerprint)).toEqual(["V[S:Plain]", "S:Bare", `V[S:Pair,U:7,B:1,A:${address}]`]);
    expect(parsed?.description).toBe("a rule");
  });

  test("an empty list of rules is valid", () => {
    expect(parseRules(file())).toEqual([]);
  });

  test("a rule may have no candidate and no deadline", () => {
    expect(parseRules(file(rule({ candidate: undefined, deadline: undefined, keys: [key("Flag", "bool")], fires: { key: "Flag", when: "nonzero" } })))).toHaveLength(1);
  });
});

describe("a rules file is validated strictly", () => {
  test("not JSON, wrong version, unknown fields, wrong shapes", () => {
    expect(problems("{")).toContain("not valid JSON");
    expect(problems("[]")).toContain("must be an object");
    expect(problems(JSON.stringify({ version: 2, rules: [] }))).toContain("unsupported version");
    expect(problems(JSON.stringify({ rules: [] }))).toContain("$.version: is required");
    expect(problems(JSON.stringify({ version: 1, rules: [], extra: 1 }))).toContain("$.extra: is not a known field");
    expect(problems(file(rule({ script: "x" })))).toContain("$.rules[0].script: is not a known field");
    expect(problems(file(rule({ keys: [{ name: "A", key: "A", type: "u64", extra: 1 }] })))).toContain("is not a known field");
    expect(problems(file(rule({ fires: { key: "Deadline", when: "nonzero", extra: 1 } })))).toContain("$.rules[0].fires.extra");
    expect(problems(file("text"))).toContain("must be an object");
  });

  test("a repeated JSON key is an error, never the last value", () => {
    const text = '{"version":1,"rules":[{"name":"a","name":"b","keys":[],"fires":{}}]}';
    expect(problems(text)).toContain("repeated key");
  });

  test("duplicate rule names, repeated key names and repeated keys", () => {
    expect(problems(file(rule(), rule()))).toContain('duplicate rule name "custom-rule"');
    expect(problems(file(rule({ keys: [key("A"), key("A", "hash", "Other")], fires: { key: "A", when: "present" }, candidate: undefined, deadline: undefined })))).toContain('duplicate key name "A"');
    expect(problems(file(rule({ keys: [key("A", "u64", "Same"), key("B", "hash", "Same")], fires: { key: "A", when: "present" }, candidate: undefined, deadline: undefined })))).toContain(
      "repeats the key of another entry",
    );
  });

  test("a user rule cannot reuse a preset name", () => {
    expect(problems(file(rule({ name: "aquarius-timelock" })))).toContain('"aquarius-timelock" is the name of a built-in preset');
  });

  test("names match their patterns", () => {
    for (const bad of ["Upper", "1abc", "a_b", "", "a".repeat(65)]) expect(problems(file(rule({ name: bad })))).toContain("must match [a-z][a-z0-9-]{0,63}");
    expect(parseRules(file(rule({ name: `a${"b".repeat(63)}` })))).toHaveLength(1);
    expect(problems(file(rule({ keys: [key("bad name")], fires: { key: "bad name", when: "present" }, candidate: undefined, deadline: undefined })))).toContain("must match [A-Za-z]");
  });

  test("caps: 50 rules, 8 keys per rule, the file size", () => {
    const many = (count: number): string => file(...Array.from({ length: count }, (_, i) => rule({ name: `rule-${String(i)}` })));
    expect(parseRules(many(MAX_RULES))).toHaveLength(MAX_RULES);
    expect(problems(many(MAX_RULES + 1))).toContain("at most 50 are allowed");
    const keys = (count: number): unknown[] => Array.from({ length: count }, (_, i) => key(`K${String(i)}`, "u64", `Key${String(i)}`));
    const wide = (count: number): string => file(rule({ keys: keys(count), fires: { key: "K0", when: "present" }, candidate: undefined, deadline: undefined }));
    expect(parseRules(wide(MAX_KEYS_PER_RULE))).toHaveLength(1);
    expect(problems(wide(MAX_KEYS_PER_RULE + 1))).toContain("must hold 1 to 8 keys");
    expect(problems(wide(0))).toContain("must hold 1 to 8 keys");
    const big = JSON.stringify({ version: 1, rules: [], pad: "x".repeat(MAX_RULES_FILE_BYTES) });
    expect(problems(big)).toContain(`larger than ${String(MAX_RULES_FILE_BYTES)} bytes`);
    expect(problems(file(rule({ description: "x".repeat(201) })))).toContain("at most 200 characters");
  });

  test("the key language: a different Vec or Symbol is a different key", () => {
    const parsed = parseRules(
      file(rule({ keys: [key("A", "u64", "Name"), key("B", "u64", { symbol: "Name" }), key("C", "u64", { vec: ["Name", { u32: 1 }] })], fires: { key: "A", when: "present" }, candidate: undefined, deadline: undefined })),
    );
    expect(new Set(parsed[0]?.keys.map((k) => k.fingerprint)).size).toBe(3);
  });

  test("bad key forms are named", () => {
    const bad = (spec: unknown): string => problems(file(rule({ keys: [key("A", "u64", spec)], fires: { key: "A", when: "present" }, candidate: undefined, deadline: undefined })));
    expect(bad("not a symbol")).toContain("an enum variant name is 1 to 32 characters");
    expect(bad("x".repeat(33))).toContain("1 to 32 characters");
    expect(bad(5)).toContain("must be a variant name");
    expect(bad({ symbol: "a", vec: [] })).toContain("exactly one field");
    expect(bad({ map: [] })).toContain("is not a known key form");
    expect(bad({ vec: [] })).toContain("must hold 1 to 8 parts");
    expect(bad({ vec: Array.from({ length: 9 }, () => "A") })).toContain("must hold 1 to 8 parts");
    expect(bad({ vec: [{ u32: -1 }] })).toContain("0 to 4294967295");
    expect(bad({ vec: [{ bool: "yes" }] })).toContain("true or false");
    expect(bad({ vec: [{ address: "nope" }] })).toContain("valid G or C address");
    expect(bad({ vec: [{ i64: 1 }] })).toContain("not a known part type");
    expect(bad({ vec: [{ u32: 1, bool: true }] })).toContain("exactly one field");
  });

  test("references: candidate is a hash, deadline a u32 or u64, fires names a key, nonzero needs a number or bool", () => {
    expect(problems(file(rule({ candidate: "Deadline" })))).toContain("must name a key of type hash");
    expect(problems(file(rule({ candidate: "Nope" })))).toContain("$.rules[0].candidate: must name a key of this rule");
    expect(problems(file(rule({ deadline: "Next" })))).toContain("must name a key of type u32 or u64");
    expect(problems(file(rule({ fires: { key: "Nope", when: "present" } })))).toContain("fires.key: must name a key");
    expect(problems(file(rule({ fires: { key: "Next", when: "nonzero" } })))).toContain('"nonzero" applies to u32, u64, i128, u128 and bool keys only');
    expect(problems(file(rule({ fires: { key: "Deadline", when: "sometimes" } })))).toContain('must be "nonzero" or "present"');
    expect(problems(file(rule({ keys: [key("Deadline", "float")] })))).toContain("must be one of u32");
    expect(problems(file(rule({ keys: [key("A", "string")], fires: { key: "A", when: "present" }, candidate: undefined, deadline: undefined })))).toBe("");
  });

  test("a rule has no field that could carry code or a network target", () => {
    for (const field of ["script", "expression", "url", "rpc", "endpoint", "file", "path"]) {
      expect(problems(file(rule({ [field]: "x" })))).toContain(`$.rules[0].${field}: is not a known field`);
    }
  });
});

describe("resolving the names a lockfile uses", () => {
  const user = parseRules(file(rule()));
  const id = syntheticContractId("resolve");

  test("a preset and a user rule resolve; an unknown name is a usage error that names it", () => {
    expect([...resolveRules([{ id, pending: ["aquarius-timelock", "custom-rule"] }], user).keys()].sort()).toEqual(["aquarius-timelock", "custom-rule"]);
    expect(() => resolveRules([{ id, pending: ["nope"] }], user)).toThrow(ConfigError);
    expect(() => resolveRules([{ id, pending: ["nope"] }], user)).toThrow(/"nope"/);
    expect(() => resolveRules([{ id, pending: ["custom-rule"] }], [])).toThrow(/"custom-rule"/);
    expect(resolveRules([{ id }], []).size).toBe(0);
  });
});

describe("loading the rules file", () => {
  function inDir<T>(use: (dir: string) => T): T {
    const dir = mkdtempSync(join(tmpdir(), "wasmlock-rules-"));
    try {
      return use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  test("wasmlock.rules.json next to the lockfile is found; none is fine", () => {
    inDir((dir) => {
      expect(loadRules(join(dir, "wasmlock.json"), undefined)).toEqual([]);
      writeFileSync(join(dir, RULES_FILE_NAME), file(rule()));
      expect(loadRules(join(dir, "wasmlock.json"), undefined).map((r) => r.name)).toEqual(["custom-rule"]);
    });
  });

  test("--rules names a file, which must exist; the file next to the lockfile is then not read", () => {
    inDir((dir) => {
      writeFileSync(join(dir, RULES_FILE_NAME), "{ broken");
      writeFileSync(join(dir, "other.json"), file(rule({ name: "other-rule" })));
      expect(loadRules(join(dir, "wasmlock.json"), join(dir, "other.json")).map((r) => r.name)).toEqual(["other-rule"]);
      expect(() => loadRules(join(dir, "wasmlock.json"), join(dir, "missing.json"))).toThrow(/cannot be read/);
      expect(() => loadRules(join(dir, "wasmlock.json"), undefined)).toThrow(ConfigError);
    });
  });

  test("an invalid file is a usage error that carries the path and the problems", () => {
    inDir((dir) => {
      writeFileSync(join(dir, RULES_FILE_NAME), file(rule({ name: "aquarius-timelock" })));
      expect(() => loadRules(join(dir, "wasmlock.json"), undefined)).toThrow(ConfigError);
      expect(() => loadRules(join(dir, "wasmlock.json"), undefined)).toThrow(/built-in preset/);
    });
  });

  test("a file above the size cap is refused before it is read", () => {
    inDir((dir) => {
      writeFileSync(join(dir, RULES_FILE_NAME), " ".repeat(MAX_RULES_FILE_BYTES + 1));
      expect(() => loadRules(join(dir, "wasmlock.json"), undefined)).toThrow(/larger than/);
    });
  });

  test("a directory where the file should be is an error, not silence", () => {
    inDir((dir) => {
      mkdirSync(join(dir, RULES_FILE_NAME));
      expect(() => loadRules(join(dir, "wasmlock.json"), undefined)).toThrow(ConfigError);
    });
  });
});

test("validateRules takes parsed values too", () => {
  expect(validateRules({ version: 1, rules: [] })).toEqual([]);
  expect(() => validateRules(null)).toThrow(RulesError);
});
