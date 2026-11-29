import { readFileSync, statSync } from "node:fs";
import { ConfigError } from "./config.ts";
import { isContractAddress } from "./strkey.ts";
import { codePointLength, forTerminal } from "./untrusted.ts";

/** The most contracts one run takes, from the arguments and the file together. */
export const MAX_CONTRACTS = 1000;
/** The largest address file that is read, in bytes. */
export const MAX_FILE_BYTES = 256 * 1024;
/** The longest line of an address file, in bytes. */
export const MAX_LINE_BYTES = 512;
/** The longest label of a line, in code points. */
export const MAX_LABEL_LENGTH = 100;
/** The most characters of a rejected value that an error message echoes. */
const ECHO = 60;

/** A contract to pin, and where in the input it came from. */
export interface Target {
  readonly id: string;
  readonly label?: string;
  /** Where the address was written, for a message: `argument 2` or `--from line 7`. */
  readonly source: string;
}

export interface Targets {
  readonly targets: readonly Target[];
  /** One message per rejected value. Every value that is echoed in them is already inert text. */
  readonly problems: readonly string[];
}

/** Controls, format and invisible characters, other separators than a plain space, and unassigned or private code points. */
const UNSAFE_LABEL = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

const echo = (text: string): string => forTerminal(text, ECHO);

/**
 * Reads the text of an address file: one address per line, then, after whitespace, an optional
 * label. Blank lines and lines that start with `#` are ignored; a `#` inside a label is part of
 * it. The file is untrusted text: a label may not hold a control, format or invisible character,
 * and every value a message echoes is escaped and clipped. Every bad line is reported.
 * `source` of each target is `line N`, with the prefix the caller gives.
 */
export function parseAddressFile(text: string, prefix = ""): Targets {
  const targets: Target[] = [];
  const problems: string[] = [];
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = body.split(/\r?\n/);
  for (const [index, raw] of lines.entries()) {
    const where = `${prefix}line ${String(index + 1)}`;
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (Buffer.byteLength(raw, "utf8") > MAX_LINE_BYTES) {
      problems.push(`${where}: longer than ${String(MAX_LINE_BYTES)} bytes`);
      continue;
    }
    const match = /^(\S+)\s*(.*)$/su.exec(line);
    const address = match?.[1] ?? "";
    const label = (match?.[2] ?? "").trim();
    if (!isContractAddress(address)) {
      problems.push(`${where}: "${echo(address)}" is not a valid contract address`);
      continue;
    }
    if (label !== "" && UNSAFE_LABEL.test(label)) {
      problems.push(`${where}: the label of ${address} holds a control, format or invisible character`);
      continue;
    }
    if (codePointLength(label) > MAX_LABEL_LENGTH) {
      problems.push(`${where}: the label of ${address} is longer than ${String(MAX_LABEL_LENGTH)} characters`);
      continue;
    }
    targets.push({ id: address, ...(label !== "" && { label }), source: where });
  }
  return { targets, problems };
}

/**
 * The contracts of a run: the arguments first, then the file. A malformed address, a bad line, an
 * address listed twice (the message names both places) and more than {@link MAX_CONTRACTS}
 * contracts are problems; nothing stops at the first one.
 */
export function collectTargets(args: readonly string[], fileText: string | undefined): Targets {
  const problems: string[] = [];
  const all: Target[] = [];
  for (const [index, arg] of args.entries()) {
    const source = `argument ${String(index + 1)}`;
    if (isContractAddress(arg)) all.push({ id: arg, source });
    else problems.push(`${source}: "${echo(arg)}" is not a valid contract address`);
  }
  if (fileText !== undefined) {
    const parsed = parseAddressFile(fileText, "--from ");
    all.push(...parsed.targets);
    problems.push(...parsed.problems);
  }
  const seen = new Map<string, string>();
  const targets: Target[] = [];
  for (const target of all) {
    const first = seen.get(target.id);
    if (first !== undefined) {
      problems.push(`${target.source}: ${target.id} is listed twice (first at ${first})`);
      continue;
    }
    seen.set(target.id, target.source);
    targets.push(target);
  }
  if (targets.length > MAX_CONTRACTS) problems.push(`more than ${String(MAX_CONTRACTS)} contracts: split them over several runs`);
  return { targets: targets.slice(0, MAX_CONTRACTS), problems };
}

/**
 * Reads the address file. It must be a regular file of at most {@link MAX_FILE_BYTES} bytes and
 * valid UTF-8; the size is checked before it is read.
 */
export function readAddressFile(path: string): string {
  let size: number;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) throw new ConfigError(`--from ${echo(path)} is not a regular file`);
    size = stat.size;
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`--from ${echo(path)} cannot be read`);
  }
  if (size > MAX_FILE_BYTES) throw new ConfigError(`--from ${echo(path)} is ${String(size)} bytes, more than the ${String(MAX_FILE_BYTES)} a run reads`);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch {
    throw new ConfigError(`--from ${echo(path)} cannot be read`);
  }
  if (bytes.length > MAX_FILE_BYTES) throw new ConfigError(`--from ${echo(path)} is more than the ${String(MAX_FILE_BYTES)} bytes a run reads`);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ConfigError(`--from ${echo(path)} is not valid UTF-8 text`);
  }
}
