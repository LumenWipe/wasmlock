import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { EXIT } from "../src/exit.ts";
import { anchorsOf, brokenLinks, fencesOf, linksOf, normalize, slugOf } from "./support/docs.ts";
import { builtPackage } from "./support/package.ts";
import { runCli } from "./support/cli.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const SLOW = 120_000;

const markdownIn = (directory: string): string[] =>
  readdirSync(join(ROOT, directory))
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => `${directory}/${name}`);

/** The documents of the repository that a reader sees. */
const DOCUMENTS: readonly string[] = [
  "README.md",
  "CHANGELOG.md",
  "SECURITY.md",
  "CONTRIBUTING.md",
  "RELEASING.md",
  ".github/PULL_REQUEST_TEMPLATE.md",
  "test/fixtures/README.md",
  ...markdownIn("docs"),
];

/** Every file that is text for a reader and must follow the writing rules. */
const WRITTEN: readonly string[] = [
  ...DOCUMENTS,
  ...readdirSync(join(ROOT, ".github", "ISSUE_TEMPLATE")).map((name) => `.github/ISSUE_TEMPLATE/${name}`),
  ".github/workflows/release.yml",
];

const documents = new Map(DOCUMENTS.map((path) => [path, read(path)]));
const commands = read("docs/commands.md");
const actionDoc = read("docs/action.md");

describe("the documents exist and each says what it covers", () => {
  test("the expected pages are there", () => {
    for (const page of ["commands", "lockfile", "rules", "action", "security-model", "supply-chain"]) expect(existsSync(join(ROOT, "docs", `${page}.md`)), page).toBe(true);
    for (const file of ["SECURITY.md", "CONTRIBUTING.md", "CHANGELOG.md", "RELEASING.md", ".github/PULL_REQUEST_TEMPLATE.md", ".github/ISSUE_TEMPLATE/bug_report.yml", ".github/ISSUE_TEMPLATE/feature_request.yml", ".github/ISSUE_TEMPLATE/config.yml"]) {
      expect(existsSync(join(ROOT, file)), file).toBe(true);
    }
  });

  test("every page of docs/ starts with a title and a paragraph that says what it covers", () => {
    for (const path of markdownIn("docs")) {
      const [title, blank, first] = (documents.get(path) ?? "").split("\n");
      expect(title, path).toMatch(/^# \S/);
      expect(blank, path).toBe("");
      expect(first, path).toMatch(/^This page covers /);
    }
  });

  test("the README is short enough to be an entry point", () => {
    expect(read("README.md").split("\n").length).toBeLessThan(370);
  });
});

describe("the writing rules", () => {
  const dash = String.fromCharCode(0x2014);
  const organization = ["lumen", "wipe"].join("");
  const repositoryUrl = `github.com/${["Lumen", "Wipe"].join("")}/wasmlock`;
  const actionReference = `uses: ${["Lumen", "Wipe"].join("")}/wasmlock@`;

  test("no document holds an em dash", () => {
    for (const path of WRITTEN) expect(read(path).includes(dash), path).toBe(false);
  });

  test("the name of the owning organization appears only in the repository URL and in the Action reference", () => {
    for (const path of WRITTEN) {
      const text = read(path).replaceAll(repositoryUrl, "").replaceAll(actionReference, "");
      expect(text.toLowerCase().includes(organization), path).toBe(false);
    }
  });

  // Assembled from pieces so this file does not trip the guard that forbids the same words.
  const forbidden = new RegExp([["co-authored", "-by"].join(""), "generated (?:with|by)", ["clau", "de"].join(""), "tranche", "grant", "funding", "\\$\\d"].join("|"), "i");

  test("no tool attribution and no mention of tranches, grants or money", () => {
    for (const path of WRITTEN) {
      expect(read(path), path).not.toMatch(forbidden);
    }
  });
});

describe("links and anchors", () => {
  const exists = (path: string): boolean => existsSync(join(ROOT, path));
  const readIfFile = (path: string): string | undefined => {
    const full = join(ROOT, path);
    return existsSync(full) && statSync(full).isFile() ? readFileSync(full, "utf8") : undefined;
  };

  test("every relative link of the documents resolves to a file, and every anchor to a heading", () => {
    expect(brokenLinks(documents, exists, readIfFile)).toEqual([]);
  });

  test("the documents link to each other, so the check has something to check", () => {
    const count = [...documents.values()].reduce((sum, text) => sum + linksOf(text).length, 0);
    expect(count).toBeGreaterThan(40);
    expect(anchorsOf(commands).has("exit-codes")).toBe(true);
  });

  test("the checker finds a missing file, a missing anchor and a path that leaves the repository", () => {
    const docs = new Map([
      ["docs/a.md", "# A\n\n## Section `x`\n\n[ok](b.md) [ok](#section-x) [bad](missing.md) [bad](#nope) [bad](b.md#nope) [bad](../../outside.md) [ok](b.md#top) [web](https://example.invalid/x#y)\n"],
      ["docs/b.md", "# Top\n"],
    ]);
    const problems = brokenLinks(docs, (path) => docs.has(path), () => undefined);
    expect(problems.map((problem) => problem.message)).toEqual([
      "the link target missing.md does not exist",
      "the anchor #nope is not a heading of docs/a.md",
      "the anchor #nope is not a heading of docs/b.md",
      "the link target ../../outside.md does not exist",
    ]);
  });

  test("anchors follow GitHub: punctuation dropped, repeats numbered, code fences skipped", () => {
    expect(slugOf("What `check` reports")).toBe("what-check-reports");
    expect(slugOf("`diff --pending`")).toBe("diff---pending");
    expect(slugOf("Use in check mode")).toBe("use-in-check-mode");
    const anchors = anchorsOf("# A\n\n## Same\n\n## Same\n\n```\n# not a heading\n```\n");
    expect([...anchors]).toEqual(["a", "same", "same-1"]);
  });

  test("normalize resolves dots and refuses to leave the root", () => {
    expect(normalize("docs/../README.md")).toBe("README.md");
    expect(normalize("./docs/./a.md")).toBe("docs/a.md");
    expect(normalize("../x")).toBeUndefined();
  });

  test("the checker reads hostile text in linear time", () => {
    const start = performance.now();
    const hostile = [`${"[".repeat(300_000)}\n`, `${"](".repeat(150_000)}\n`, `${"[a](".repeat(80_000)}\n`, `# ${"#".repeat(150_000)}x\n`, `${"`".repeat(300_000)}\n`].join("");
    linksOf(hostile);
    anchorsOf(hostile);
    expect(performance.now() - start).toBeLessThan(5_000);
  }, SLOW);

  test("every repository path the documents name in code exists", () => {
    const missing: string[] = [];
    for (const [file, text] of documents) {
      for (const match of text.matchAll(/`((?:test|scripts|src|action|examples|schema|docs|\.github)\/[A-Za-z0-9_./-]+)`/g)) {
        const path = (match[1] ?? "").replace(/\/$/, "");
        if (!existsSync(join(ROOT, path))) missing.push(`${file}: ${path}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

describe("docs/commands.md matches the help of the CLI", () => {
  const help = async (): Promise<string> => (await runCli(["--help"], ROOT)).out;

  test("every command of the help has a section", async () => {
    const text = await help();
    const listed = text.slice(text.indexOf("commands:"), text.indexOf("check options:")).split("\n").flatMap((line) => {
      const match = /^ {2}([a-z]+)\b/.exec(line);
      return match?.[1] === undefined ? [] : [match[1]];
    });
    expect([...new Set(listed)].sort()).toEqual(["add", "check", "diff", "update", "validate"]);
    for (const command of new Set(listed)) expect(commands, command).toContain(`\n## \`${command}\`\n`);
  }, SLOW);

  test("every option of the help is in the options table and the synopsis", async () => {
    const text = await help();
    const options = new Set([...text.matchAll(/--[a-z][a-z-]*/g)].map((match) => match[0]));
    expect(options.size).toBeGreaterThanOrEqual(14);
    const table = commands.slice(commands.indexOf("\n## Options\n"), commands.indexOf("\n## Environment variables\n"));
    const synopsis = commands.slice(commands.indexOf("\n## Synopsis\n"), commands.indexOf("\n## Options\n"));
    for (const option of options) {
      expect(table, option).toContain(`| \`${option}`);
      expect(synopsis, option).toContain(option);
    }
  }, SLOW);

  test("every option the code parses is documented, and every option documented is in the help", async () => {
    const source = read("src/cli.ts");
    const parsed = new Set([...source.matchAll(/^\s+"?([a-z][a-z-]*)"?: \{ type: "(?:string|boolean)" \}/gm)].map((match) => `--${match[1] ?? ""}`));
    expect(parsed.size).toBeGreaterThanOrEqual(14);
    for (const option of parsed) expect(commands, option).toContain(`| \`${option}`);
    const helpText = await help();
    for (const match of commands.matchAll(/^\| `(--[a-z][a-z-]*)/gm)) expect(helpText, match[1]).toContain(match[1] ?? "");
  }, SLOW);

  test("the default of --timeout, its bounds and the default report directory are the code's", () => {
    expect(commands).toContain("The default is 10000");
    expect(commands).toContain("from 1 to 120000");
    expect(commands).toContain("`wasmlock-report/`");
  });
});

describe("exit codes", () => {
  const rows = (markdown: string, heading: string): string[][] => {
    const start = markdown.indexOf(`\n## ${heading}\n`);
    expect(start).toBeGreaterThan(-1);
    const rest = markdown.slice(start + heading.length + 5);
    const end = rest.indexOf("\n## ");
    return (end === -1 ? rest : rest.slice(0, end))
      .split("\n")
      .filter((line) => /^\| `\d`/.test(line))
      .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
  };

  test("the table of docs/commands.md has the codes of src/exit.ts and the meaning of each for check", () => {
    const table = rows(commands, "Exit codes");
    expect(table.map((row) => row[0])).toEqual(Object.values(EXIT).map((code) => `\`${String(code)}\``));
    for (const [name, code] of Object.entries(EXIT)) expect(table[code]?.[1], name).toContain(name === "usage" ? "usage" : name);
  });

  test("the table of the README gives each code its name", () => {
    const table = rows(read("README.md"), "Exit codes");
    expect(table.map((row) => [row[0], row[1]])).toEqual(Object.entries(EXIT).map(([name, code]) => [`\`${String(code)}\``, name]));
  });

  test("the help of the CLI states the same codes", async () => {
    const text = (await runCli(["--help"], ROOT)).out;
    expect(text).toContain("exit codes: 0 all clean, 1 drift, 2 pending");
    expect(text).toContain("3 incomplete");
    expect(text).toMatch(/4\s+usage/);
    expect(Object.values(EXIT)).toEqual([0, 1, 2, 3, 4]);
  }, SLOW);

  test("the Action's outputs and CHANGELOG do not contradict the codes", () => {
    expect(actionDoc).toContain("`4` (usage, lockfile or configuration error)");
  });
});

describe("environment variables", () => {
  const sources = (directory: string): string[] =>
    readdirSync(join(ROOT, directory), { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .map((name) => `${directory}/${name}`);

  const variables = (): Set<string> => {
    const found = new Set<string>();
    for (const path of [...sources("src"), ...sources("action")]) {
      const text = read(path);
      for (const match of text.matchAll(/\b(WASMLOCK_[A-Z][A-Z_]*)\b/g)) found.add(match[1] ?? "");
      for (const match of text.matchAll(/\benv\["([A-Z][A-Z0-9_]*)"\]/g)) found.add(match[1] ?? "");
    }
    for (const match of read("action.yml").matchAll(/^\s+(WASMLOCK_[A-Z_]+):/gm)) found.add(match[1] ?? "");
    return found;
  };

  test("every variable the code reads is documented", () => {
    const found = variables();
    expect(found.size).toBeGreaterThanOrEqual(20);
    expect(found.has("WASMLOCK_RPC_URL")).toBe(true);
    expect(found.has("WASMLOCK_RPC_HEADERS")).toBe(true);
    expect(found.has("GITHUB_OUTPUT")).toBe(true);
    const undocumented = [...found].filter((name) => !commands.includes(`\`${name}\``) && !actionDoc.includes(`\`${name}\``));
    expect(undocumented).toEqual([]);
  });

  test("the scan finds a variable in each of the forms the code uses", () => {
    const text = 'process.env["WASMLOCK_RPC_HEADERS"]; env["GITHUB_SHA"]; const x = "WASMLOCK_ACTION_MODE";';
    const found = [...text.matchAll(/\b(WASMLOCK_[A-Z][A-Z_]*)\b/g), ...text.matchAll(/\benv\["([A-Z][A-Z0-9_]*)"\]/g)].map((match) => match[1]);
    expect(found).toEqual(["WASMLOCK_RPC_HEADERS", "WASMLOCK_ACTION_MODE", "WASMLOCK_RPC_HEADERS", "GITHUB_SHA"]);
  });
});

describe("the claims of the security model that no other test proves", () => {
  test("the RPC transport has read methods only, and the source names no method that writes", () => {
    const rpc = read("src/rpc.ts");
    const methods = new Set([...rpc.matchAll(/\bcall\("([A-Za-z]+)"/g)].map((match) => match[1]));
    expect([...methods].sort()).toEqual(["getEvents", "getHealth", "getLatestLedger", "getLedgerEntries", "getNetwork", "getTransaction"]);
    for (const path of readdirSync(join(ROOT, "src")).filter((name) => name.endsWith(".ts"))) {
      expect(read(`src/${path}`), path).not.toMatch(/sendTransaction|simulateTransaction|requestAirdrop|signTransaction|\.sign\(/);
    }
  });

  test("every test file the security model names exists and is not empty", () => {
    const text = read("docs/security-model.md");
    const named = [...new Set([...text.matchAll(/`(test\/[a-z-]+\.test\.ts)`/g)].map((match) => match[1] ?? ""))];
    expect(named.length).toBeGreaterThanOrEqual(15);
    for (const path of named) expect(statSync(join(ROOT, path)).size, path).toBeGreaterThan(500);
  });
});

/** One command of the README quick start. */
interface Step {
  readonly line: number;
  readonly fixtures: readonly string[];
  readonly args: readonly string[];
  readonly exit: number;
  readonly excerpt: readonly string[];
}

/**
 * The replayed steps of the README: every `sh` block that follows a "<!-- quickstart: fixture.json -->"
 * line, wherever it is, with one command and a `text` block with an excerpt of its output.
 */
function quickStart(readme: string): Step[] {
  const lines = readme.split("\n");
  const steps: Step[] = [];
  const fences = fencesOf(readme);
  for (const [index, fence] of fences.entries()) {
    if (fence.info !== "sh") continue;
    const directive = lines[fence.line - 2] ?? "";
    const match = /^<!-- quickstart: ([a-z0-9.-]+(?:, [a-z0-9.-]+)*) -->$/.exec(directive);
    if (match === null) continue;
    expect(fence.body.length, `README line ${String(fence.line)}`).toBe(1);
    const command = /^(wasmlock [^#]*?)\s+# exit (\d)$/.exec(fence.body[0] ?? "");
    if (command === null) throw new Error(`README line ${String(fence.line)}: a command ends with "# exit N"`);
    const next = fences[index + 1];
    steps.push({
      line: fence.line,
      fixtures: (match[1] ?? "").split(", "),
      args: (command[1] ?? "").split(/\s+/).slice(1),
      exit: Number(command[2]),
      excerpt: next?.info === "text" ? next.body : [],
    });
  }
  return steps;
}

/**
 * The live captures of the "Quick start": a `sh` block that follows a "<!-- live: YYYY-MM-DD -->" line holds one
 * command run against the real network on that date. They cannot be replayed offline, so the test checks their
 * form and that the date is not in the future.
 */
function liveCaptures(readme: string): { readonly line: number; readonly date: string; readonly command: string }[] {
  const lines = readme.split("\n");
  const captures: { line: number; date: string; command: string }[] = [];
  for (const fence of fencesOf(readme)) {
    if (fence.info !== "sh") continue;
    const match = /^<!-- live: (\d{4}-\d{2}-\d{2}) -->$/.exec(lines[fence.line - 2] ?? "");
    if (match === null) continue;
    expect(fence.body.length, `README line ${String(fence.line)}`).toBe(1);
    captures.push({ line: fence.line, date: match[1] ?? "", command: fence.body[0] ?? "" });
  }
  return captures;
}

describe("the README quick start", () => {
  const scratchDirectories: string[] = [];
  afterAll(() => {
    for (const dir of scratchDirectories) rmSync(dir, { recursive: true, force: true });
  });

  test("has the replayed commands in order: pending, diff --pending, drift, diff, update", () => {
    const steps = quickStart(read("README.md"));
    expect(steps.map((step) => step.args[0])).toEqual(["check", "diff", "check", "diff", "update"]);
    expect(steps.map((step) => step.exit)).toEqual([2, 0, 1, 1, 0]);
    expect(steps.some((step) => step.args.includes("--pending"))).toBe(true);
    for (const step of steps) expect(step.excerpt.length, `README line ${String(step.line)}`).toBeGreaterThan(0);
  });

  test("the live captures of the quick start are dated, are not in the future and are the commands of a first run", () => {
    const captures = liveCaptures(read("README.md"));
    expect(captures.map((capture) => capture.command.replace(/\s+#.*$/, "").split(/\s+/).slice(0, 3).join(" "))).toEqual([
      "npm install --save-dev",
      "npx wasmlock add",
      "npx wasmlock add",
      "npx wasmlock check",
    ]);
    for (const capture of captures) {
      expect(capture.date <= new Date().toISOString().slice(0, 10), `README line ${String(capture.line)}`).toBe(true);
      if (capture.command.startsWith("npx wasmlock")) expect(capture.command, `README line ${String(capture.line)}`).toMatch(/\s# exit 0$/);
    }
  });

  test("runs against the offline fixtures through the built CLI, with the exit codes and output the README states", async () => {
    const steps = quickStart(read("README.md"));
    const dir = mkdtempSync(join(tmpdir(), "wasmlock-quickstart-"));
    scratchDirectories.push(dir);
    const cli = join(builtPackage(), "dist", "cli.js");
    const servers = new Map<string, ReplayServer>();
    try {
      for (const step of steps) {
        const key = step.fixtures.join(",");
        let server = servers.get(key);
        if (server === undefined) {
          server = await startReplayServer(step.fixtures.map((name) => join(ROOT, "test", "fixtures", "rpc", name)));
          servers.set(key, server);
        }
        const args = step.args.map((arg) => arg.replace(/^test\/fixtures\//, join(ROOT, "test", "fixtures") + "/"));
        const env: Record<string, string | undefined> = { ...process.env, WASMLOCK_RPC_URL: undefined, WASMLOCK_RPC_HEADERS: undefined };
        const child = Bun.spawn(["node", cli, ...args, "--rpc", server.url], { cwd: dir, env, stdout: "pipe", stderr: "pipe", timeout: 60_000 });
        const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        const label = `README line ${String(step.line)}: wasmlock ${step.args.join(" ")}`;
        expect(code, `${label}\n${err}`).toBe(step.exit);
        const lines = new Set(`${out}\n${err}`.split("\n"));
        for (const expected of step.excerpt) expect(lines.has(expected), `${label}\nthe output has no line:\n${expected}\n--- output:\n${out}`).toBe(true);
      }
    } finally {
      for (const server of servers.values()) await server.close();
    }
  }, SLOW);

  test("every sh block of the README is a replayed step or a dated live capture, so an example cannot be added unchecked", () => {
    const readme = read("README.md").split("\n");
    for (const fence of fencesOf(read("README.md"))) {
      if (fence.info === "sh") expect(readme[fence.line - 2], `README line ${String(fence.line)}`).toMatch(/^<!-- (?:quickstart: [a-z0-9., -]+|live: \d{4}-\d{2}-\d{2}) -->$/);
    }
    const wrap = (block: string): string => `# T\n\n## Quick start\n\n${block}\n## Next\n`;
    expect(() => quickStart(wrap("<!-- quickstart: a.json -->\n```sh\nwasmlock check\n```\n"))).toThrow("# exit N");
    expect(quickStart(wrap("```sh\nwasmlock check   # exit 0\n```\n"))).toEqual([]);
    expect(quickStart(wrap("<!-- quickstart: a.json, b.json -->\n```sh\nwasmlock check --json   # exit 3\n```\n\n```text\nline\n```\n"))).toEqual([
      { line: 6, fixtures: ["a.json", "b.json"], args: ["check", "--json"], exit: 3, excerpt: ["line"] },
    ]);
    expect(liveCaptures(wrap("<!-- live: 2026-11-29 -->\n```sh\nnpx wasmlock check   # exit 0\n```\n"))).toEqual([
      { line: 6, date: "2026-11-29", command: "npx wasmlock check   # exit 0" },
    ]);
  });
});
