import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = new URL("../../", import.meta.url).pathname;

/**
 * An installed copy of the package, built from the sources: `<dir>/dist` compiled by tsc and a
 * `node_modules` that links to this repository's, which is the shape the install step of the action
 * leaves. Built once per test run and shared by every test file that needs it.
 */
let built: string | undefined;

export function builtPackage(): string {
  if (built !== undefined) return built;
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-pkg-"));
  cpSync(join(ROOT, "package.json"), join(dir, "package.json"));
  symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"));
  execFileSync(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", join(ROOT, "tsconfig.build.json"), "--outDir", join(dir, "dist")], { cwd: ROOT, stdio: "pipe" });
  built = dir;
  return dir;
}

/** A package directory with a CLI that is a script of the test, and the renderers of the built package. */
export function fakePackage(cliSource: string): string {
  const real = builtPackage();
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-fake-"));
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "cli.js"), cliSource);
  writeFileSync(join(dir, "dist", "index.js"), `export * from ${JSON.stringify(join(real, "dist", "index.js"))};\n`);
  return dir;
}
