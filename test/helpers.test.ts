import { describe, expect, test } from "bun:test";
import { canonicalJson, findDuplicateKeys } from "../src/json.ts";
import { isContractAddress } from "../src/strkey.ts";

describe("isContractAddress", () => {
  const valid = [
    "CBQDHNBFBZYE4MKPWBSJOPIYLW4SFSXAXUTSXJN76GNKYVYPCKWC6QUK",
    "CARVQXFP4JF5ELLXUMQ6DALR346YVGBMQOHB4ENA7SSVXAYABXLBDDC4",
  ];
  test("accepts real contract ids", () => {
    for (const id of valid) expect(isContractAddress(id)).toBe(true);
  });
  test("rejects a changed character (checksum)", () => {
    const [id] = valid;
    if (id === undefined) throw new Error("no id");
    expect(isContractAddress(`${id.slice(0, 10)}A${id.slice(11)}`)).toBe(false);
  });
  test("rejects an account address, other lengths and bad characters", () => {
    expect(isContractAddress("GAAZI4TCR3TY5OJHCTJC2A4QSY6CJWJH5IAJTGKIN2ER7LBNVKOCCWN7")).toBe(false);
    expect(isContractAddress("")).toBe(false);
    expect(isContractAddress(`${valid[0] ?? ""}A`)).toBe(false);
    expect(isContractAddress(`1${(valid[0] ?? "").slice(1)}`)).toBe(false);
  });
});

describe("findDuplicateKeys", () => {
  test("none in clean documents", () => {
    expect(findDuplicateKeys('{"a":1,"b":{"a":2},"c":[{"a":1},{"a":1}]}')).toEqual([]);
  });
  test("reports the path of the repeated key, including inside arrays", () => {
    expect(findDuplicateKeys('{"a":1,"a":2}')).toEqual(["$.a"]);
    expect(findDuplicateKeys('{"l":[{"x":1},{"x":1,"x":2}]}')).toEqual(["$.l[1].x"]);
  });
  test("compares keys after unescaping and ignores braces in strings", () => {
    expect(findDuplicateKeys('{"a":1,"\\u0061":2}')).toEqual(["$.a"]);
    expect(findDuplicateKeys('{"k":"}{,\\"x\\":","j":1}')).toEqual([]);
  });
});

describe("canonicalJson", () => {
  test("sorts nested keys, keeps array order, ends with a newline", () => {
    expect(canonicalJson({ b: [2, 1], a: { d: 1, c: 2 } })).toBe(
      '{\n  "a": {\n    "c": 2,\n    "d": 1\n  },\n  "b": [\n    2,\n    1\n  ]\n}\n',
    );
  });
});
