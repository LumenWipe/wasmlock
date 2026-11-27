import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import {
  changelogSection,
  checkRelease,
  isCalendarDate,
  npmLookup,
  parseArguments,
  realGit,
  releaseNotes,
  type NpmLookup,
  type Options,
} from "../scripts/check-release.ts";

const SCRIPT = new URL("../scripts/check-release.ts", import.meta.url).pathname;
const SLOW = 60_000;
const created: string[] = [];

afterAll(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

const CHANGELOG = `# Changelog

## [Unreleased]

### Added

- Something for later.

## [0.1.0] - 2026-12-01

### Added

- The first release.

[Unreleased]: https://example.invalid/compare/v0.1.0...HEAD
`;

const ACTION = (version: string): string => `name: wasmlock\ninputs:\n  version:\n    description: The version.\n    default: ${version}\n`;

interface Files {
  version?: string;
  actionDefault?: string;
  changelog?: string;
}

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", args, {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
  }).trim();

/** A repository that is a good release of 0.1.0, tagged and checked out, unless `files` says otherwise. */
function repository(files: Files = {}, tag: string | false = "v0.1.0"): string {
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-release-"));
  created.push(dir);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "config", "tag.gpgsign", "false");
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "wasmlock", version: files.version ?? "0.1.0" })}\n`);
  writeFileSync(join(dir, "action.yml"), ACTION(files.actionDefault ?? "0.1.0"));
  writeFileSync(join(dir, "CHANGELOG.md"), files.changelog ?? CHANGELOG);
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "chore: release");
  if (tag !== false) git(dir, "tag", tag);
  return dir;
}

const options = (root: string, extra: Partial<Options> = {}): Options => ({ tag: "v0.1.0", root, allowUntagged: false, skipNpm: true, ...extra });
const notPublished: NpmLookup = () => false;

describe("a good release", () => {
  test("passes every check", () => {
    const dir = repository();
    expect(checkRelease(options(dir, { skipNpm: false }), realGit, notPublished)).toEqual([]);
  }, SLOW);

  test("a pre-release tag passes when everything names it", () => {
    const changelog = CHANGELOG.replace("## [0.1.0] - 2026-12-01", "## [0.2.0-rc.1] - 2026-12-01");
    const dir = repository({ version: "0.2.0-rc.1", actionDefault: "0.2.0-rc.1", changelog }, "v0.2.0-rc.1");
    expect(checkRelease(options(dir, { tag: "v0.2.0-rc.1" }), realGit, notPublished)).toEqual([]);
  }, SLOW);

  test("an annotated tag is the commit it points to", () => {
    const dir = repository({}, false);
    git(dir, "tag", "-a", "v0.1.0", "-m", "release");
    expect(checkRelease(options(dir), realGit, notPublished)).toEqual([]);
  }, SLOW);
});

describe("each failure has its own message", () => {
  test("a tag that is not a version", () => {
    const dir = repository();
    const failures = checkRelease(options(dir, { tag: "release-1" }), realGit, notPublished);
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain('"release-1" is not of the form vX.Y.Z');
    expect(checkRelease(options(dir, { tag: "v1.2" }), realGit, notPublished)[0]).toContain("not of the form");
    expect(checkRelease(options(dir, { tag: "1.2.3" }), realGit, notPublished)[0]).toContain("not of the form");
  }, SLOW);

  test("the tag and package.json disagree", () => {
    const dir = repository({ version: "0.1.1" });
    const failures = checkRelease(options(dir), realGit, notPublished);
    expect(failures).toEqual(['the tag v0.1.0 says 0.1.0 but package.json has version "0.1.1"']);
  }, SLOW);

  test("the Action's version default and the release disagree", () => {
    const dir = repository({ actionDefault: "0.0.9" });
    expect(checkRelease(options(dir), realGit, notPublished)).toEqual(['the default of the version input in action.yml is "0.0.9" but the release is 0.1.0']);
  }, SLOW);

  test("the CHANGELOG has no section for the version", () => {
    const dir = repository({ changelog: CHANGELOG.replace("[0.1.0]", "[0.1.1]") });
    expect(checkRelease(options(dir), realGit, notPublished)).toEqual(['CHANGELOG.md has no section "## [0.1.0] - YYYY-MM-DD"']);
  }, SLOW);

  test("the CHANGELOG section has no date, or one that is not a date", () => {
    const undated = repository({ changelog: CHANGELOG.replace("## [0.1.0] - 2026-12-01", "## [0.1.0]") });
    expect(checkRelease(options(undated), realGit, notPublished)[0]).toContain("has no date");
    const unreleased = repository({ changelog: CHANGELOG.replace("2026-12-01", "unreleased") });
    expect(checkRelease(options(unreleased), realGit, notPublished)[0]).toContain('"unreleased", not a calendar date');
    const impossible = repository({ changelog: CHANGELOG.replace("2026-12-01", "2026-02-30") });
    expect(checkRelease(options(impossible), realGit, notPublished)[0]).toContain('"2026-02-30", not a calendar date');
  }, SLOW);

  test("the CHANGELOG section is empty, or holds only headings", () => {
    const empty = repository({ changelog: "# Changelog\n\n## [0.1.0] - 2026-12-01\n\n## [0.0.1] - 2026-01-01\n\n- old\n" });
    expect(checkRelease(options(empty), realGit, notPublished)).toEqual(["the CHANGELOG.md section of 0.1.0 is empty"]);
    const headings = repository({ changelog: "# Changelog\n\n## [0.1.0] - 2026-12-01\n\n### Added\n\n### Fixed\n" });
    expect(checkRelease(options(headings), realGit, notPublished)).toEqual(["the CHANGELOG.md section of 0.1.0 is empty"]);
    // A link reference at the end of the file is not content of the last section.
    const links = repository({ changelog: "# Changelog\n\n## [0.1.0] - 2026-12-01\n\n[0.1.0]: https://example.invalid/x\n" });
    expect(checkRelease(options(links), realGit, notPublished)).toEqual(["the CHANGELOG.md section of 0.1.0 is empty"]);
  }, SLOW);

  test("the tag does not exist, unless a dry run allows it", () => {
    const dir = repository({}, false);
    expect(checkRelease(options(dir), realGit, notPublished)).toEqual(["the tag v0.1.0 does not exist in this checkout"]);
    expect(checkRelease(options(dir, { allowUntagged: true }), realGit, notPublished)).toEqual([]);
  }, SLOW);

  test("the working tree is not the commit of the tag, even for a dry run", () => {
    const dir = repository();
    const tagged = git(dir, "rev-parse", "HEAD");
    writeFileSync(join(dir, "other.txt"), "x\n");
    git(dir, "add", ".");
    git(dir, "commit", "-q", "-m", "chore: later");
    const head = git(dir, "rev-parse", "HEAD");
    expect(checkRelease(options(dir), realGit, notPublished)).toEqual([`the working tree is at ${head} but the tag v0.1.0 is at ${tagged}`]);
    expect(checkRelease(options(dir, { allowUntagged: true }), realGit, notPublished)).toHaveLength(1);
  }, SLOW);

  test("the commit that was pushed is not the commit that is checked out", () => {
    const dir = repository();
    const head = git(dir, "rev-parse", "HEAD");
    const other = "0".repeat(40);
    expect(checkRelease(options(dir, { expectSha: other }), realGit, notPublished)).toEqual([`the working tree is at ${head} but the commit that was pushed is ${other}`]);
    expect(checkRelease(options(dir, { expectSha: head }), realGit, notPublished)).toEqual([]);
  }, SLOW);

  test("a tracked file has an uncommitted change", () => {
    const dir = repository();
    writeFileSync(join(dir, "CHANGELOG.md"), `${CHANGELOG}\nextra\n`);
    expect(checkRelease(options(dir), realGit, notPublished)).toEqual(["the working tree has uncommitted changes to tracked files"]);
  }, SLOW);

  test("not a git repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "wasmlock-release-"));
    created.push(dir);
    writeFileSync(join(dir, "package.json"), '{"version":"0.1.0"}\n');
    writeFileSync(join(dir, "action.yml"), ACTION("0.1.0"));
    writeFileSync(join(dir, "CHANGELOG.md"), CHANGELOG);
    expect(checkRelease(options(dir), () => undefined, notPublished)).toEqual(["HEAD cannot be read: the checkout is not a git repository"]);
  }, SLOW);

  test("the version is already on npm", () => {
    const dir = repository();
    expect(checkRelease(options(dir, { skipNpm: false }), realGit, () => true)).toEqual(["wasmlock@0.1.0 is already on npm: a version is never published twice"]);
  }, SLOW);

  test("the registry cannot be asked", () => {
    const dir = repository();
    const failures = checkRelease(options(dir, { skipNpm: false }), realGit, () => ({ error: "ECONNREFUSED" }));
    expect(failures).toEqual(["the npm registry could not be asked whether wasmlock@0.1.0 exists: ECONNREFUSED"]);
  }, SLOW);

  test("--skip-npm does not ask the registry", () => {
    const dir = repository();
    let asked = false;
    expect(checkRelease(options(dir, { skipNpm: true }), realGit, () => { asked = true; return true; })).toEqual([]);
    expect(asked).toBe(false);
  }, SLOW);

  test("several failures are all reported", () => {
    const dir = repository({ version: "0.1.1", actionDefault: "0.0.9", changelog: "# Changelog\n" });
    expect(checkRelease(options(dir), realGit, notPublished)).toHaveLength(3);
  }, SLOW);
});

describe("npmLookup", () => {
  /** Runs `npmLookup` with an `npm` that is a script of the test, so the real registry is never asked. */
  function withFakeNpm(script: string): ReturnType<typeof npmLookup> {
    const bin = mkdtempSync(join(tmpdir(), "wasmlock-fakenpm-"));
    created.push(bin);
    writeFileSync(join(bin, "npm"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    return npmLookup("wasmlock", "0.1.0", join(bin, "npm"));
  }

  test("a version the registry returns is published", () => {
    expect(withFakeNpm('echo \'"0.1.0"\'')).toBe(true);
  }, SLOW);

  test("a 404 means the version is not published", () => {
    expect(withFakeNpm("echo 'npm error code E404' >&2; exit 1")).toBe(false);
  }, SLOW);

  test("any other failure is an error, never 'not published'", () => {
    const result = withFakeNpm("echo 'npm error code ECONNREFUSED' >&2; exit 1");
    expect(typeof result).toBe("object");
  }, SLOW);
});

describe("the changelog", () => {
  test("changelogSection finds the section, its date and its body, and stops at the next section", () => {
    const section = changelogSection(CHANGELOG, "0.1.0");
    expect(section?.date).toBe("2026-12-01");
    expect(section?.body).toContain("The first release.");
    expect(section?.body).not.toContain("Something for later.");
    expect(section?.body).not.toContain("example.invalid");
    expect(changelogSection(CHANGELOG, "0.1.1")).toBeUndefined();
    expect(changelogSection(CHANGELOG, "0.1")).toBeUndefined();
  });

  test("releaseNotes returns the trimmed body", () => {
    expect(releaseNotes(CHANGELOG, "0.1.0")).toBe("### Added\n\n- The first release.");
    expect(releaseNotes(CHANGELOG, "9.9.9")).toBeUndefined();
  });

  test("isCalendarDate accepts real dates only", () => {
    expect(isCalendarDate("2026-12-01")).toBe(true);
    expect(isCalendarDate("2028-02-29")).toBe(true);
    for (const bad of ["2026-02-29", "2026-13-01", "2026-00-10", "2026-1-1", "unreleased", "2026-12-01 ", ""]) expect(isCalendarDate(bad)).toBe(false);
  });

  test("a changelog of a million lines is read in linear time", () => {
    const big = `${"x".repeat(80)}\n`.repeat(1_000_000);
    const start = performance.now();
    expect(changelogSection(`${big}## [0.1.0] - 2026-12-01\n\n- a\n`, "0.1.0")?.date).toBe("2026-12-01");
    expect(performance.now() - start).toBeLessThan(5_000);
  }, SLOW);
});

describe("the command line", () => {
  const run = (cwd: string, ...args: string[]): { code: number; err: string; out: string } => {
    const child = Bun.spawnSync(["bun", SCRIPT, ...args], { cwd, env: { ...process.env, PATH: process.env["PATH"] ?? "" }, stdout: "pipe", stderr: "pipe" });
    return { code: child.exitCode, err: child.stderr.toString(), out: child.stdout.toString() };
  };

  test("exits 0 and says so for a good release", () => {
    const dir = repository();
    const result = run(dir, "v0.1.0", "--skip-npm");
    expect(result.code).toBe(0);
    expect(result.out).toContain("v0.1.0 can be released");
  }, SLOW);

  test("exits 1 with one line per failure", () => {
    const dir = repository({ version: "0.1.1", actionDefault: "0.0.9" });
    const result = run(dir, "v0.1.0", "--skip-npm");
    expect(result.code).toBe(1);
    expect(result.err.trim().split("\n")).toHaveLength(2);
    expect(result.err).toContain("check-release: the tag v0.1.0 says 0.1.0 but package.json");
  }, SLOW);

  test("exits 2 for a usage error", () => {
    const dir = repository();
    expect(run(dir).code).toBe(2);
    expect(run(dir, "v0.1.0", "--nope").code).toBe(2);
    expect(run(dir, "v0.1.0", "v0.1.1").code).toBe(2);
    expect(run(dir, "v0.1.0", "--root").code).toBe(2);
  }, SLOW);

  test("--root points at another directory", () => {
    const dir = repository();
    const elsewhere = mkdtempSync(join(tmpdir(), "wasmlock-elsewhere-"));
    created.push(elsewhere);
    expect(run(elsewhere, "v0.1.0", "--skip-npm", "--root", dir).code).toBe(0);
  }, SLOW);

  test("parseArguments reads every option", () => {
    expect(parseArguments(["v1.0.0", "--skip-npm", "--allow-untagged", "--expect-sha", "abc", "--root", "/tmp/x"])).toEqual({
      tag: "v1.0.0",
      root: "/tmp/x",
      allowUntagged: true,
      skipNpm: true,
      expectSha: "abc",
    });
    expect(typeof parseArguments([])).toBe("string");
  });
});

describe("release-notes", () => {
  const NOTES = new URL("../scripts/release-notes.ts", import.meta.url).pathname;
  const run = (...args: string[]): { code: number; out: string; err: string } => {
    const child = Bun.spawnSync(["bun", NOTES, ...args], { stdout: "pipe", stderr: "pipe" });
    return { code: child.exitCode, out: child.stdout.toString(), err: child.stderr.toString() };
  };

  test("prints the section of the version and nothing else", () => {
    const dir = repository();
    const result = run("0.1.0", join(dir, "CHANGELOG.md"));
    expect(result.code).toBe(0);
    expect(result.out).toBe("### Added\n\n- The first release.\n");
  }, SLOW);

  test("exits 1 when the version has no notes, 2 for a usage error", () => {
    const dir = repository();
    expect(run("9.9.9", join(dir, "CHANGELOG.md")).code).toBe(1);
    expect(run().code).toBe(2);
    expect(run("0.1.0", join(dir, "CHANGELOG.md"), "extra").code).toBe(2);
  }, SLOW);
});
