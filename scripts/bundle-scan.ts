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
const DYNAMIC = /\b(?:import|require)\s*\(\s*(["'`])([^"'`\n]{0,300})\1\s*\)/g;
const CALL = /\b(?:import|require)\s*\(/g;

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
  return [...new Set(bare)].sort();
}
