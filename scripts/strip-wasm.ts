import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { customSectionName, scanSections } from "../src/wasm.ts";

/**
 * Writes a stripped copy of a Wasm module for use as a test fixture:
 *
 *   bun scripts/strip-wasm.ts <input.wasm> <output.wasm>
 *
 * The output is the 8 byte header followed by, in the original order, the import section and the
 * `contractspecv0` and `contractmetav0` custom sections, copied byte for byte. No code, no type or
 * function sections, no data: it is not a runnable or even a valid module (the imports refer to
 * types that are gone), only a file the interface reader accepts. Its sha256 is therefore not the
 * contract's code hash. The input's sha256 is printed so the source can be named.
 */

const KEEP = new Set(["contractspecv0", "contractmetav0"]);
const IMPORT_SECTION = 2;

export function stripWasm(bytes: Uint8Array): Uint8Array {
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  for (const span of scanSections(bytes)) {
    const name = customSectionName(bytes, span);
    if (span.id === IMPORT_SECTION || (name !== undefined && KEEP.has(name))) {
      parts.push(bytes.subarray(span.start, span.end));
    }
  }
  return Buffer.concat(parts);
}

if (import.meta.main) {
  const [input, output] = process.argv.slice(2);
  if (input === undefined || output === undefined) {
    console.error("usage: bun scripts/strip-wasm.ts <input.wasm> <output.wasm>");
    process.exit(4);
  }
  const original = readFileSync(input);
  const stripped = stripWasm(original);
  writeFileSync(output, stripped);
  const sha = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");
  console.log(`${input}: ${String(original.length)} bytes, sha256 ${sha(original)}`);
  console.log(`${output}: ${String(stripped.length)} bytes, sha256 ${sha(stripped)}`);
}
