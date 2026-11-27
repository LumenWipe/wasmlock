import { randomBytes } from "node:crypto";
import { closeSync, fsyncSync, openSync, renameSync, rmSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** The file operations an atomic write is made of. Injected by tests to make one of them fail. */
export interface FileOps {
  write(path: string, text: string): void;
  rename(from: string, to: string): void;
  remove(path: string): void;
}

const realOps: FileOps = {
  write(path, text) {
    const fd = openSync(path, "wx", 0o644);
    try {
      writeSync(fd, text);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  },
  rename: renameSync,
  remove(path) {
    rmSync(path, { force: true });
  },
};

/**
 * Writes a file so that a reader sees the old content or the new content, never a part: the text
 * goes to a temporary file in the same directory (same filesystem), which is then renamed over the
 * target. When anything fails the temporary file is removed and the target is untouched.
 */
export function writeFileAtomic(path: string, text: string, ops: FileOps = realOps): void {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    ops.write(temp, text);
    ops.rename(temp, path);
  } catch (error) {
    try {
      ops.remove(temp);
    } catch {
      // The failure to report is the one that came first.
    }
    throw error;
  }
}
