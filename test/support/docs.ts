/**
 * Helpers that read the markdown documents of the repository: headings, the anchors they make,
 * links, and fenced code blocks. Every function is a single pass over the text, so a hostile
 * document cannot make a check quadratic.
 */

export interface Link {
  readonly line: number;
  readonly text: string;
  readonly target: string;
}

export interface Fence {
  /** 1-based line of the opening fence. */
  readonly line: number;
  readonly info: string;
  readonly body: readonly string[];
}

/** A heading without the closing `#` characters and spaces, found by a scan from the end (no backtracking). */
function withoutClosingHashes(text: string): string {
  let end = text.length;
  while (end > 0 && /[\s#]/.test(text.charAt(end - 1))) end -= 1;
  return text.slice(0, end);
}

/** The anchor GitHub makes of a heading: lowercase, punctuation dropped, spaces as hyphens. */
export function slugOf(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replaceAll("`", "")
    .replaceAll(/[^\p{L}\p{N} _-]/gu, "")
    .replaceAll(" ", "-");
}

/** Every anchor of a document, with the `-1`, `-2` suffixes GitHub adds to a repeated heading. */
export function anchorsOf(markdown: string): Set<string> {
  const anchors = new Set<string>();
  const seen = new Map<string, number>();
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced) continue;
    const match = /^#{1,6}\s+(.*)$/.exec(line);
    if (match === null) continue;
    const slug = slugOf(withoutClosingHashes(match[1] ?? ""));
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    anchors.add(count === 0 ? slug : `${slug}-${String(count)}`);
  }
  return anchors;
}

/** The longest link target that is read: a longer one is not a link of these documents. */
const MAX_TARGET = 2048;

/** The links `[text](target)` of one line, found in a single pass with no backtracking. */
function linksOfLine(line: string, number: number, out: Link[]): void {
  let open = -1;
  for (let index = 0; index < line.length; index += 1) {
    const char = line.charAt(index);
    if (char === "[") open = index;
    else if (char === "]") {
      if (open !== -1 && line.charAt(index + 1) === "(") {
        let end = index + 2;
        const limit = Math.min(line.length, index + 2 + MAX_TARGET);
        while (end < limit && line.charAt(end) !== ")" && !/\s/.test(line.charAt(end))) end += 1;
        if (line.charAt(end) === ")") out.push({ line: number, text: line.slice(open + 1, index), target: line.slice(index + 2, end) });
      }
      open = -1;
    }
  }
}

/** The inline links `[text](target)` outside fenced code and inline code spans. */
export function linksOf(markdown: string): Link[] {
  const links: Link[] = [];
  let fenced = false;
  markdown.split("\n").forEach((rawLine, index) => {
    if (/^\s*(```|~~~)/.test(rawLine)) {
      fenced = !fenced;
      return;
    }
    if (fenced) return;
    linksOfLine(withoutCodeSpans(rawLine), index + 1, links);
  });
  return links;
}

/** The line with every inline code span blanked, in one pass. */
function withoutCodeSpans(line: string): string {
  let out = "";
  let inside = false;
  for (const char of line) {
    if (char === "`") inside = !inside;
    else if (!inside) out += char;
  }
  return out;
}

/** The fenced code blocks of a document, with the info string of each. */
export function fencesOf(markdown: string): Fence[] {
  const fences: Fence[] = [];
  let open: { line: number; info: string; body: string[] } | undefined;
  markdown.split("\n").forEach((line, index) => {
    const match = /^\s*```(.*)$/.exec(line);
    if (match === null) {
      open?.body.push(line);
      return;
    }
    if (open === undefined) open = { line: index + 1, info: (match[1] ?? "").trim(), body: [] };
    else {
      fences.push(open);
      open = undefined;
    }
  });
  return fences;
}

export interface Problem {
  readonly file: string;
  readonly line: number;
  readonly message: string;
}

/**
 * Resolves every relative link of the documents: the file must exist (`exists` answers for a path
 * relative to the root) and a `#anchor` must be a heading of the file it names.
 */
export function brokenLinks(documents: ReadonlyMap<string, string>, exists: (path: string) => boolean, read: (path: string) => string | undefined): Problem[] {
  const problems: Problem[] = [];
  const anchorCache = new Map<string, Set<string>>();
  const anchors = (path: string): Set<string> | undefined => {
    const cached = anchorCache.get(path);
    if (cached !== undefined) return cached;
    const text = documents.get(path) ?? read(path);
    if (text === undefined) return undefined;
    const found = anchorsOf(text);
    anchorCache.set(path, found);
    return found;
  };
  for (const [file, text] of documents) {
    const directory = file.includes("/") ? file.slice(0, file.lastIndexOf("/")) : "";
    for (const link of linksOf(text)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(link.target) || link.target.startsWith("//")) continue;
      const hash = link.target.indexOf("#");
      const pathPart = hash === -1 ? link.target : link.target.slice(0, hash);
      const anchor = hash === -1 ? undefined : link.target.slice(hash + 1);
      const resolved = pathPart === "" ? file : normalize(directory === "" ? pathPart : `${directory}/${pathPart}`);
      if (resolved === undefined || !exists(resolved)) {
        problems.push({ file, line: link.line, message: `the link target ${link.target} does not exist` });
        continue;
      }
      if (anchor !== undefined && anchor !== "") {
        const known = resolved.endsWith(".md") ? anchors(resolved) : undefined;
        if (known === undefined || !known.has(anchor)) problems.push({ file, line: link.line, message: `the anchor #${anchor} is not a heading of ${resolved}` });
      }
    }
  }
  return problems;
}

/** A path made of `/` segments with `.` and `..` resolved; undefined when it leaves the root. */
export function normalize(path: string): string | undefined {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      if (parts.pop() === undefined) return undefined;
    } else parts.push(part);
  }
  return parts.join("/");
}
