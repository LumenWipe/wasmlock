import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bareSpecifiers, scanSpecifiers } from "../scripts/bundle-scan.ts";
import { build, packageNames, readPackage, renderNotices } from "../scripts/build.ts";
import { buildInto, builtPackage, packedTarball, ROOT } from "./support/package.ts";

/**
 * What ships: one self-contained bundle. The size limits are about 1.3 times what the build measured
 * (tarball 459,856 bytes, dist/cli.js 1,331,639 bytes), so a dependency that grows the bundle by a
 * third or more fails here and gets a decision.
 */
const TARBALL_BUDGET = 600_000;
const CLI_BUDGET = 1_730_000;

const text = (path: string): string => readFileSync(path, "utf8");
const allowed = (JSON.parse(text(join(ROOT, "scripts", "allowed-licenses.json"))) as { allowed: string[] }).allowed;

/** The packages the bundle itself names: Bun writes a `// node_modules/<package>` line before the code of each inlined file. */
function packagesInBundle(source: string): string[] {
  const names = [...source.matchAll(/^\/\/ (node_modules\/\S+)$/gm)].map((m) => m[1] ?? "");
  return packageNames(names);
}

function noticeEntries(notices: string): Map<string, { version: string; license: string; body: string }> {
  const entries = new Map<string, { version: string; license: string; body: string }>();
  const rule = "=".repeat(78);
  for (const block of notices.split(`${rule}\n`).slice(1)) {
    // blocks alternate: heading (name version, License: x), then the body up to the next rule
    const lines = block.split("\n");
    const heading = /^(\S+) (\S+)\nLicense: (\S+)\n$/.exec(`${lines[0] ?? ""}\n${lines[1] ?? ""}\n`);
    if (heading !== null && heading[1] !== undefined && heading[2] !== undefined && heading[3] !== undefined) {
      entries.set(heading[1], { version: heading[2], license: heading[3], body: "" });
    }
  }
  const parts = notices.split(`${rule}\n`);
  for (let i = 1; i + 1 < parts.length; i += 2) {
    const name = (parts[i] ?? "").split(" ")[0] ?? "";
    const entry = entries.get(name);
    if (entry !== undefined) entry.body = parts[i + 1] ?? "";
  }
  return entries;
}

describe("the bundle", () => {
  const dir = builtPackage();
  const cli = text(join(dir, "dist", "cli.js"));
  const index = text(join(dir, "dist", "index.js"));

  test("starts with the node shebang, and is the bin target", () => {
    expect(cli.startsWith("#!/usr/bin/env node\n")).toBe(true);
    const manifest = JSON.parse(text(join(ROOT, "package.json"))) as { bin: Record<string, string> };
    expect(manifest.bin).toEqual({ wasmlock: "./dist/cli.js" });
    expect(statSync(join(dir, "dist", "cli.js")).mode & 0o111).not.toBe(0);
  });

  test("is not minified and has no source map", () => {
    expect(cli.split("\n").length).toBeGreaterThan(10_000);
    expect(cli).not.toContain("sourceMappingURL");
    expect(readdirSync(join(dir, "dist")).filter((f) => f.endsWith(".map"))).toEqual([]);
  });

  test("imports or requires nothing but node built-ins and relative paths", () => {
    expect(bareSpecifiers(cli)).toEqual([]);
    expect(bareSpecifiers(index)).toEqual([]);
    const statics = new Set([...scanSpecifiers(cli).statics, ...scanSpecifiers(index).statics]);
    expect(statics.size).toBeGreaterThan(3);
    for (const specifier of statics) expect(specifier.startsWith("node:")).toBe(true);
  });

  test("keeps every export the action glue loads", () => {
    const run = execFileSync(
      "node",
      ["--input-type=module", "-e", `const m = await import(${JSON.stringify(join(dir, "dist", "index.js"))}); console.log(["forMarkdown","forTerminal","formatReport","isContractAddress"].map((n) => typeof m[n]).join())`],
      { encoding: "utf8" },
    );
    expect(run.trim()).toBe("function,function,function,function");
  });

  test("builds the same bytes twice", () => {
    const first = mkdtempSync(join(tmpdir(), "wasmlock-det-a-"));
    const second = mkdtempSync(join(tmpdir(), "wasmlock-det-b-"));
    buildInto(first);
    buildInto(second);
    const files = (root: string): string[] => readdirSync(join(root, "dist")).sort();
    expect(files(first)).toEqual(files(second));
    for (const file of files(first)) {
      expect(readFileSync(join(first, "dist", file)).equals(readFileSync(join(second, "dist", file)))).toBe(true);
    }
    expect(readFileSync(join(first, "THIRD_PARTY_NOTICES.txt")).equals(readFileSync(join(second, "THIRD_PARTY_NOTICES.txt")))).toBe(true);
    expect(readFileSync(join(first, "dist", "cli.js")).equals(readFileSync(join(dir, "dist", "cli.js")))).toBe(true);
    // Two full builds, declarations included: about 6 seconds on a CI runner, above bun's default of 5.
  }, 120_000);

  test("fits the size budget", () => {
    expect(statSync(join(dir, "dist", "cli.js")).size).toBeLessThan(CLI_BUDGET);
    expect(statSync(packedTarball()).size).toBeLessThan(TARBALL_BUDGET);
  });
});

describe("the scanner", () => {
  test("finds a bare package in each way a module can name one", () => {
    const source = [
      'import a from "left-pad";',
      'import { b } from "@scope/pkg/sub";',
      'export { c } from "other";',
      'import "side-effect";',
      'const d = require("req");',
      'const e = await import("dyn");',
      'import { ok } from "node:fs";',
      'import { rel } from "./local.js";',
    ].join("\n");
    expect(bareSpecifiers(source)).toEqual(["@scope/pkg/sub", "dyn", "left-pad", "other", "req", "side-effect"]);
  });

  test("reports a computed require or import, which it cannot read", () => {
    expect(bareSpecifiers("const x = require(name);")).toHaveLength(1);
    expect(bareSpecifiers("await import(path);")).toHaveLength(1);
  });

  test("finds a bare package behind a bundler's require shim, a member call or createRequire", () => {
    expect(bareSpecifiers('var a = __require("left-pad");')).toEqual(["left-pad"]);
    expect(bareSpecifiers('var a = __toESM(__require("left-pad"), 1);')).toEqual(["left-pad"]);
    expect(bareSpecifiers('var a = import.meta.require("left-pad");')).toEqual(["left-pad"]);
    expect(bareSpecifiers('var a = __commonJS_require("left-pad");')).toEqual(["left-pad"]);
    expect(bareSpecifiers('var r = createRequire(import.meta.url); var a = r("left-pad");')).toHaveLength(2);
    expect(bareSpecifiers('import { createRequire } from "node:module";')).toHaveLength(1);
    expect(bareSpecifiers('var a = __require("node:fs"); var b = __require("./local.js");')).toEqual([]);
  });

  test("does not take a word that merely contains require for a call", () => {
    expect(bareSpecifiers('throw constructAmountRequirementsError("amount"); isRequired("x"); required("y");')).toEqual([]);
  });

  test("does not take text inside a string for a statement", () => {
    expect(bareSpecifiers('const s = ", name: id(entry), change: from \\"abc\\" ";')).toEqual([]);
  });

  test("is linear on a large hostile input", () => {
    const hostile = `${"export ".repeat(200_000)}\n${'import x from "'.repeat(50_000)}`;
    const started = performance.now();
    bareSpecifiers(hostile);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});

describe("THIRD_PARTY_NOTICES.txt", () => {
  const dir = builtPackage();
  const notices = text(join(dir, "THIRD_PARTY_NOTICES.txt"));
  const entries = noticeEntries(notices);

  test("has an entry for every package that is in the bundle", () => {
    const inCli = packagesInBundle(text(join(dir, "dist", "cli.js")));
    const inIndex = packagesInBundle(text(join(dir, "dist", "index.js")));
    expect(inCli.length).toBeGreaterThan(0);
    expect(inCli).toEqual(inIndex);
    expect([...entries.keys()].sort()).toEqual(inCli);
  });

  test("names the version bun.lock fixes", () => {
    const lock = text(join(ROOT, "bun.lock"));
    for (const [name, entry] of entries) expect(lock).toContain(`"${name}@${entry.version}"`);
  });

  test("holds the license text of every entry, under an allowed license", () => {
    for (const [name, entry] of entries) {
      expect(allowed, `${name} carries ${entry.license}`).toContain(entry.license);
      expect(entry.body.length, `${name} has no license text`).toBeGreaterThan(200);
      expect(entry.body, `${name} has no license text`).toMatch(/permission|license|copyright/i);
    }
  });

  test("says it is produced by the build", () => {
    expect(notices).toContain("produced by scripts/build.ts");
  });

  test("the build lists the packages from the bundler's own metadata", async () => {
    const out = mkdtempSync(join(tmpdir(), "wasmlock-meta-"));
    const { packages } = await build({ root: ROOT, dist: join(out, "dist"), notices: join(out, "n.txt") });
    expect(packages.map((p) => p.name).sort()).toEqual([...entries.keys()].sort());
  });
});

describe("the build refuses a package it cannot notice", () => {
  const fake = (license: unknown, files: Record<string, string>): string => {
    const directory = mkdtempSync(join(tmpdir(), "wasmlock-fakepkg-"));
    writeFileSync(join(directory, "package.json"), JSON.stringify({ name: "fake", version: "1.0.0", license }));
    for (const [name, body] of Object.entries(files)) writeFileSync(join(directory, name), body);
    return directory;
  };
  const set = new Set(allowed);

  test("accepts an allowed license with its text", () => {
    const pkg = readPackage(fake("MIT", { LICENSE: "MIT License\n\nPermission is hereby granted" }), set);
    expect(pkg.texts).toHaveLength(1);
  });

  test("rejects a license that is not on the allowlist", () => {
    expect(() => readPackage(fake("GPL-3.0-only", { LICENSE: "text" }), set)).toThrow(/not in scripts\/allowed-licenses.json/);
    expect(() => readPackage(fake({ type: "MIT" }, { LICENSE: "text" }), set)).toThrow(/not in scripts\/allowed-licenses.json/);
    expect(() => readPackage(fake("MIT OR Apache-2.0", { LICENSE: "text" }), set)).toThrow(/not in/);
  });

  test("rejects a package without license text", () => {
    expect(() => readPackage(fake("MIT", {}), set)).toThrow(/no license text/);
    expect(() => readPackage(fake("MIT", { LICENSE: "  \n" }), set)).toThrow(/no license text/);
  });

  test("the allowlist holds only permissive licenses", () => {
    expect(allowed.sort()).toEqual(["0BSD", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT"]);
  });

  test("renders in name order", () => {
    const mk = (name: string) => ({ name, version: "1.0.0", license: "MIT", texts: [{ file: "LICENSE", text: "MIT" }] });
    const rendered = renderNotices([mk("b"), mk("a")]);
    expect(rendered.indexOf("\na 1.0.0")).toBeLessThan(rendered.indexOf("\nb 1.0.0"));
  });
});

describe("the packed package", () => {
  const tarball = packedTarball();

  test("holds only the built files", () => {
    const listed = execFileSync("tar", ["tzf", tarball], { encoding: "utf8" }).split("\n").filter((l) => l !== "");
    const bad = listed.filter((p) => !/^package\/(dist\/|schema\/|LICENSE$|README\.md$|package\.json$|THIRD_PARTY_NOTICES\.txt$)/.test(p));
    expect(bad).toEqual([]);
    expect(listed).toContain("package/THIRD_PARTY_NOTICES.txt");
    expect(listed).toContain("package/dist/cli.js");
  });

  test("declares no dependency of any kind", () => {
    const manifest = JSON.parse(execFileSync("tar", ["xzOf", tarball, "package/package.json"], { encoding: "utf8" })) as Record<string, unknown>;
    for (const key of ["dependencies", "peerDependencies", "optionalDependencies", "bundledDependencies", "bundleDependencies"]) {
      expect(manifest[key], key).toBeUndefined();
    }
    expect((manifest["engines"] as { node: string }).node).toBe(">=22");
  });

  test("installs as exactly one package, and its CLI runs", () => {
    const prefix = mkdtempSync(join(realpathSync(tmpdir()), "wasmlock-install-"));
    execFileSync("npm", ["install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", tarball], { stdio: "pipe" });
    const listing = JSON.parse(execFileSync("npm", ["ls", "--prefix", prefix, "--all", "--json"], { encoding: "utf8" })) as { dependencies: Record<string, { dependencies?: unknown }> };
    expect(Object.keys(listing.dependencies)).toEqual(["wasmlock"]);
    expect(listing.dependencies["wasmlock"]?.dependencies).toBeUndefined();
    expect(readdirSync(join(prefix, "node_modules")).filter((entry) => entry !== ".package-lock.json" && entry !== ".bin")).toEqual(["wasmlock"]);
    const help = execFileSync("node", [join(prefix, "node_modules", "wasmlock", "dist", "cli.js"), "--help"], { encoding: "utf8" });
    expect(help).toContain("usage: wasmlock");
  });
});

describe("the published types", () => {
  test("type-check for a consumer that cannot resolve the Stellar SDK", () => {
    const consumer = mkdtempSync(join(tmpdir(), "wasmlock-consumer-"));
    const modules = join(consumer, "node_modules");
    mkdirSync(modules);
    symlinkSync(builtPackage(), join(modules, "wasmlock"), "dir");
    writeFileSync(
      join(consumer, "consumer.ts"),
      [
        'import { checkLockfile, diffContract, formatReport, forMarkdown, isContractAddress, parseLockfile, snapshotFromWasm, type CheckReport, type Lockfile } from "wasmlock";',
        "export const fns = [checkLockfile, diffContract, formatReport, forMarkdown, isContractAddress, parseLockfile, snapshotFromWasm];",
        "export type Report = CheckReport;",
        "export type Pins = Lockfile;",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(consumer, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { strict: true, module: "NodeNext", moduleResolution: "NodeNext", target: "ES2023", lib: ["ES2023"], typeRoots: [join(ROOT, "node_modules", "@types")], types: ["node"], skipLibCheck: false, noEmit: true },
        include: ["consumer.ts"],
      }),
    );
    expect(() => execFileSync("node", ["-e", `try { require.resolve("@stellar/stellar-sdk/base", { paths: [${JSON.stringify(consumer)}] }); process.exit(1) } catch { process.exit(0) }`])).not.toThrow();
    const result = (() => {
      try {
        return { code: 0, out: execFileSync(join(ROOT, "node_modules", ".bin", "tsc"), ["-p", join(consumer, "tsconfig.json")], { encoding: "utf8", stdio: "pipe" }) };
      } catch (error) {
        const e = error as { status: number; stdout: string };
        return { code: e.status, out: e.stdout };
      }
    })();
    expect(result.out).toBe("");
    expect(result.code).toBe(0);
  });

  test("no declaration the entry reaches names the Stellar SDK", () => {
    const dist = join(builtPackage(), "dist");
    const seen = new Set<string>();
    const queue = ["index.d.ts"];
    while (queue.length > 0) {
      const file = queue.pop() ?? "";
      if (seen.has(file)) continue;
      seen.add(file);
      const source = text(join(dist, file));
      expect(source, file).not.toContain("@stellar/");
      for (const found of scanSpecifiers(source).statics) if (found.startsWith("./")) queue.push(found.replace(/\.ts$/, ".d.ts"));
    }
    expect(seen.size).toBeGreaterThan(10);
  });
});

describe("the version of the bundle", () => {
  const version = (JSON.parse(text(join(ROOT, "package.json"))) as { version: string }).version;

  test("the built bundle reports the version it was built from, not one it reads when it runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "wasmlock-version-"));
    buildInto(dir);
    const run = (): string => execFileSync("node", [join(dir, "dist", "cli.js"), "--version"], { encoding: "utf8" });
    expect(run()).toBe(`${version}\n`);
    // Changing the package.json next to the bundle changes nothing: the version is inlined.
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "wasmlock", version: "9.9.9" }));
    expect(run()).toBe(`${version}\n`);
    expect(text(join(dir, "dist", "cli.js"))).toContain(JSON.stringify(version));
    expect(execFileSync("node", [join(dir, "dist", "cli.js"), "-V"], { encoding: "utf8" })).toBe(`${version}\n`);
  }, 120_000);

  test("the version is read from the package.json next to the sources at build time: another version builds another bundle", () => {
    const dir = mkdtempSync(join(tmpdir(), "wasmlock-version-src-"));
    cpSync(join(ROOT, "src"), join(dir, "src"), { recursive: true });
    symlinkSync(join(ROOT, "node_modules"), join(dir, "node_modules"), "dir");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "wasmlock", version: "7.7.7" }));
    execFileSync(process.execPath, ["build", join(dir, "src", "cli.ts"), "--target", "node", "--format", "esm", "--outfile", join(dir, "cli.js")], { cwd: dir, stdio: "pipe" });
    expect(execFileSync("node", [join(dir, "cli.js"), "--version"], { encoding: "utf8" })).toBe("7.7.7\n");
  }, 120_000);
});
