import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Checks that a tag can be released, before anything is published:
 *
 *   bun scripts/check-release.ts <tag> [--root <dir>] [--expect-sha <sha>] [--allow-untagged] [--skip-npm]
 *
 * It verifies that the tag is `vX.Y.Z` (or with a pre-release suffix) and equals the version of
 * `package.json`; that the `version` input of `action.yml` defaults to the same version; that
 * `CHANGELOG.md` has a section for exactly that version, with a calendar date and some content; that
 * the working tree is the commit of the tag and has no change; and that the version is not on npm.
 * Every failure is reported, each with its own message. The exit code is 0 when all checks pass, 1
 * when any fails and 2 for a usage error.
 *
 * `--allow-untagged` accepts a tag that does not exist yet (a dry run of the release from a branch);
 * a tag that exists must still point at HEAD. `--expect-sha` names the commit a push event reported,
 * so a tag that moved after the push is caught. `--skip-npm` skips the registry lookup.
 */

export const TAG_PATTERN = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/;
const PACKAGE_NAME = "wasmlock";

export interface Options {
  readonly tag: string;
  readonly root: string;
  readonly expectSha?: string;
  readonly allowUntagged: boolean;
  readonly skipNpm: boolean;
}

/** Whether a version is already published: `true`, `false`, or the reason it could not be found out. */
export type NpmLookup = (name: string, version: string) => boolean | { readonly error: string };

export interface Git {
  /** The output of `git <args>` in `root`, or `undefined` when git exits non-zero. */
  readonly run: (root: string, args: readonly string[]) => string | undefined;
}

/** The text of the `## [version] - date` section of a changelog, or why there is none. */
export function changelogSection(changelog: string, version: string): { readonly date: string | undefined; readonly body: string } | undefined {
  const lines = changelog.split("\n");
  const heading = /^## \[?([0-9][0-9A-Za-z.+-]*)\]?(?: - (\S.*?))?\s*$/;
  let start = -1;
  let date: string | undefined;
  for (let index = 0; index < lines.length; index += 1) {
    const match = heading.exec(lines[index] ?? "");
    if (match !== null && match[1] === version) {
      start = index;
      date = match[2];
      break;
    }
  }
  if (start === -1) return undefined;
  const body: string[] = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (/^## /.test(line)) break;
    // Link reference definitions at the end of the file belong to no section.
    if (/^\[[^\]]+\]: \S+\s*$/.test(line)) continue;
    body.push(line);
  }
  return { date, body: body.join("\n") };
}

/** True for a real calendar date written `YYYY-MM-DD`. */
export function isCalendarDate(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (match === null) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

/** The notes of a release: the body of its changelog section, without surrounding blank lines. */
export function releaseNotes(changelog: string, version: string): string | undefined {
  const section = changelogSection(changelog, version);
  return section === undefined ? undefined : section.body.trim();
}

function hasContent(body: string): boolean {
  // A heading or a blank line is not content: some text, a list item or a table row is.
  return body.split("\n").some((line) => line.trim() !== "" && !/^#{1,6}\s/.test(line.trim()));
}

function readText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
}

export function realGit(root: string, args: readonly string[]): string | undefined {
  const result = spawnSync("git", [...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

/** `npm view` for the exact version. A 404 means the version is not published. */
export function npmLookup(name: string, version: string, command = "npm"): boolean | { readonly error: string } {
  const result = spawnSync(command, ["view", `${name}@${version}`, "version", "--json"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error !== undefined) return { error: `cannot run npm: ${result.error.message}` };
  if (result.status === 0) return result.stdout.trim() !== "";
  if (/\bE404\b|404 Not Found|No match found/i.test(`${result.stdout}${result.stderr}`)) return false;
  return { error: `npm view failed with status ${String(result.status)}: ${result.stderr.trim().slice(0, 300)}` };
}

/** Every failure of the release checks, each a precise message. An empty list means the tag can be released. */
export function checkRelease(options: Options, git: Git["run"] = realGit, lookup: NpmLookup = npmLookup): string[] {
  const failures: string[] = [];
  const { tag, root } = options;
  const tagMatch = TAG_PATTERN.exec(tag);
  if (tagMatch === null) {
    failures.push(`the tag "${tag}" is not of the form vX.Y.Z (a pre-release suffix such as -rc.1 is allowed)`);
    return failures;
  }
  const version = tagMatch[1] ?? "";

  const manifestText = readText(join(root, "package.json"));
  let packageVersion: unknown;
  if (manifestText === undefined) failures.push("package.json cannot be read");
  else {
    try {
      packageVersion = (JSON.parse(manifestText) as { version?: unknown }).version;
    } catch {
      failures.push("package.json is not valid JSON");
    }
  }
  if (manifestText !== undefined && packageVersion !== version) {
    failures.push(`the tag ${tag} says ${version} but package.json has version ${JSON.stringify(packageVersion)}`);
  }

  const actionText = readText(join(root, "action.yml"));
  if (actionText === undefined) failures.push("action.yml cannot be read");
  else {
    let actionDefault: unknown;
    try {
      const parsed = Bun.YAML.parse(actionText) as { inputs?: { version?: { default?: unknown } } };
      actionDefault = parsed.inputs?.version?.default;
    } catch {
      failures.push("action.yml is not valid YAML");
    }
    if (actionDefault !== version) {
      failures.push(`the default of the version input in action.yml is ${JSON.stringify(actionDefault)} but the release is ${version}`);
    }
  }

  const changelog = readText(join(root, "CHANGELOG.md"));
  if (changelog === undefined) failures.push("CHANGELOG.md cannot be read");
  else {
    const section = changelogSection(changelog, version);
    if (section === undefined) failures.push(`CHANGELOG.md has no section "## [${version}] - YYYY-MM-DD"`);
    else {
      if (section.date === undefined) failures.push(`the CHANGELOG.md section of ${version} has no date: write "## [${version}] - YYYY-MM-DD"`);
      else if (!isCalendarDate(section.date)) failures.push(`the date of the CHANGELOG.md section of ${version} is "${section.date}", not a calendar date YYYY-MM-DD`);
      if (!hasContent(section.body)) failures.push(`the CHANGELOG.md section of ${version} is empty`);
    }
  }

  const head = git(root, ["rev-parse", "--verify", "HEAD^{commit}"]);
  const tagCommit = git(root, ["rev-parse", "--verify", `refs/tags/${tag}^{commit}`]);
  if (head === undefined) failures.push("HEAD cannot be read: the checkout is not a git repository");
  else if (tagCommit === undefined) {
    if (!options.allowUntagged) failures.push(`the tag ${tag} does not exist in this checkout`);
  } else if (tagCommit !== head) {
    failures.push(`the working tree is at ${head} but the tag ${tag} is at ${tagCommit}`);
  }
  if (options.expectSha !== undefined && head !== undefined && options.expectSha !== head) {
    failures.push(`the working tree is at ${head} but the commit that was pushed is ${options.expectSha}`);
  }
  const status = git(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (head !== undefined && status === undefined) failures.push("git status failed");
  else if (status !== undefined && status !== "") failures.push("the working tree has uncommitted changes to tracked files");

  if (!options.skipNpm) {
    const published = lookup(PACKAGE_NAME, version);
    if (published === true) failures.push(`${PACKAGE_NAME}@${version} is already on npm: a version is never published twice`);
    else if (typeof published === "object") failures.push(`the npm registry could not be asked whether ${PACKAGE_NAME}@${version} exists: ${published.error}`);
  }
  return failures;
}

export function parseArguments(argv: readonly string[]): Options | string {
  let tag: string | undefined;
  let root = process.cwd();
  let expectSha: string | undefined;
  let allowUntagged = false;
  let skipNpm = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--root" || arg === "--expect-sha") {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--")) return `${arg} needs a value`;
      index += 1;
      if (arg === "--root") root = resolve(value);
      else expectSha = value;
    } else if (arg === "--allow-untagged") allowUntagged = true;
    else if (arg === "--skip-npm") skipNpm = true;
    else if (arg.startsWith("--")) return `unknown option ${arg}`;
    else if (tag === undefined) tag = arg;
    else return "more than one tag was given";
  }
  if (tag === undefined) return "usage: bun scripts/check-release.ts <tag> [--root <dir>] [--expect-sha <sha>] [--allow-untagged] [--skip-npm]";
  return { tag, root, allowUntagged, skipNpm, ...(expectSha !== undefined && { expectSha }) };
}

if (import.meta.main) {
  const parsed = parseArguments(process.argv.slice(2));
  if (typeof parsed === "string") {
    console.error(`check-release: ${parsed}`);
    process.exit(2);
  }
  const failures = checkRelease(parsed);
  for (const failure of failures) console.error(`check-release: ${failure}`);
  if (failures.length > 0) process.exit(1);
  console.log(`check-release: ${parsed.tag} can be released`);
}
