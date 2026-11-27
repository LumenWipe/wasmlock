import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

/**
 * Repository hygiene guard. The package is standalone: no other project name in its name, code,
 * docs or fixtures, no em dashes, no tool attribution. The only allowed mentions of the owning
 * organization are the repository URL itself, which npm trusted publishing requires to match, and
 * the `uses:` reference to the action in the README and the examples.
 */

const ORG_NAME = ["lumen", "wipe"].join("");
const OWNER = ["Lumen", "Wipe"].join("");
const ALLOWED_URL = `github.com/${OWNER}/wasmlock`;
// The owner and repository in a `uses:` line of the action, which GitHub needs to find it.
const ALLOWED_ACTION = `uses: ${OWNER}/wasmlock@`;
// Assembled from pieces so this file does not trip its own check.
const ATTRIBUTION = [
  ["co-authored", "-by"].join(""),
  ["generated", " (?:with|by)"].join(""),
  ["claude", "\\.ai"].join(""),
  ["claude", "-session"].join(""),
];
const EM_DASH = String.fromCharCode(0x2014);

const BANNED: readonly { readonly label: string; readonly pattern: RegExp }[] = [
  { label: "organization name", pattern: new RegExp(ORG_NAME, "i") },
  { label: "em dash", pattern: new RegExp(EM_DASH) },
  { label: "tool attribution", pattern: new RegExp(ATTRIBUTION.join("|"), "i") },
];

export interface Violation {
  readonly file: string;
  readonly line: number;
  readonly label: string;
}

export function findViolations(files: ReadonlyMap<string, string>): Violation[] {
  const violations: Violation[] = [];
  for (const [file, text] of files) {
    text.split("\n").forEach((rawLine, index) => {
      const line = rawLine.replaceAll(ALLOWED_URL, "").replaceAll(ALLOWED_ACTION, "");
      for (const { label, pattern } of BANNED) {
        if (pattern.test(line)) violations.push({ file, line: index + 1, label });
      }
    });
    if (file === "package.json") {
      const name = (JSON.parse(text) as { name?: unknown }).name;
      if (name !== "wasmlock") violations.push({ file, line: 1, label: "package name must be wasmlock" });
    }
  }
  return violations;
}

export function trackedTextFiles(): Map<string, string> {
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
  });
  const files = new Map<string, string>();
  for (const file of listed.split("\0").filter((f) => f.length > 0 && f !== "bun.lock")) {
    files.set(file, readFileSync(file, "utf8"));
  }
  return files;
}

if (import.meta.main) {
  const violations = findViolations(trackedTextFiles());
  for (const v of violations) console.error(`${v.file}:${String(v.line)}: ${v.label}`);
  if (violations.length > 0) process.exit(1);
  console.log("guard: clean");
}
