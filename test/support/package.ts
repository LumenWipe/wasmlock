import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ROOT = new URL("../../", import.meta.url).pathname;

/**
 * An installed copy of the package, built by the real build (`scripts/build.ts`): `<dir>/dist` holds
 * the bundle that is published, and there is no `node_modules` at all, which is the shape the install
 * step of the action leaves because the package has no runtime dependency. Built once per test run
 * and shared by every test file that needs it.
 */
let built: string | undefined;
let packed: string | undefined;

/** Builds the package into a fresh directory outside the repository, with the files `package.json` lists. */
export function buildInto(dir: string): void {
  mkdirSync(dir, { recursive: true });
  execFileSync(process.execPath, [join(ROOT, "scripts", "build.ts"), "--out", dir], { cwd: ROOT, stdio: "pipe" });
  cpSync(join(ROOT, "package.json"), join(dir, "package.json"));
  const files = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { files: string[] }).files;
  for (const entry of files) {
    if (existsSync(join(dir, entry))) continue;
    cpSync(join(ROOT, entry), join(dir, entry), { recursive: true });
  }
}

export function builtPackage(): string {
  if (built !== undefined) return built;
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-pkg-"));
  buildInto(dir);
  built = dir;
  return dir;
}

/** The tarball `npm pack` makes of the built package, in a temporary directory. */
export function packedTarball(): string {
  if (packed !== undefined) return packed;
  const dir = builtPackage();
  const out = mkdtempSync(join(tmpdir(), "wasmlock-tgz-"));
  const name = execFileSync("npm", ["pack", "--silent", "--pack-destination", out], { cwd: dir, encoding: "utf8" }).trim();
  packed = join(out, name);
  return packed;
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
