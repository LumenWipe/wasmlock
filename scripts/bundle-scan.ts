/**
 * Finds every module specifier a bundle imports or requires. The scan is a few global regular
 * expressions over the text, each anchored on a keyword and bounded in length, so it is linear in
 * the size of the bundle (megabytes) and does not backtrack on hostile text.
 */

export interface Specifiers {
  /** Every `import ... from "x"`, `export ... from "x"` and `import "x"` of a statement start. */
  readonly statics: readonly string[];
  /** Every `import("x")` and `require("x")` with a literal argument. */
  readonly dynamics: readonly string[];
  /** The number of `import(` or `require(` calls whose argument is not a string literal. */
  readonly computed: number;
}

const STATIC_FROM = /^(?:import|export)\b[^"';]{0,4000}?\bfrom\s*(["'])([^"'\n]{1,300})\1/gm;
const STATIC_BARE = /^import\s*(["'])([^"'\n]{1,300})\1/gm;
// A bundler may give its require shim any name that ends in "require" (Bun writes `__require`), and
// a member call such as `import.meta.require(...)` is one too, so a call is any identifier that ends
// in `require`, not only the bare keyword.
const DYNAMIC = /(?<![\w$])(?:import|[\w$]*[Rr]equire)\s*\(\s*(["'`])([^"'`\n]{0,300})\1\s*\)/g;
const CALL = /(?<![\w$])(?:import|[\w$]*[Rr]equire)\s*\(/g;
/** `createRequire` hands out a function under a name the scan cannot know, so its presence alone is reported. */
const CREATE_REQUIRE = /(?<![\w$])createRequire(?![\w$])/;

/** True when the source uses `createRequire`, whose result can be called under any name. */
export function usesCreateRequire(source: string): boolean {
  return CREATE_REQUIRE.test(source);
}

export function scanSpecifiers(source: string): Specifiers {
  const statics: string[] = [];
  for (const match of source.matchAll(STATIC_FROM)) statics.push(match[2] ?? "");
  for (const match of source.matchAll(STATIC_BARE)) statics.push(match[2] ?? "");
  const dynamics: string[] = [];
  for (const match of source.matchAll(DYNAMIC)) dynamics.push(match[2] ?? "");
  const calls = [...source.matchAll(CALL)].length;
  return { statics, dynamics, computed: calls - dynamics.length };
}

/** A specifier that a Node.js process resolves without a package: a `node:` built-in or a relative path. */
export function isAllowedSpecifier(specifier: string): boolean {
  return specifier.startsWith("node:") || specifier.startsWith("./") || specifier.startsWith("../");
}

/** The specifiers of the bundle that would make Node.js look for a package in `node_modules`. */
export function bareSpecifiers(source: string): string[] {
  const found = scanSpecifiers(source);
  const bare = [...found.statics, ...found.dynamics].filter((specifier) => !isAllowedSpecifier(specifier));
  if (found.computed > 0) bare.push(`<${String(found.computed)} import or require call(s) with a computed argument>`);
  if (usesCreateRequire(source)) bare.push("<createRequire is used: the scan cannot see what its result loads>");
  return [...new Set(bare)].sort();
}
