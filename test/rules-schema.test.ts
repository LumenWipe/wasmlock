import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { isRecord } from "../src/json.ts";
import { parseRules, PRESET_DATA } from "../src/rules.ts";
import { syntheticContractId } from "./support/builders.ts";

/**
 * The JSON Schema file in `schema/` describes the structure of a rules file. There is no schema
 * library in the package, so this file holds a small validator for the keywords the schema uses,
 * proves the schema uses no others, and runs the same examples through it and through the real
 * validator: they must agree on every structural example. What a schema cannot say (names that
 * refer to each other, uniqueness, address checksums, repeated JSON keys, the file size) is
 * covered by rules.test.ts.
 */

const schema = JSON.parse(readFileSync(new URL("../schema/wasmlock-rules.schema.json", import.meta.url), "utf8")) as Record<string, unknown>;

const ANNOTATIONS = new Set(["$schema", "title", "description", "$defs"]);
const KEYWORDS = new Set(["$ref", "type", "const", "enum", "pattern", "minLength", "maxLength", "minimum", "maximum", "required", "properties", "additionalProperties", "items", "minItems", "maxItems", "oneOf"]);

function unknownKeywords(node: unknown, path = "$"): string[] {
  if (Array.isArray(node)) return (node as unknown[]).flatMap((item, index) => unknownKeywords(item, `${path}[${String(index)}]`));
  if (!isRecord(node)) return [];
  const out: string[] = [];
  for (const [name, value] of Object.entries(node)) {
    if (name === "properties" || name === "$defs") {
      for (const [inner, sub] of Object.entries(value as Record<string, unknown>)) out.push(...unknownKeywords(sub, `${path}.${name}.${inner}`));
      continue;
    }
    if (!KEYWORDS.has(name) && !ANNOTATIONS.has(name)) out.push(`${path}.${name}`);
    else if (name !== "enum" && name !== "required" && name !== "const") out.push(...unknownKeywords(value, `${path}.${name}`));
  }
  return out;
}

function resolve(ref: string): Record<string, unknown> {
  const parts = ref.replace(/^#\//, "").split("/");
  let node: unknown = schema;
  for (const part of parts) node = (node as Record<string, unknown>)[part];
  return node as Record<string, unknown>;
}

function conforms(value: unknown, node: Record<string, unknown>): boolean {
  if (typeof node["$ref"] === "string") return conforms(value, resolve(node["$ref"]));
  if ("const" in node && value !== node["const"]) return false;
  if (Array.isArray(node["enum"]) && !(node["enum"] as unknown[]).includes(value)) return false;
  const type = node["type"];
  if (type === "object" && !isRecord(value)) return false;
  if (type === "array" && !Array.isArray(value)) return false;
  if (type === "string" && typeof value !== "string") return false;
  if (type === "boolean" && typeof value !== "boolean") return false;
  if (type === "integer" && !(typeof value === "number" && Number.isInteger(value))) return false;
  if (typeof value === "string") {
    if (typeof node["pattern"] === "string" && !new RegExp(node["pattern"]).test(value)) return false;
    if (typeof node["minLength"] === "number" && value.length < node["minLength"]) return false;
    if (typeof node["maxLength"] === "number" && value.length > node["maxLength"]) return false;
  }
  if (typeof value === "number") {
    if (typeof node["minimum"] === "number" && value < node["minimum"]) return false;
    if (typeof node["maximum"] === "number" && value > node["maximum"]) return false;
  }
  if (Array.isArray(value)) {
    if (typeof node["minItems"] === "number" && value.length < node["minItems"]) return false;
    if (typeof node["maxItems"] === "number" && value.length > node["maxItems"]) return false;
    const items = node["items"];
    if (isRecord(items) && !(value as unknown[]).every((item) => conforms(item, items))) return false;
  }
  if (isRecord(value)) {
    const properties = isRecord(node["properties"]) ? node["properties"] : {};
    for (const name of (node["required"] as string[] | undefined) ?? []) if (!(name in value)) return false;
    for (const [name, item] of Object.entries(value)) {
      const sub = properties[name];
      if (sub === undefined) {
        if (node["additionalProperties"] === false) return false;
      } else if (!conforms(item, sub as Record<string, unknown>)) return false;
    }
  }
  if (Array.isArray(node["oneOf"])) {
    const matches = (node["oneOf"] as Record<string, unknown>[]).filter((option) => conforms(value, option));
    if (matches.length !== 1) return false;
  }
  return true;
}

const address = syntheticContractId("schema");
const good = (rule: Record<string, unknown> = {}): unknown => ({
  version: 1,
  rules: [
    {
      name: "custom-rule",
      keys: [
        { name: "Deadline", key: "Deadline", type: "u64" },
        { name: "Next", key: "Next", type: "hash" },
      ],
      candidate: "Next",
      deadline: "Deadline",
      fires: { key: "Deadline", when: "nonzero" },
      ...rule,
    },
  ],
});
const withKey = (spec: unknown, type = "u64"): unknown =>
  good({ keys: [{ name: "A", key: spec, type }], fires: { key: "A", when: "present" }, candidate: undefined, deadline: undefined });

const ACCEPTED: readonly [string, unknown][] = [
  ["a full rule", good()],
  ["no rules", { version: 1, rules: [] }],
  ["a description", good({ description: "text" })],
  ["a bare symbol key", withKey({ symbol: "Bare" })],
  ["a vec key with every part kind", withKey({ vec: ["Name", { u32: 4_294_967_295 }, { bool: false }, { address }] })],
  ["every value type", withKey("A", "string")],
  ["a rule name of 64 characters", good({ name: `a${"b".repeat(63)}` })],
  // The validator refuses a user rule that reuses a preset name, so the copy is renamed.
  ["the preset, written as a rules file", { version: 1, rules: PRESET_DATA.map((preset) => ({ ...(preset as Record<string, unknown>), name: "preset-copy" })) }],
];

const REJECTED: readonly [string, unknown][] = [
  ["a wrong version", { version: 2, rules: [] }],
  ["no version", { rules: [] }],
  ["no rules field", { version: 1 }],
  ["an unknown top level field", { version: 1, rules: [], extra: true }],
  ["an unknown rule field", good({ script: "x" })],
  ["an expression field", good({ expression: "a > b" })],
  ["a network target field", good({ url: "https://example.com" })],
  ["a rule name with capitals", good({ name: "Custom" })],
  ["a rule name of 65 characters", good({ name: `a${"b".repeat(64)}` })],
  ["a description over 200 characters", good({ description: "x".repeat(201) })],
  ["no keys", good({ keys: [] })],
  ["nine keys", good({ keys: Array.from({ length: 9 }, (_, i) => ({ name: `K${String(i)}`, key: `Key${String(i)}`, type: "u64" })) })],
  ["an unknown value type", withKey("A", "float")],
  ["a key that is not a symbol", withKey("not a symbol")],
  ["a key of 33 characters", withKey("x".repeat(33))],
  ["a key object with two forms", withKey({ symbol: "A", vec: ["B"] })],
  ["an unknown key form", withKey({ map: [] })],
  ["an empty vec", withKey({ vec: [] })],
  ["a vec of nine parts", withKey({ vec: Array.from({ length: 9 }, () => "A") })],
  ["a u32 part above its range", withKey({ vec: [{ u32: 4_294_967_296 }] })],
  ["a negative u32 part", withKey({ vec: [{ u32: -1 }] })],
  ["a bool part that is a string", withKey({ vec: [{ bool: "true" }] })],
  ["an address part that is not an address", withKey({ vec: [{ address: "nope" }] })],
  ["an unknown part", withKey({ vec: [{ i64: 1 }] })],
  ["a fires.when that is unknown", good({ fires: { key: "Deadline", when: "later" } })],
  ["a fires without when", good({ fires: { key: "Deadline" } })],
  ["a key entry with an extra field", good({ keys: [{ name: "A", key: "A", type: "u64", note: "x" }] })],
  ["a key entry without a type", good({ keys: [{ name: "A", key: "A" }] })],
  ["a key name with a space", good({ keys: [{ name: "a b", key: "A", type: "u64" }] })],
];

describe("the schema file", () => {
  test("uses only the keywords the test validator understands", () => {
    expect(unknownKeywords(schema)).toEqual([]);
    expect(schema["$schema"]).toBe("https://json-schema.org/draft/2020-12/schema");
  });

  test("states its limits: what only the tool checks", () => {
    expect(String(schema["description"])).toContain("The tool is the authority");
  });
});

describe("the schema and the validator agree", () => {
  for (const [label, example] of ACCEPTED) {
    test(`both accept ${label}`, () => {
      expect(conforms(JSON.parse(JSON.stringify(example)), schema)).toBe(true);
      expect(() => parseRules(JSON.stringify(example))).not.toThrow();
    });
  }
  for (const [label, example] of REJECTED) {
    test(`both reject ${label}`, () => {
      expect(conforms(JSON.parse(JSON.stringify(example)), schema)).toBe(false);
      expect(() => parseRules(JSON.stringify(example))).toThrow();
    });
  }
});
