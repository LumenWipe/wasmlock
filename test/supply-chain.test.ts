import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const manifest = JSON.parse(read("package.json")) as {
  dependencies?: unknown;
  peerDependencies?: unknown;
  optionalDependencies?: unknown;
  devDependencies: Record<string, string>;
};
const EXACT = /^\d+\.\d+\.\d+$/;

describe("the versions that go into the bundle", () => {
  test("the package declares no dependency of any kind", () => {
    expect(manifest.dependencies).toBeUndefined();
    expect(manifest.peerDependencies).toBeUndefined();
    expect(manifest.optionalDependencies).toBeUndefined();
  });

  test("the Stellar SDK is a development dependency at an exact version", () => {
    expect(manifest.devDependencies["@stellar/stellar-sdk"]).toMatch(EXACT);
  });

  test("bun.lock pins the same exact version, with no range", () => {
    const version = manifest.devDependencies["@stellar/stellar-sdk"] ?? "";
    const lock = read("bun.lock");
    expect(lock).toContain(`"@stellar/stellar-sdk": "${version}"`);
    expect(lock).toContain(`"@stellar/stellar-sdk@${version}"`);
    // The workspace entry of the root is the only place the lockfile records a request for the SDK
    // by range; a resolved entry of a package that depends on it is not ours.
    const requests = [...lock.matchAll(/^ {8}"@stellar\/stellar-sdk": "([^"]+)"/gm)].map((m) => m[1]);
    expect(requests).toEqual([version]);
  });

  test("every development dependency is an exact version too", () => {
    for (const [name, version] of Object.entries(manifest.devDependencies)) expect(version, name).toMatch(EXACT);
  });

  test("the workflows install from the lockfile only", () => {
    for (const file of [".github/workflows/ci.yml"]) {
      const lines = read(file).split("\n");
      const installs = lines.filter((line) => /\bbun install\b/.test(line));
      expect(installs.length).toBeGreaterThan(0);
      for (const line of installs) expect(line).toContain("--frozen-lockfile");
      expect(lines.filter((line) => /\bnpm (install|ci|i)\b/.test(line) && !line.includes("--prefix"))).toEqual([]);
    }
  });
});

describe("dependabot", () => {
  const config = Bun.YAML.parse(read(".github/dependabot.yml")) as {
    version: number;
    updates: { "package-ecosystem": string; directory: string; schedule: { interval: string }; groups: Record<string, unknown> }[];
  };

  test("watches npm and github-actions at the root, weekly and grouped", () => {
    expect(config.version).toBe(2);
    expect(config.updates.map((u) => u["package-ecosystem"]).sort()).toEqual(["github-actions", "npm"]);
    for (const update of config.updates) {
      expect(update.directory).toBe("/");
      expect(update.schedule.interval).toBe("weekly");
      expect(Object.keys(update.groups).length).toBeGreaterThan(0);
    }
  });

  test("says a bundled update is a change to what runs in users' CI", () => {
    expect(read(".github/dependabot.yml")).toContain("must be reviewed as a change to what runs in users' CI");
  });
});

describe("the documentation of the supply chain", () => {
  const doc = read("docs/supply-chain.md");
  const readme = read("README.md");

  test("no longer says npm resolves the dependencies at install time", () => {
    for (const text of [doc, readme]) {
      expect(text).not.toMatch(/resolves the transitive dependencies/);
      expect(text).not.toMatch(/does not lock them/);
    }
  });

  test("says what is published and how the inlined code is pinned", () => {
    expect(doc).toContain("no runtime dependencies");
    expect(doc).toContain("THIRD_PARTY_NOTICES.txt");
    expect(doc).toContain("bun.lock");
    expect(doc).toContain("scripts/allowed-licenses.json");
  });

  test("states that the package is published, with provenance, and no longer says that nothing is", () => {
    for (const text of [doc, readme]) {
      expect(text).not.toMatch(/nothing (?:has been|is) published yet/i);
      expect(text).not.toMatch(/not on npm/i);
      expect(text).toMatch(/provenance/);
    }
    expect(doc).toContain("is on npm, with a provenance attestation");
  });

  test("keeps the limits of provenance: it says where the tarball was built, not that the code is correct", () => {
    expect(doc).toContain("does not say that the code is free of defects");
  });
});
