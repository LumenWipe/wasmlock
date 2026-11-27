import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileAtomic, type FileOps } from "../src/atomic.ts";
import { failure } from "./support/failure.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "wasmlock-atomic-"));
  dirs.push(dir);
  return dir;
};

describe("writeFileAtomic", () => {
  test("writes the text and leaves no temporary file next to it", () => {
    const dir = tempDir();
    writeFileAtomic(join(dir, "wasmlock.json"), "new\n");
    expect(readFileSync(join(dir, "wasmlock.json"), "utf8")).toBe("new\n");
    expect(readdirSync(dir)).toEqual(["wasmlock.json"]);
  });

  test("replaces an existing file whole", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f"), "old content that is longer\n");
    writeFileAtomic(join(dir, "f"), "new\n");
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("new\n");
  });

  test("the text goes to a temporary file in the same directory and is renamed over the target", () => {
    const dir = tempDir();
    const steps: string[] = [];
    const ops: FileOps = {
      write: (path, text) => {
        steps.push(`write ${path.startsWith(`${dir}/`) ? "in dir" : "elsewhere"} ${path.endsWith(".tmp") ? "tmp" : "not tmp"} ${text}`);
        writeFileSync(path, text);
      },
      rename: (from, to) => {
        steps.push(`rename ${from.endsWith(".tmp") ? "tmp" : "not tmp"} ${to === join(dir, "f") ? "to target" : "elsewhere"}`);
        writeFileSync(to, readFileSync(from));
      },
      remove: (path) => {
        steps.push(`remove ${path.endsWith(".tmp") ? "tmp" : "not tmp"}`);
        rmSync(path, { force: true });
      },
    };
    writeFileAtomic(join(dir, "f"), "x", ops);
    expect(steps).toEqual(["write in dir tmp x", "rename tmp to target"]);
  });

  test("when the rename fails the target keeps its old content and the temporary file is removed", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f"), "old\n");
    const ops: FileOps = {
      write: (path, text) => {
        writeFileSync(path, text);
      },
      rename: () => {
        throw new Error("disk says no");
      },
      remove: (path) => {
        rmSync(path, { force: true });
      },
    };
    expect(() => {
      writeFileAtomic(join(dir, "f"), "new\n", ops);
    }).toThrow("disk says no");
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("old\n");
    expect(readdirSync(dir)).toEqual(["f"]);
  });

  test("when the write fails nothing is left behind and the target is untouched", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "f"), "old\n");
    const ops: FileOps = {
      write: (path) => {
        writeFileSync(path, "par");
        throw new Error("disk full");
      },
      rename: () => {
        throw new Error("must not rename a partial file");
      },
      remove: (path) => {
        rmSync(path, { force: true });
      },
    };
    expect(() => {
      writeFileAtomic(join(dir, "f"), "new\n", ops);
    }).toThrow("disk full");
    expect(readdirSync(dir)).toEqual(["f"]);
    expect(readFileSync(join(dir, "f"), "utf8")).toBe("old\n");
  });

  test("the real operations fail on a target that cannot be replaced, and clean up", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "blocker"), "file");
    expect(await failure(Promise.resolve().then(() => { writeFileAtomic(join(dir, "blocker", "child"), "x"); }))).toBeInstanceOf(Error);
    expect(readdirSync(dir)).toEqual(["blocker"]);
  });

  test("a failing cleanup does not hide the failure that came first", () => {
    const dir = tempDir();
    const ops: FileOps = {
      write: () => undefined,
      rename: () => {
        throw new Error("first failure");
      },
      remove: () => {
        throw new Error("second failure");
      },
    };
    expect(() => {
      writeFileAtomic(join(dir, "f"), "x", ops);
    }).toThrow("first failure");
  });
});
