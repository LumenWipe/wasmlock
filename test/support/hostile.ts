/**
 * The corpus of hostile strings and a small CommonMark code span scanner, for the tests of
 * `src/untrusted.ts`. Every special character is built from a code point, so this source holds no
 * control, invisible or bidirectional character itself.
 */

const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);
const ESC = cp(0x1b);

export interface Hostile {
  readonly name: string;
  readonly text: string;
  /** A fragment that must never appear outside a code span (markdown) or at all (terminal), when it is plain text. */
  readonly token?: string;
}

const ticks = (count: number): string => "`".repeat(count);

function backtickRuns(): Hostile[] {
  const out: Hostile[] = [];
  for (let n = 1; n <= 8; n++) {
    out.push({ name: `${String(n)} backticks at the start`, text: `${ticks(n)}start @everyone` });
    out.push({ name: `${String(n)} backticks in the middle`, text: `a ${ticks(n)} @org/team ${ticks(n)} b` });
    out.push({ name: `${String(n)} backticks at the end`, text: `end <img src=x> ${ticks(n)}` });
    out.push({ name: `${String(n)} backticks alone`, text: ticks(n) });
  }
  return out;
}

export const CORPUS: readonly Hostile[] = [
  { name: "everyone", text: "@everyone", token: "@everyone" },
  { name: "team", text: "@org/team", token: "@org/team" },
  { name: "user", text: "@a", token: "@a" },
  { name: "javascript link", text: "[x](javascript:alert(1))", token: "](javascript" },
  { name: "link", text: "[x](https://example.invalid/p)", token: "](https://example.invalid" },
  { name: "image", text: "![x](https://example.invalid/p.png)", token: "![x](" },
  { name: "html", text: "<img src=x onerror=alert(1)>", token: "<img" },
  { name: "comment", text: "<!-- hidden -->", token: "<!--" },
  { name: "closing tag", text: "</details>", token: "</details>" },
  { name: "fake heading and row", text: "line\n## Fake heading\n| a | b |", token: "## Fake heading" },
  ...backtickRuns(),
  { name: "lone backtick", text: "`" },
  { name: "pipes", text: "a | b || c" },
  { name: "backslashes", text: "a\\b\\\\c\\|d\\`e" },
  { name: "ansi clear", text: `${ESC}[2J`, token: ESC },
  { name: "osc 8 link", text: `${ESC}]8;;https://example.invalid${ESC}\\link${ESC}]8;;${ESC}\\`, token: ESC },
  { name: "carriage return", text: "good\rEVIL", token: "\r" },
  { name: "nul", text: `a${cp(0)}b` },
  { name: "del", text: `a${cp(0x7f)}b` },
  { name: "c1 controls", text: Array.from({ length: 0x20 }, (_, i) => cp(0x80 + i)).join("") },
  { name: "bidi overrides", text: `a${cp(0x202a, 0x202b, 0x202c, 0x202d, 0x202e)}b${cp(0x2066, 0x2067, 0x2068, 0x2069)}c` },
  { name: "zero width", text: `a${cp(0x200b, 0x200c, 0x200d)}b` },
  { name: "bom", text: `${cp(0xfeff)}text` },
  { name: "line and paragraph separators", text: `a${cp(0x2028)}b${cp(0x2029)}c` },
  { name: "lone high surrogate", text: `a${cp(0xd800)}b` },
  { name: "lone low surrogate", text: `a${cp(0xdc00)}b` },
  { name: "emoji with a variation selector", text: `heart ${cp(0x2764, 0xfe0f)} ok` },
  { name: "unusual spaces", text: `a${cp(0xa0, 0x2003, 0x3000)}b` },
  { name: "tag characters", text: `a${cp(0xe0041, 0xe0042)}b` },
  { name: "plain version", text: "1.94.1" },
  { name: "empty", text: "" },
];

/** The corpus entries that carry a token that is plain text in markdown. */
export const MARKDOWN_TOKENS: readonly string[] = CORPUS.flatMap((entry) => (entry.token === undefined ? [] : [entry.token]));

export const LONG_TEXT = "x".repeat(100_000);
export const LONG_BACKTICKS = "`".repeat(100_000);

export interface Segment {
  readonly code: boolean;
  readonly start: number;
  readonly end: number;
}

/**
 * Splits one line of markdown into code spans and the rest, as CommonMark reads inline code: a run
 * of n backticks opens a span that the next run of exactly n backticks closes; a run with no match
 * is literal text. A backslash escapes the character after it outside a span only.
 */
export function scanSpans(line: string): { readonly segments: Segment[]; readonly unmatched: number } {
  const segments: Segment[] = [];
  let unmatched = 0;
  let plainFrom = 0;
  let i = 0;
  const flush = (end: number): void => {
    if (end > plainFrom) segments.push({ code: false, start: plainFrom, end });
  };
  while (i < line.length) {
    const char = line[i];
    if (char === "\\") {
      i += 2;
      continue;
    }
    if (char !== "`") {
      i++;
      continue;
    }
    let j = i;
    while (line[j] === "`") j++;
    const length = j - i;
    let k = j;
    let close = -1;
    while (k < line.length) {
      if (line[k] !== "`") {
        k++;
        continue;
      }
      let m = k;
      while (line[m] === "`") m++;
      if (m - k === length) {
        close = k;
        break;
      }
      k = m;
    }
    if (close === -1) {
      unmatched++;
      i = j;
      continue;
    }
    flush(i);
    segments.push({ code: true, start: i, end: close + length });
    i = close + length;
    plainFrom = i;
  }
  flush(line.length);
  return { segments, unmatched };
}

/** The text of a line outside its code spans. */
export function outsideCode(line: string): string {
  return scanSpans(line)
    .segments.filter((segment) => !segment.code)
    .map((segment) => line.slice(segment.start, segment.end))
    .join("\u0000");
}

/** Cells of a table row as GFM splits them: at every pipe that is not written `\|`. */
export function splitRow(line: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === "\\" && line[i + 1] === "|") {
      current += "\\|";
      i++;
    } else if (char === "|") {
      cells.push(current);
      current = "";
    } else current += char ?? "";
  }
  cells.push(current);
  return cells;
}

const SAFE_OUTSIDE = [/@/, /</, /!\[/, /\]\(/, /javascript:/i, /https?:\/\/example\.invalid/];

/** Every violation of the markdown policy in a document, as readable strings. Empty when it holds. */
export function markdownViolations(markdown: string, tokens: readonly string[] = MARKDOWN_TOKENS): string[] {
  const problems: string[] = [];
  let tableWidth: number | null = null;
  markdown.split("\n").forEach((line, index) => {
    const where = `line ${String(index + 1)}`;
    const { segments, unmatched } = scanSpans(line);
    if (unmatched > 0) problems.push(`${where}: a backtick run that closes nothing`);
    const outside = outsideCode(line);
    for (const pattern of SAFE_OUTSIDE) if (pattern.test(outside)) problems.push(`${where}: ${String(pattern)} outside a code span`);
    for (const token of tokens) {
      let at = line.indexOf(token);
      while (at !== -1) {
        if (!segments.some((segment) => segment.code && at >= segment.start && at < segment.end)) problems.push(`${where}: ${JSON.stringify(token)} outside a code span`);
        at = line.indexOf(token, at + 1);
      }
    }
    if (line.startsWith("|")) {
      const width = splitRow(line).length;
      if (tableWidth === null) tableWidth = width;
      else if (width !== tableWidth) problems.push(`${where}: a table row of ${String(width)} cells in a table of ${String(tableWidth)}`);
    } else tableWidth = null;
  });
  return problems;
}

const FORBIDDEN_RANGES: readonly (readonly [number, number])[] = [
  [0x00, 0x09],
  [0x0b, 0x1f],
  [0x7f, 0x9f],
  [0xad, 0xad],
  [0x61c, 0x61c],
  [0x180e, 0x180e],
  [0x200b, 0x200f],
  [0x2028, 0x202e],
  [0x2060, 0x206f],
  [0xfeff, 0xfeff],
  [0xfff9, 0xfffb],
  [0xd800, 0xdfff],
];

/** Characters a terminal must never receive from untrusted text (the formatter's own newline is allowed). */
export const TERMINAL_FORBIDDEN = new RegExp(
  `[${FORBIDDEN_RANGES.map(([from, to]) => `\\u{${from.toString(16)}}-\\u{${to.toString(16)}}`).join("")}]`,
  "u",
);
