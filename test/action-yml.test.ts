import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { OUTPUT_NAMES } from "../action/glue.ts";

const ROOT = new URL("../", import.meta.url).pathname;
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");

interface Step {
  readonly name?: string;
  readonly id?: string;
  readonly uses?: string;
  readonly run?: string;
  readonly shell?: string;
  readonly env?: Record<string, string>;
  readonly with?: Record<string, unknown>;
  readonly "working-directory"?: string;
}

interface Action {
  readonly name: string;
  readonly description: string;
  readonly branding: { readonly icon: string; readonly color: string };
  readonly inputs: Record<string, { readonly description: string; readonly required: boolean; readonly default: string }>;
  readonly outputs: Record<string, { readonly description: string; readonly value: string }>;
  readonly runs: { readonly using: string; readonly steps: readonly Step[] };
}

const action = Bun.YAML.parse(read("action.yml")) as Action;
const packageJson = JSON.parse(read("package.json")) as { version: string; files: string[] };

/** Every workflow-like file of the repository that can name an action. */
const WORKFLOWS: readonly string[] = [
  "action.yml",
  ".github/workflows/ci.yml",
  ...readdirSync(join(ROOT, "examples"))
    .filter((name) => name.endsWith(".yml"))
    .map((name) => `examples/${name}`),
];

// GitHub lists these colors for a Marketplace badge.
const BRANDING_COLORS = ["white", "black", "yellow", "blue", "green", "orange", "red", "purple", "gray-dark"];

describe("action.yml", () => {
  test("is a composite action with a name, a description and a badge", () => {
    expect(action.name).toBe("wasmlock");
    expect(action.description.length).toBeGreaterThan(20);
    expect(action.description.split(/[.!?] /)).toHaveLength(1);
    expect(action.runs.using).toBe("composite");
    expect(action.branding.icon).toBe("lock");
    expect(BRANDING_COLORS).toContain(action.branding.color);
  });

  test("every input is optional and has a default, and the defaults are the documented ones", () => {
    for (const [name, input] of Object.entries(action.inputs)) {
      expect(input.required, name).toBe(false);
      expect(typeof input.default, name).toBe("string");
      expect(input.description.length, name).toBeGreaterThan(10);
    }
    expect(Object.fromEntries(Object.entries(action.inputs).map(([name, input]) => [name, input.default]))).toEqual({
      lockfile: "wasmlock.json",
      rules: "",
      rpc: "",
      "rpc-headers": "",
      "fail-on": "drift",
      version: packageJson.version,
      package: "",
      "working-directory": ".",
      mode: "check",
      token: "",
      "base-branch": "",
      "branch-prefix": "wasmlock/",
      labels: "",
      "pr-limit": "5",
      "pending-issues": "true",
      "api-url": "${{ github.api_url }}",
    });
  });

  test("the default of version is the version of package.json, an exact version", () => {
    expect(action.inputs["version"]?.default).toBe(packageJson.version);
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/);
  });

  test("no run script holds an expression: inputs reach a script only through env", () => {
    const runs = action.runs.steps.flatMap((step) => (step.run === undefined ? [] : [step.run]));
    expect(runs.length).toBeGreaterThanOrEqual(3);
    for (const script of runs) expect(script).not.toContain("${{");
    for (const file of WORKFLOWS.filter((name) => name !== "action.yml")) {
      const parsed = Bun.YAML.parse(read(file)) as { jobs: Record<string, { steps: Step[] }> };
      for (const job of Object.values(parsed.jobs)) {
        for (const step of job.steps) {
          // Test and CI scripts of this repository read the matrix and its own outputs only; none reads an input.
          if (step.run !== undefined) expect(step.run, file).not.toMatch(/\$\{\{\s*(inputs|github\.event|github\.head_ref)/);
        }
      }
    }
  });

  test("an expression appears only in env values, with: values and outputs, never in a script, a shell or a path", () => {
    for (const step of action.runs.steps) {
      expect(step.shell === undefined || step.shell === "bash").toBe(true);
      expect(step["working-directory"]).toBeUndefined();
      if (step.run !== undefined) expect(step.shell).toBe("bash");
    }
    const text = read("action.yml");
    for (const line of text.split("\n")) {
      if (!line.includes("${{")) continue;
      expect(line).toMatch(/^\s+(value|default|ACTION_PATH|WASMLOCK_[A-Z_]+|INPUT_[A-Z]+): \$\{\{ (inputs\.[a-z-]+|steps\.[a-z]+\.outputs\.[a-z-]+|github\.action_path|github\.api_url) \}\}$/);
    }
  });

  test("the headers input is masked before any step that could print it, and reaches only the step that runs the CLI", () => {
    const steps = action.runs.steps;
    const carrying = steps.flatMap((step, index) => (step.env !== undefined && "WASMLOCK_RPC_HEADERS" in step.env ? [index] : []));
    expect(carrying).toEqual([1, steps.length - 1]);
    expect(steps[1]?.run).toContain("mask.ts");
    for (const step of steps) {
      for (const [name, value] of Object.entries(step.env ?? {})) {
        if (value.includes("inputs.rpc-headers")) expect(name).toBe("WASMLOCK_RPC_HEADERS");
      }
    }
    // Nothing before the masking step receives the input.
    expect(steps[0]?.env).toBeUndefined();
  });

  test("the token is masked first and reaches only the step that masks it and the step that runs the glue, which never gives it to the CLI", () => {
    const steps = action.runs.steps;
    const carrying = steps.flatMap((step, index) => (step.env !== undefined && "WASMLOCK_ACTION_TOKEN" in step.env ? [index] : []));
    expect(carrying).toEqual([1, steps.length - 1]);
    expect(steps[1]?.run).toContain("mask.ts");
    for (const step of steps) {
      for (const [name, value] of Object.entries(step.env ?? {})) {
        if (value.includes("inputs.token")) expect(name).toBe("WASMLOCK_ACTION_TOKEN");
      }
    }
    // The text of the whole file: the token is named in these two places and no other.
    expect(read("action.yml").split("inputs.token").length - 1).toBe(2);
  });

  test("the propose inputs reach the glue through the environment, one variable each", () => {
    const run = action.runs.steps[action.runs.steps.length - 1]?.env ?? {};
    for (const input of ["mode", "token", "base-branch", "branch-prefix", "labels", "pr-limit", "pending-issues", "api-url"]) {
      expect(run[`WASMLOCK_ACTION_${input.toUpperCase().replaceAll("-", "_")}`], input).toBe(`\${{ inputs.${input} }}`);
    }
  });

  test("no workflow, example or action uses pull_request_target", () => {
    for (const file of WORKFLOWS) expect(read(file), file).not.toContain("pull_request_target");
  });

  test("the glue never runs git: it runs the CLI with the node of the runner and talks to the API", () => {
    for (const file of readdirSync(join(ROOT, "action"))) {
      const text = read(`action/${file}`);
      expect(text, file).not.toMatch(/["'`]git["'`]|git push|\.git\/config|execSync|execFile|shell: true/);
    }
    expect(read("action/run.ts").match(/runCommand\(/g)).toHaveLength(2);
    expect(read("action/run.ts").match(/runCommand\(process\.execPath/g)).toHaveLength(2);
    expect(read("action/propose.ts")).not.toContain("child_process");
  });

  test("the example of the propose mode asks for exactly the three permissions and never persists credentials", () => {
    const example = Bun.YAML.parse(read("examples/propose.yml")) as { permissions: Record<string, string>; jobs: Record<string, { steps: (Step & { with?: Record<string, unknown> })[] }> };
    expect(example.permissions).toEqual({ contents: "write", "pull-requests": "write", issues: "write" });
    const steps = Object.values(example.jobs).flatMap((job) => job.steps);
    expect(steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with?.["persist-credentials"]).toBe(false);
    const ours = steps.find((step) => step.uses?.startsWith("LumenWipe/wasmlock@"));
    expect(ours?.with).toMatchObject({ mode: "propose", "fail-on": "incomplete", token: "${{ secrets.WASMLOCK_TOKEN }}" });
    expect(ours?.uses).toMatch(/@0{40}$/);
    expect(read("examples/propose.yml")).toContain("concurrency:");
  });

  test("every uses is pinned to a full commit SHA with a version comment", () => {
    for (const file of WORKFLOWS) {
      const lines = read(file).split("\n").filter((line) => /^\s*(- )?uses:/.test(line));
      for (const line of lines) {
        if (/uses: \.\/?\s*$/.test(line) || /uses: \.\/\S*\s*(#.*)?$/.test(line)) continue;
        expect(line, file).toMatch(/uses: [\w.-]+\/[\w./-]+@[0-9a-f]{40} # v\d+(\.\d+)*$/);
      }
    }
    const used = action.runs.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses]));
    expect(used).toHaveLength(1);
  });

  test("the install is by exact version, with scripts off, into the runner temp directory", () => {
    const install = action.runs.steps.find((step) => step.id === "install");
    const script = install?.run ?? "";
    expect(script).toContain("npm install --prefix");
    expect(script).toContain("--ignore-scripts");
    expect(script).toContain('"$RUNNER_TEMP/');
    expect(script).toContain("wasmlock@$INPUT_VERSION");
    expect(script).toMatch(/\^\[0-9\]\+\\\.\[0-9\]\+\\\.\[0-9\]\+/);
    expect(script).not.toMatch(/@latest|@\^|@~/);
  });

  test("setup-node runs Node 22", () => {
    const [first] = action.runs.steps;
    expect(first?.uses).toStartWith("actions/setup-node@");
    expect(String(first?.with?.["node-version"])).toBe("22");
  });

  test("every output the glue writes is declared and every declared output is written", () => {
    expect(Object.keys(action.outputs).sort()).toEqual([...OUTPUT_NAMES].sort());
    for (const [name, output] of Object.entries(action.outputs)) {
      expect(output.value).toBe(`\${{ steps.run.outputs.${name} }}`);
    }
    expect(action.runs.steps.some((step) => step.id === "run")).toBe(true);
  });

  test("the inputs and outputs the README names exist, and every one is documented", () => {
    const readme = read("README.md");
    const section = readme.slice(readme.indexOf("\n## Action"));
    const inputs = documented(section, "Inputs");
    const outputs = documented(section, "Outputs");
    expect(inputs.sort()).toEqual(Object.keys(action.inputs).sort());
    expect(outputs.sort()).toEqual(Object.keys(action.outputs).sort());
  });

  test("the published package does not ship the action or the examples", () => {
    for (const entry of packageJson.files) expect(entry).not.toMatch(/action|examples/);
  });
});

/** The first column of the markdown table under a `### <title>` heading of the README. */
function documented(section: string, title: string): string[] {
  const start = section.indexOf(`### ${title}`);
  expect(start).toBeGreaterThan(-1);
  const rest = section.slice(start + title.length + 4);
  const end = rest.indexOf("\n### ");
  const block = end === -1 ? rest : rest.slice(0, end);
  return block.split("\n").flatMap((line) => {
    const match = /^\| `([a-z-]+)` \|/.exec(line);
    return match?.[1] === undefined ? [] : [match[1]];
  });
}
