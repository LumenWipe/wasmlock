import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly if?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, unknown>;
}

interface Job {
  readonly needs?: string | readonly string[];
  readonly if?: string;
  readonly environment?: string | { readonly name: string };
  readonly permissions?: Record<string, string>;
  readonly steps: readonly Step[];
}

interface Workflow {
  readonly on: {
    readonly push?: { readonly tags?: readonly string[]; readonly branches?: readonly string[] };
    readonly workflow_dispatch?: { readonly inputs?: Record<string, { readonly type?: string; readonly default?: unknown }> };
    readonly [trigger: string]: unknown;
  };
  readonly permissions?: Record<string, string>;
  readonly concurrency?: { readonly group: string; readonly "cancel-in-progress": boolean };
  readonly jobs: Record<string, Job>;
}

const text = read(".github/workflows/release.yml");
const workflow = Bun.YAML.parse(text) as Workflow;
const jobs = Object.entries(workflow.jobs);
const stepsOf = (name: string): readonly Step[] => workflow.jobs[name]?.steps ?? [];
const scripts = (job: Job): string[] => job.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]));

/**
 * Evaluates the expressions this workflow uses in `if:`: `||`, `&&`, `!`, `==`, parentheses, string
 * literals, context names and `cancelled()`. Anything else throws, so a new form of condition cannot
 * slip past the tests that reason about which jobs run.
 */
function evaluate(expression: string, context: Readonly<Record<string, boolean | string>>): boolean | string {
  const source = expression.trim().replace(/^\$\{\{\s*/, "").replace(/\s*\}\}$/, "");
  const tokens = [...source.matchAll(/\s*(\|\||&&|==|!|\(|\)|'[^']*'|[A-Za-z_][\w.-]*)/g)].map((match) => match[1] ?? "");
  expect(tokens.join("").length).toBe(source.replaceAll(/\s+/g, "").length);
  let position = 0;
  const peek = (): string | undefined => tokens[position];
  const take = (): string => {
    const token = tokens[position];
    position += 1;
    if (token === undefined) throw new Error(`unexpected end of ${source}`);
    return token;
  };
  const truthy = (value: boolean | string): boolean => value !== false && value !== "" && value !== "false";
  const primary = (): boolean | string => {
    const token = take();
    if (token === "!") return !truthy(primary());
    if (token === "(") {
      const value = or();
      if (take() !== ")") throw new Error(`expected ) in ${source}`);
      return value;
    }
    if (token.startsWith("'")) return token.slice(1, -1);
    if (peek() === "(") {
      take();
      if (take() !== ")") throw new Error(`expected ) in ${source}`);
      if (token === "cancelled") return false;
      throw new Error(`unknown function ${token}`);
    }
    const value = context[token];
    if (value === undefined) throw new Error(`unknown name ${token} in ${source}`);
    return value;
  };
  const equality = (): boolean | string => {
    const left = primary();
    if (peek() !== "==") return left;
    take();
    return String(left) === String(primary());
  };
  const and = (): boolean | string => {
    let value = equality();
    while (peek() === "&&") {
      take();
      const right = equality();
      value = truthy(value) ? right : value;
    }
    return value;
  };
  const or = (): boolean | string => {
    let value = and();
    while (peek() === "||") {
      take();
      const right = and();
      value = truthy(value) ? value : right;
    }
    return value;
  };
  const result = or();
  expect(position).toBe(tokens.length);
  return result;
}

const truthy = (value: boolean | string): boolean => value !== false && value !== "" && value !== "false";

describe("the release workflow triggers", () => {
  test("runs on version tags, and by hand with a dry run that defaults to true", () => {
    expect(Object.keys(workflow.on).sort()).toEqual(["push", "workflow_dispatch"]);
    expect(workflow.on.push?.tags).toEqual(["v[0-9]+.[0-9]+.[0-9]+", "v[0-9]+.[0-9]+.[0-9]+-*"]);
    expect(workflow.on.push?.branches).toBeUndefined();
    const inputs = workflow.on.workflow_dispatch?.inputs ?? {};
    expect(inputs["dry-run"]?.type).toBe("boolean");
    expect(inputs["dry-run"]?.default).toBe(true);
    expect(inputs["ref"]?.type).toBe("string");
  });

  test("has the four jobs, in the order they depend on each other", () => {
    expect(Object.keys(workflow.jobs)).toEqual(["verify", "publish", "release", "verify-published"]);
    expect(workflow.jobs["publish"]?.needs).toBe("verify");
    expect(workflow.jobs["release"]?.needs).toEqual(["verify", "publish"]);
    expect(workflow.jobs["verify-published"]?.needs).toEqual(["verify", "publish", "release"]);
  });

  test("two releases cannot interleave, and a running one is never cancelled", () => {
    expect(workflow.concurrency?.group).toBe("release");
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
  });
});

describe("permissions", () => {
  test("the workflow grants nothing by default and every job states its own", () => {
    expect(workflow.permissions).toEqual({});
    for (const [name, job] of jobs) expect(job.permissions, name).toBeDefined();
  });

  test("only the publish job has id-token: write, and it has nothing else but read", () => {
    for (const [name, job] of jobs) {
      const writes = Object.entries(job.permissions ?? {}).filter(([, level]) => level === "write");
      if (name === "publish") expect(job.permissions).toEqual({ contents: "read", "id-token": "write" });
      else expect(writes.map(([scope]) => scope), name).not.toContain("id-token");
    }
    expect(text.split("id-token").length - 1).toBe(1);
  });

  test("only the release job has contents: write", () => {
    for (const [name, job] of jobs) {
      if (name === "release") expect(job.permissions).toEqual({ contents: "write" });
      else expect(job.permissions?.["contents"], name).toBe("read");
    }
    expect(text.split("contents: write").length - 1).toBe(1);
  });

  test("the publish job runs in the npm environment, so a maintainer can require a review", () => {
    const environment = workflow.jobs["publish"]?.environment;
    expect(typeof environment === "string" ? environment : environment?.name).toBe("npm");
    for (const [name, job] of jobs) if (name !== "publish") expect(job.environment, name).toBeUndefined();
  });
});

describe("npm publish", () => {
  const publishLines = (job: Job): string[] => scripts(job).flatMap((script) => script.split("\n").filter((line) => /\bnpm publish\b/.test(line)));

  test("only the publish job publishes, and verify only runs a dry run", () => {
    for (const [name, job] of jobs) {
      if (name === "publish" || name === "verify") expect(publishLines(job).length, name).toBeGreaterThan(0);
      else expect(publishLines(job), name).toEqual([]);
    }
    for (const line of publishLines(workflow.jobs["verify"] as Job)) expect(line).toContain("--dry-run");
    for (const line of publishLines(workflow.jobs["publish"] as Job)) expect(line).not.toContain("--dry-run");
  });

  test("a real publish has --provenance and publishes the tarball, not the directory", () => {
    const publish = workflow.jobs["publish"] as Job;
    const lines = publishLines(publish);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\s*npm publish "\$TARBALL" --provenance --access public\s*$/);
    const step = publish.steps.find((s) => s.run?.includes("npm publish"));
    expect(step?.env?.["TARBALL"]).toBe("${{ runner.temp }}/release/${{ needs.verify.outputs.tarball }}");
    expect(lines[0]).not.toMatch(/npm publish\s+(\.|\$GITHUB_WORKSPACE|"\$GITHUB_WORKSPACE")/);
    expect(workflow.jobs["verify"]?.steps.find((s) => s.run?.includes("--dry-run"))?.env?.["TARBALL"]).toContain("steps.pack.outputs.tarball");
  });

  test("the dry run is a step of verify that only a dispatched dry run reaches", () => {
    const step = stepsOf("verify").find((s) => s.run?.includes("npm publish"));
    expect(step?.if).toBeDefined();
    for (const [event, dry, expected] of [
      ["push", "", false],
      ["workflow_dispatch", false, false],
      ["workflow_dispatch", true, true],
    ] as const) {
      expect(truthy(evaluate(step?.if ?? "", { "github.event_name": event, "inputs.dry-run": dry }))).toBe(expected);
    }
  });

  test("uses npm trusted publishing: no npm token anywhere", () => {
    expect(text).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|NPM_CONFIG|_authToken|npm_[A-Za-z0-9]{20}/i);
    expect(text).not.toMatch(/\bsecrets\./);
    expect(text).not.toContain("registry-url");
    for (const [, job] of jobs) {
      for (const step of job.steps) for (const name of Object.keys(step.env ?? {})) expect(name).not.toMatch(/^(NODE_AUTH_TOKEN|NPM_.*)$/);
    }
    // The one token in the workflow is the repository's own, and only the release job has it.
    expect(text.split("github.token").length - 1).toBe(2);
  });

  test("a Node that ships npm 11.5.1 or later is pinned exactly, and the job checks the npm it got", () => {
    const publish = workflow.jobs["publish"] as Job;
    const setup = publish.steps.find((s) => s.uses?.startsWith("actions/setup-node@"));
    expect(String(setup?.with?.["node-version"])).toMatch(/^2[4-9]\.\d+\.\d+$|^[3-9]\d\.\d+\.\d+$/);
    expect(scripts(publish).some((script) => script.includes("11.5.1") && script.includes("npm --version"))).toBe(true);
  });

  test("the publish job does not check out the source and checks the tarball digest first", () => {
    const publish = workflow.jobs["publish"] as Job;
    expect(publish.steps.some((s) => s.uses?.startsWith("actions/checkout@"))).toBe(false);
    expect(publish.steps.some((s) => s.uses?.startsWith("actions/download-artifact@"))).toBe(true);
    const order = publish.steps.map((s) => s.run ?? s.uses ?? "");
    const digest = order.findIndex((entry) => entry.includes("sha256sum -c"));
    const upload = order.findIndex((entry) => entry.includes("npm publish"));
    expect(digest).toBeGreaterThan(-1);
    expect(digest).toBeLessThan(upload);
    expect(publish.steps.find((s) => s.run?.includes("sha256sum -c"))?.env?.["EXPECTED_SHA256"]).toBe("${{ needs.verify.outputs.sha256 }}");
  });
});

describe("what runs when", () => {
  const publishIf = workflow.jobs["publish"]?.if ?? "";
  const verifyPublishedIf = workflow.jobs["verify-published"]?.if ?? "";

  test("publish runs on a tag push and on a dispatch with dry-run false, never on a dry run", () => {
    const runs = (event: string, dry: boolean | string): boolean => truthy(evaluate(publishIf, { "github.event_name": event, "inputs.dry-run": dry }));
    expect(runs("push", "")).toBe(true);
    expect(runs("workflow_dispatch", false)).toBe(true);
    expect(runs("workflow_dispatch", true)).toBe(false);
    expect(runs("workflow_dispatch", "true")).toBe(false);
  });

  test("in a dry run nothing after verify runs: publish is skipped, release needs it, and the check of the published package needs its success", () => {
    expect(workflow.jobs["release"]?.if).toBeUndefined();
    const checks = (result: string): boolean => truthy(evaluate(verifyPublishedIf, { "needs.publish.result": result }));
    expect(checks("skipped")).toBe(false);
    expect(checks("failure")).toBe(false);
    expect(checks("success")).toBe(true);
  });

  test("the check of the published package runs even when the release job failed, and says the package was published", () => {
    const job = workflow.jobs["verify-published"] as Job;
    expect(job.needs).toContain("release");
    expect(truthy(evaluate(verifyPublishedIf, { "needs.publish.result": "success" }))).toBe(true);
    expect(job.steps[0]?.run).toContain("WAS PUBLISHED");
    const last = job.steps[job.steps.length - 1];
    expect(last?.if).toContain("failure()");
    expect(last?.run).toContain("IS PUBLISHED");
  });

  test("no step outside publish can reach npm publish without --dry-run", () => {
    for (const [name, job] of jobs) {
      for (const step of job.steps) {
        if (name !== "publish" && step.run !== undefined) {
          for (const line of step.run.split("\n")) if (/\bnpm publish\b/.test(line)) expect(line).toContain("--dry-run");
        }
      }
    }
  });
});

describe("the verify job", () => {
  const steps = stepsOf("verify");
  const index = (needle: string): number => steps.findIndex((s) => (s.run ?? s.uses ?? "").includes(needle));

  test("checks out without persisting credentials and pins Bun like ci.yml", () => {
    const checkout = steps.find((s) => s.uses?.startsWith("actions/checkout@"));
    expect(checkout?.with?.["persist-credentials"]).toBe(false);
    const bun = steps.find((s) => s.uses?.startsWith("oven-sh/setup-bun@"));
    const ci = Bun.YAML.parse(read(".github/workflows/ci.yml")) as { jobs: Record<string, Job> };
    const ciBun = ci.jobs["verify"]?.steps.find((s) => s.uses?.startsWith("oven-sh/setup-bun@"));
    expect(bun?.uses).toBe(ciBun?.uses ?? "missing");
    expect(bun?.with?.["bun-version"]).toBe(ciBun?.with?.["bun-version"] ?? "missing");
  });

  test("installs from the lockfile, verifies, checks the release, builds twice, packs and uploads, in that order", () => {
    const order = ["bun install --frozen-lockfile", "bun run verify", "scripts/check-release.ts", "diff -r", "npm pack", "npm publish", "actions/upload-artifact@"].map(index);
    expect(order.every((position) => position > -1)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  test("the second build is compared byte for byte, including the notices", () => {
    const script = steps.find((s) => s.run?.includes("diff -r"))?.run ?? "";
    expect(script.match(/bun run build/g)).toHaveLength(2);
    expect(script).toContain("cmp ");
    expect(script).toContain("THIRD_PARTY_NOTICES.txt");
  });

  test("records the sha256 and the integrity of the tarball, and keeps the artifact for a few days", () => {
    const pack = steps.find((s) => s.id === "pack");
    expect(pack?.run).toContain("sha256sum");
    expect(pack?.run).toContain("sha512-");
    expect(pack?.run).toContain("SHA256SUMS");
    const upload = steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"));
    const days = Number(upload?.with?.["retention-days"]);
    expect(days).toBeGreaterThanOrEqual(1);
    expect(days).toBeLessThanOrEqual(7);
  });

  test("the check passes the pushed commit, so a tag that moved is caught, and allows an untagged dry run only", () => {
    const script = steps.find((s) => s.run?.includes("check-release.ts"))?.run ?? "";
    expect(script).toContain("--expect-sha");
    expect(script).toMatch(/DRY_RUN" = true \]; then args\+=\(--allow-untagged\)/);
  });
});

describe("the release job", () => {
  const steps = stepsOf("release");
  const script = steps.map((s) => s.run ?? "").join("\n");

  test("takes the notes from the changelog and attaches the tarball, SHA256SUMS and the notices", () => {
    expect(script).toContain("scripts/release-notes.ts");
    expect(script).toContain("gh release create");
    expect(script).toContain("--notes-file");
    expect(script).toContain("--verify-tag");
    expect(script).toContain('"$DIR/$TARBALL_NAME"');
    expect(script).toContain('"$DIR/SHA256SUMS"');
    expect(script).toContain('"$DIR/THIRD_PARTY_NOTICES.txt"');
  });

  test("moves a lightweight major tag, only for a release that is not a pre-release", () => {
    const step = steps.find((s) => s.name?.includes("major tag"));
    expect(step?.run).toContain("git/refs/tags/");
    expect(step?.run).toContain('"v${VERSION%%.*}"');
    expect(step?.run).toContain('*-*');
    expect(text).toContain("A convenience, not the recommended way to consume the Action: a full commit SHA is.");
  });
});

describe("every script and every action", () => {
  test("no run script holds an expression: inputs and refs reach scripts through env", () => {
    for (const [name, job] of jobs) {
      for (const script of scripts(job)) expect(script, name).not.toContain("${{");
    }
    expect(text).not.toMatch(/\brun:.*\$\{\{/);
  });

  test("every uses is pinned to a full commit SHA with a version comment", () => {
    const lines = text.split("\n").filter((line) => /^\s*(- )?uses:/.test(line));
    expect(lines.length).toBeGreaterThanOrEqual(8);
    for (const line of lines) expect(line).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
  });

  test("the SHAs that ci.yml already uses are the same here", () => {
    const ci = read(".github/workflows/ci.yml");
    for (const name of ["actions/checkout", "oven-sh/setup-bun", "actions/setup-node"]) {
      const sha = (source: string): Set<string> => new Set([...source.matchAll(new RegExp(`uses: ${name}@([0-9a-f]{40}) # (v[\\d.]+)`, "g"))].map((m) => `${m[1] ?? ""} ${m[2] ?? ""}`));
      for (const entry of sha(text)) expect(sha(ci).has(entry), `${name} ${entry}`).toBe(true);
    }
  });

  test("every checkout drops the credentials, and no step uses pull_request_target", () => {
    for (const [name, job] of jobs) {
      for (const step of job.steps.filter((s) => s.uses?.startsWith("actions/checkout@"))) expect(step.with?.["persist-credentials"], name).toBe(false);
    }
    expect(text).not.toContain("pull_request_target");
  });

  test("setup-bun does not cache in a workflow that publishes", () => {
    for (const [, job] of jobs) for (const step of job.steps.filter((s) => s.uses?.startsWith("oven-sh/setup-bun@"))) expect(step.with?.["no-cache"]).toBe(true);
    for (const [, job] of jobs) for (const step of job.steps.filter((s) => s.uses?.startsWith("actions/setup-node@"))) expect(step.with?.["package-manager-cache"]).toBe(false);
  });
});

describe("package.json", () => {
  const manifest = JSON.parse(read("package.json")) as { files: string[]; publishConfig?: Record<string, unknown>; version: string };

  test("publishes publicly with provenance", () => {
    expect(manifest.publishConfig).toEqual({ access: "public", provenance: true });
  });

  test("the files allowlist holds exactly the built package", () => {
    expect([...manifest.files].sort()).toEqual(["LICENSE", "README.md", "THIRD_PARTY_NOTICES.txt", "dist", "schema"]);
  });
});

describe("evaluate", () => {
  test("reads the forms the workflow uses", () => {
    expect(truthy(evaluate("${{ a == 'x' && !b }}", { a: "x", b: false }))).toBe(true);
    expect(truthy(evaluate("a || (b && c)", { a: false, b: true, c: false }))).toBe(false);
    expect(truthy(evaluate("!cancelled() && a == 'success'", { a: "success" }))).toBe(true);
    expect(() => evaluate("unknown", {})).toThrow();
  });
});
