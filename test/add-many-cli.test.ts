import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { hasRawControl } from "./support/inert.ts";
import { MAX_FILE_BYTES } from "../src/add-targets.ts";
import { parseLockfile } from "../src/lockfile.ts";
import { runCli, scratch } from "./support/cli.ts";
import { AGGREGATOR_HASH, AQUARIUS_ROUTER, ROUTER_HASH, SOROSWAP_AGGREGATOR, USDC_SAC } from "./support/fixtures.ts";
import { startReplayServer, type ReplayServer } from "./support/replay-server.ts";

const fixtures = (name: string): string => new URL(`./fixtures/${name}`, import.meta.url).pathname;
const GONE = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM";

let server: ReplayServer;
beforeAll(async () => {
  server = await startReplayServer([fixtures("rpc/mainnet.json"), fixtures("rpc/diff-upgrades.json")]);
});
afterAll(async () => {
  await server.close();
});

const rpc = (): string[] => ["--rpc", server.url];
const lockfileIn = (dir: string) => parseLockfile(readFileSync(join(dir, "wasmlock.json"), "utf8"));
const withFile = (dir: string, text: string): string => {
  const path = join(dir, "contracts.txt");
  writeFileSync(path, text);
  return path;
};

describe("wasmlock add with several contracts", () => {
  test("several addresses: one line each, a summary, one lockfile, exit 0", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(0);
      const lines = result.out.trimEnd().split("\n");
      expect(lines).toHaveLength(3);
      expect(lines[0]).toStartWith(`added ${AQUARIUS_ROUTER}: code hash ${ROUTER_HASH}, 78 functions`);
      expect(lines[1]).toStartWith(`added ${SOROSWAP_AGGREGATOR}: code hash ${AGGREGATOR_HASH}`);
      expect(lines[2]).toBe("2 contracts: 2 pinned, 0 replaced, 0 skipped, 0 failed; wrote wasmlock.json");
      expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
      expect(lockfileIn(dir).contracts.map((c) => c.id).sort()).toEqual([AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR].sort());
      expect((await runCli(["check", ...rpc()], dir)).code).toBe(0);
    } finally {
      dispose();
    }
  });

  test("a file with comments, blank lines, labels and CRLF, mixed with an argument", async () => {
    const { dir, dispose } = scratch();
    try {
      const file = withFile(dir, `# registry\r\n\r\n${AQUARIUS_ROUTER} aquarius router\r\n  # more\r\n${SOROSWAP_AGGREGATOR}\r\n`);
      const result = await runCli(["add", "--from", file, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`added ${AQUARIUS_ROUTER} (aquarius router): code hash`);
      expect(result.out).toContain(`added ${SOROSWAP_AGGREGATOR}: code hash`);
      const lockfile = lockfileIn(dir);
      expect(lockfile.contracts.find((c) => c.id === AQUARIUS_ROUTER)?.label).toBe("aquarius router");
      expect(lockfile.contracts.find((c) => c.id === SOROSWAP_AGGREGATOR)?.label).toBeUndefined();
    } finally {
      dispose();
    }
  });

  test("--uses, --pending and --no-snapshot apply to every contract", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--network", "mainnet", "--no-snapshot", "--pending", "aquarius-timelock", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(result.err).toContain("diff against this pin will report the pinned side unavailable");
      for (const entry of lockfileIn(dir).contracts) {
        expect(entry.interface.snapshot).toBeUndefined();
        expect(entry.pending).toEqual(["aquarius-timelock"]);
      }
      expect(result.out).toContain("digest only");
    } finally {
      dispose();
    }
  });

  test("a bad line is exit 4, every bad line is listed, and nothing is read or written", async () => {
    const { dir, dispose } = scratch();
    try {
      const file = withFile(dir, `${AQUARIUS_ROUTER}\nnot-an-address x\n${SOROSWAP_AGGREGATOR}\nCBAD y\n`);
      // The endpoint is dead: reaching it would be exit 3, so exit 4 shows no request was made.
      const result = await runCli(["add", "--from", file, "--network", "mainnet", "--rpc", "http://127.0.0.1:1", "--timeout", "500"], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("--from line 2");
      expect(result.err).toContain("--from line 4");
      expect(result.err).toContain("2 problem(s)");
      expect(readdirSync(dir)).toEqual(["contracts.txt"]);
    } finally {
      dispose();
    }
  });

  test("a bad address among arguments is exit 4 before any network call", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, "nope", "--network", "mainnet", "--rpc", "http://127.0.0.1:1", "--timeout", "500"], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("argument 2");
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });

  test("the same address twice is exit 4 and names both places", async () => {
    const { dir, dispose } = scratch();
    try {
      const file = withFile(dir, `${AQUARIUS_ROUTER}\n${SOROSWAP_AGGREGATOR}\n${AQUARIUS_ROUTER} again\n`);
      const result = await runCli(["add", "--from", file, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain(`--from line 3: ${AQUARIUS_ROUTER} is listed twice (first at --from line 1)`);
      expect(readdirSync(dir)).toEqual(["contracts.txt"]);
    } finally {
      dispose();
    }
  });

  test("--label with several addresses or a file is exit 4", async () => {
    const { dir, dispose } = scratch();
    try {
      const file = withFile(dir, `${AQUARIUS_ROUTER}\n`);
      expect((await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--label", "x", "--network", "mainnet", ...rpc()], dir)).code).toBe(4);
      const withFrom = await runCli(["add", "--from", file, "--label", "x", "--network", "mainnet", ...rpc()], dir);
      expect(withFrom.code).toBe(4);
      expect(withFrom.err).toContain("--label");
      expect(readdirSync(dir)).toEqual(["contracts.txt"]);
    } finally {
      dispose();
    }
  });

  test("an unreadable contract among good ones: exit 3, its reason on its line, the others are written", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, GONE, SOROSWAP_AGGREGATOR, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(3);
      const lines = result.out.trimEnd().split("\n");
      expect(lines[0]).toStartWith(`added ${AQUARIUS_ROUTER}`);
      expect(lines[1]).toContain(`failed ${GONE}:`);
      expect(lines[1]).toContain("does not exist on the ledger");
      expect(lines[2]).toStartWith(`added ${SOROSWAP_AGGREGATOR}`);
      expect(lines[3]).toBe("3 contracts: 2 pinned, 0 replaced, 0 skipped, 1 failed; wrote wasmlock.json");
      expect(lockfileIn(dir).contracts).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  test("--all-or-nothing: one failure and nothing is written, the lines still say what was read", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, GONE, "--all-or-nothing", "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(3);
      expect(result.out).toContain(`would add ${AQUARIUS_ROUTER}`);
      expect(result.out).toContain(`failed ${GONE}`);
      expect(result.out.trimEnd().split("\n").at(-1)).toBe("2 contracts: 1 pinned, 0 replaced, 0 skipped, 1 failed; nothing written (--all-or-nothing)");
      expect(readdirSync(dir)).toEqual([]);
      const ok = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--all-or-nothing", "--network", "mainnet", ...rpc()], dir);
      expect(ok.code).toBe(0);
      expect(lockfileIn(dir).contracts).toHaveLength(2);
    } finally {
      dispose();
    }
  });

  test("--dry-run writes nothing, not even a lockfile, and an existing one is left byte for byte", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--dry-run", "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(0);
      expect(result.out).toContain(`would add ${AQUARIUS_ROUTER}`);
      expect(result.out.trimEnd().split("\n").at(-1)).toBe("2 contracts: 2 pinned, 0 replaced, 0 skipped, 0 failed; dry run, nothing written");
      expect(readdirSync(dir)).toEqual([]);
      await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--network", "mainnet", ...rpc()], dir);
      const before = readFileSync(join(dir, "wasmlock.json"), "utf8");
      const again = await runCli(["add", AQUARIUS_ROUTER, GONE, "--force", "--dry-run", ...rpc()], dir);
      expect(again.code).toBe(3);
      expect(again.out).toContain(`would replace ${AQUARIUS_ROUTER}`);
      expect(readFileSync(join(dir, "wasmlock.json"), "utf8")).toBe(before);
      expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
    } finally {
      dispose();
    }
  });

  test("an existing id is skipped without --force (exit 3, the others written) and replaced with it", async () => {
    const { dir, dispose } = scratch();
    try {
      expect((await runCli(["add", AQUARIUS_ROUTER, "--network", "mainnet", "--label", "mine", ...rpc()], dir)).code).toBe(0);
      const skipped = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, ...rpc()], dir);
      expect(skipped.code).toBe(3);
      expect(skipped.out).toContain(`skipped ${AQUARIUS_ROUTER}: already in the lockfile, use --force`);
      expect(skipped.out).toContain(`added ${SOROSWAP_AGGREGATOR}`);
      expect(lockfileIn(dir).contracts.find((c) => c.id === AQUARIUS_ROUTER)?.label).toBe("mine");
      const forced = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--force", ...rpc()], dir);
      expect(forced.code).toBe(0);
      expect(forced.out).toContain(`replaced ${AQUARIUS_ROUTER}`);
      expect(forced.out).toContain("0 pinned, 2 replaced");
    } finally {
      dispose();
    }
  });

  test("a Stellar Asset Contract in the list is a failed line, not a stop", async () => {
    const { dir, dispose } = scratch();
    try {
      const result = await runCli(["add", USDC_SAC, AQUARIUS_ROUTER, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(3);
      expect(result.out).toContain(`failed ${USDC_SAC}: a Stellar Asset Contract has no Wasm code to pin`);
      expect(lockfileIn(dir).contracts.map((c) => c.id)).toEqual([AQUARIUS_ROUTER]);
    } finally {
      dispose();
    }
  });

  test("a label with terminal escapes is a bad line and nothing raw reaches the terminal", async () => {
    const { dir, dispose } = scratch();
    try {
      const file = withFile(dir, `${AQUARIUS_ROUTER} \u001b]0;pwned\u0007\u001b[2Jrouter\n`);
      const result = await runCli(["add", "--from", file, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("line 1");
      expect(hasRawControl(result.err + result.out)).toBe(false);
      expect(readdirSync(dir)).toEqual(["contracts.txt"]);
    } finally {
      dispose();
    }
  });

  test("a label with markdown is stored and shown as plain text, on one line, with no link or code fence made", async () => {
    const { dir, dispose } = scratch();
    try {
      const label = "[x](http://e.example) <img src=x> **b** `c` | d";
      const file = withFile(dir, `${AQUARIUS_ROUTER} ${label}\n${SOROSWAP_AGGREGATOR} plain\n`);
      const result = await runCli(["add", "--from", file, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(0);
      const line = result.out.split("\n").find((l) => l.includes(AQUARIUS_ROUTER)) ?? "";
      expect(line).toContain(`(${label}): code hash`);
      expect(result.out.trimEnd().split("\n")).toHaveLength(3);
      expect(lockfileIn(dir).contracts.find((c) => c.id === AQUARIUS_ROUTER)?.label).toBe(label);
    } finally {
      dispose();
    }
  });

  test("a file that is too large is exit 4 and is not read; a directory and a missing file too", async () => {
    const { dir, dispose } = scratch();
    try {
      const big = withFile(dir, `${AQUARIUS_ROUTER}\n${"# padding\n".repeat(Math.ceil(MAX_FILE_BYTES / 10) + 1)}`);
      const result = await runCli(["add", "--from", big, "--network", "mainnet", ...rpc()], dir);
      expect(result.code).toBe(4);
      expect(result.err).toContain("more than the");
      for (const path of [dir, join(dir, "missing.txt")]) {
        expect((await runCli(["add", "--from", path, "--network", "mainnet", ...rpc()], dir)).code).toBe(4);
      }
      writeFileSync(join(dir, "empty.txt"), "# nothing\n");
      const empty = await runCli(["add", "--from", join(dir, "empty.txt"), "--network", "mainnet", ...rpc()], dir);
      expect(empty.code).toBe(4);
      expect(empty.err).toContain("lists no contract address");
      writeFileSync(join(dir, "binary.txt"), Buffer.from([0xff, 0xfe, 0x41]));
      expect((await runCli(["add", "--from", join(dir, "binary.txt"), "--network", "mainnet", ...rpc()], dir)).code).toBe(4);
      expect(readdirSync(dir).sort()).toEqual(["binary.txt", "contracts.txt", "empty.txt"]);
    } finally {
      dispose();
    }
  });

  test("a new lockfile needs --network, and an unreachable endpoint fails every contract with exit 3", async () => {
    const { dir, dispose } = scratch();
    try {
      expect((await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, ...rpc()], dir)).code).toBe(4);
      const down = await runCli(["add", AQUARIUS_ROUTER, SOROSWAP_AGGREGATOR, "--network", "mainnet", "--rpc", "http://127.0.0.1:1", "--timeout", "500"], dir);
      expect(down.code).toBe(3);
      expect(down.out.match(/^failed /gm)).toHaveLength(2);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      dispose();
    }
  });
});
