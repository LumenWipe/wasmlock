import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

/**
 * Builds the published package: one self-contained bundle with no runtime dependency.
 *
 * `bun build` bundles `src/cli.ts` to `dist/cli.js` and `src/index.ts` to `dist/index.js` as ESM for
 * Node.js, unminified and without source maps, with `@stellar/stellar-sdk` and everything it pulls in
 * inlined at the versions `bun.lock` fixes. `tsc` writes the type declarations. The notices of every
 * inlined package are written to `THIRD_PARTY_NOTICES.txt`.
 *
 * Which packages are in the bundle comes from the bundler's own metadata (`metafile`): every input
 * file it read, so a package is listed exactly when one of its files is in the output. The build
 * fails when such a package has a license outside `scripts/allowed-licenses.json` or has no license
 * text, so a new dependency forces a decision.
 */

export interface BuildPaths {
  /** The repository root: sources, `node_modules`, `scripts/allowed-licenses.json`. */
  readonly root: string;
  /** Where `cli.js`, `index.js` and the declarations go. Emptied first. */
  readonly dist: string;
  /** Where `THIRD_PARTY_NOTICES.txt` goes. */
  readonly notices: string;
}

export interface BundledPackage {
  readonly name: string;
  readonly version: string;
  readonly license: string;
  readonly texts: readonly { readonly file: string; readonly text: string }[];
}

interface Metafile {
  readonly inputs: Readonly<Record<string, unknown>>;
}

const NOTICES_FILE = "THIRD_PARTY_NOTICES.txt";
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)(?:\.[a-z]+)?$/i;
const MARKER = "node_modules/";

export function defaultPaths(): BuildPaths {
  const root = resolve(import.meta.dirname, "..");
  return { root, dist: join(root, "dist"), notices: join(root, NOTICES_FILE) };
}

/** The package name of every input of the bundle that lives in a `node_modules` directory. */
export function packageNames(inputs: readonly string[]): string[] {
  const names = new Set<string>();
  for (const input of inputs) {
    const at = input.lastIndexOf(MARKER);
    if (at === -1) continue;
    const [first, second] = input.slice(at + MARKER.length).split("/");
    if (first === undefined || first === "") continue;
    names.add(first.startsWith("@") ? `${first}/${second ?? ""}` : first);
  }
  return [...names].sort();
}

/** The directory of an inlined package: the last `node_modules` segment of an input, as Bun resolved it. */
function packageDirectory(root: string, inputs: readonly string[], name: string): string {
  const needle = `${MARKER}${name}/`;
  for (const input of inputs) {
    const at = input.lastIndexOf(needle);
    if (at !== -1) return join(root, input.slice(0, at + needle.length - 1));
  }
  throw new Error(`no input of the bundle belongs to ${name}`);
}

export function readPackage(directory: string, allowed: ReadonlySet<string>): BundledPackage {
  const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")) as { name?: unknown; version?: unknown; license?: unknown };
  const { name, version, license } = manifest;
  if (typeof name !== "string" || typeof version !== "string") throw new Error(`${directory} has no name or version`);
  if (typeof license !== "string" || !allowed.has(license)) {
    throw new Error(`${name}@${version} carries the license ${JSON.stringify(license)}, which is not in scripts/allowed-licenses.json`);
  }
  const texts = readdirSync(directory)
    .filter((file) => LICENSE_FILE.test(file))
    .sort()
    .map((file) => ({ file, text: readFileSync(join(directory, file), "utf8") }))
    .filter(({ text }) => text.trim() !== "");
  if (texts.length === 0) throw new Error(`${name}@${version} has no license text in its package`);
  return { name, version, license, texts };
}

export function renderNotices(packages: readonly BundledPackage[]): string {
  const parts = [
    "Third party notices\n\n" +
      "wasmlock is published as one bundle with no runtime dependencies. The bundle contains the code of\n" +
      "the packages below, each under its own license, at the exact versions that bun.lock fixes. This\n" +
      "file is produced by scripts/build.ts from the packages that ended up in the bundle.\n",
  ];
  for (const pkg of [...packages].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const head = `${"=".repeat(78)}\n${pkg.name} ${pkg.version}\nLicense: ${pkg.license}\n${"=".repeat(78)}\n`;
    const body = pkg.texts.map(({ file, text }) => `--- ${file} ---\n${text.replace(/\s+$/, "")}\n`).join("\n");
    parts.push(`${head}\n${body}`);
  }
  return parts.join("\n");
}

export async function build(paths: BuildPaths = defaultPaths()): Promise<{ readonly packages: readonly BundledPackage[] }> {
  const { root, dist, notices } = paths;
  const allowedFile = JSON.parse(readFileSync(join(root, "scripts", "allowed-licenses.json"), "utf8")) as { allowed: string[] };
  const allowed = new Set(allowedFile.allowed);

  rmSync(dist, { recursive: true, force: true });
  mkdirSync(dist, { recursive: true });

  const result = await Bun.build({
    entrypoints: [join(root, "src", "cli.ts"), join(root, "src", "index.ts")],
    outdir: dist,
    root: join(root, "src"),
    target: "node",
    format: "esm",
    minify: false,
    sourcemap: "none",
    metafile: true,
  } as Bun.BuildConfig);
  if (!result.success) throw new Error(`bun build failed:\n${result.logs.map(String).join("\n")}`);
  const metafile = (result as unknown as { metafile?: Metafile }).metafile;
  if (metafile === undefined) throw new Error("bun build returned no metafile, so the bundled packages cannot be listed");

  const inputs = Object.keys(metafile.inputs);
  const packages = packageNames(inputs).map((name) => readPackage(packageDirectory(root, inputs, name), allowed));
  writeFileSync(notices, renderNotices(packages));
  chmodSync(join(dist, "cli.js"), 0o755);

  execFileSync(join(root, "node_modules", ".bin", "tsc"), ["-p", join(root, "tsconfig.build.json"), "--emitDeclarationOnly", "--outDir", dist], { cwd: root, stdio: "pipe" });
  if (!existsSync(join(dist, "index.d.ts"))) throw new Error("tsc wrote no declarations");
  return { packages };
}

/** `bun scripts/build.ts` builds into the repository; `--out <dir>` builds `<dir>/dist` and `<dir>/THIRD_PARTY_NOTICES.txt` instead (the tests use it). */
export function pathsFromArguments(args: readonly string[]): BuildPaths {
  const base = defaultPaths();
  if (args.length === 0) return base;
  const [flag, out, ...rest] = args;
  if (flag !== "--out" || out === undefined || rest.length > 0) throw new Error("usage: bun scripts/build.ts [--out <directory>]");
  const dir = resolve(out);
  return { root: base.root, dist: join(dir, "dist"), notices: join(dir, NOTICES_FILE) };
}

if (import.meta.main) {
  const { packages } = await build(pathsFromArguments(process.argv.slice(2)));
  console.log(`built dist/cli.js and dist/index.js with ${String(packages.length)} inlined packages:`);
  for (const pkg of packages) console.log(`  ${pkg.name} ${pkg.version} ${pkg.license}`);
}
