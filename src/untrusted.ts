/**
 * Untrusted text.
 *
 * The code of a contract is controlled by whoever administers it, and a contract that is pinned
 * here can be upgraded to any Wasm. Every string read from that code (meta keys and values, names
 * in the spec, host import names, event data) and every string an RPC provider chooses (error
 * messages, event ids) is therefore attacker-controlled. The reports this tool writes are read in
 * terminals and CI logs and are pasted as pull request bodies.
 *
 * Policy: text a contract or an RPC provider controls is shown only as inert code in markdown and
 * as escaped printable text in a terminal. Nothing it can write is ever interpreted as markdown,
 * HTML, a mention, a link, an image or a control sequence.
 *
 * - {@link forTerminal}: every control character (C0, DEL, C1, so ESC, CR, NUL and the rest),
 *   bidirectional controls, zero-width and other invisible or format characters, line and
 *   paragraph separators, spaces other than U+0020, private-use and unassigned code points and
 *   lone surrogates is written as a visible escape such as `\u{202e}`. A literal backslash is
 *   written `\\`, so the output reads back unambiguously and an input cannot forge an escape.
 * - {@link forMarkdown}: the same escaping, then the text is written ONLY inside an inline code
 *   span whose backtick fence is longer than any backtick run inside the text, padded with one
 *   space on each side when the text starts or ends with a backtick. A pipe is written `\|`, which
 *   a table cell reads back as `|` (GitHub requires the escape even inside a code span). The result
 *   holds no newline.
 * - Both keep at most `max` code points and end with a visible marker that says how many were
 *   dropped, so the length of the output is bounded (each kept code point becomes at most 10
 *   characters).
 *
 * Neutralization happens where text is rendered, never in the data: results and `--json` keep the
 * exact original strings. Both renderers are single passes: no step is quadratic in the input and
 * no regular expression nests a quantifier.
 */

/** The most code points a renderer keeps by default. Meta values are stored at most 1,024 long. */
export const DEFAULT_MAX = 2048;

/** The longest text of an escape: `\u{10ffff}`. */
export const MAX_ESCAPE_LENGTH = 10;

/** Characters that are not shown as they are. Spaces (Zs) other than U+0020 are escaped, U+0020 is not. */
const UNSAFE = new RegExp(
  [
    "(?! )\\p{Zs}",
    "[\\\\\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Cn}\\p{Zl}\\p{Zp}]",
    // Invisible although they are not format characters: fillers, a joiner, Mongolian selectors, a blank braille cell.
    "\\u034f|\\u115f|\\u1160|\\u17b4|\\u17b5|\\u180b|\\u180c|\\u180d|\\u180f|\\u2800|\\u3164|\\uffa0",
    "[\\u{e0100}-\\u{e01ef}]",
  ].join("|"),
  "gu",
);

/** The number of code points in a string. A lone surrogate counts as one. */
export function codePointLength(text: string): number {
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit >= 0xd800 && unit <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
    }
    count++;
  }
  return count;
}

/** The text of the marker that says how many characters were dropped. */
export const truncationMarker = (dropped: number): string => `...[truncated ${String(dropped)} characters]`;

/** The longest {@link truncationMarker} the tool writes, with room to spare. */
export const MARKER_ALLOWANCE = 48;

interface Cut {
  readonly kept: string;
  readonly dropped: number;
}

/** Keeps the first `max` code points. One pass; the rest is only counted. */
function cut(text: string, max: number): Cut {
  if (text.length <= max) return { kept: text, dropped: 0 };
  let index = 0;
  let count = 0;
  while (index < text.length && count < max) {
    const unit = text.charCodeAt(index);
    index += unit >= 0xd800 && unit <= 0xdbff && index + 1 < text.length && isLow(text.charCodeAt(index + 1)) ? 2 : 1;
    count++;
  }
  if (index >= text.length) return { kept: text, dropped: 0 };
  return { kept: text.slice(0, index), dropped: codePointLength(text.slice(index)) };
}

const isLow = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff;

/**
 * For data that is stored: the first `max` code points of `text`, followed by the visible marker
 * when something was dropped. Nothing else is changed, so the result is still the contract's own
 * text.
 */
export function clip(text: string, max: number): string {
  const { kept, dropped } = cut(text, max);
  return dropped === 0 ? kept : `${kept}${truncationMarker(dropped)}`;
}

const escapeOne = (match: string): string => {
  const point = match.codePointAt(0) ?? 0;
  return point === 0x5c ? "\\\\" : `\\u{${point.toString(16)}}`;
};

/** Escapes every unsafe code point of `text`, without truncating. Returns the text itself when nothing needs it. */
function escapeAll(text: string): string {
  return text.replace(UNSAFE, escapeOne);
}

function neutralize(text: string, max: number): string {
  const { kept, dropped } = cut(text, max);
  const escaped = escapeAll(kept);
  return dropped === 0 ? escaped : `${escaped}${truncationMarker(dropped)}`;
}

/** Text for a terminal or a log: printable, with every control or invisible character written as an escape. */
export function forTerminal(text: string, max: number = DEFAULT_MAX): string {
  return neutralize(text, max);
}

/**
 * {@link forTerminal} for a message of several lines that this tool wrote around values it did not
 * control (an error message, a list of reasons): each line is neutralized, the line breaks are kept.
 */
export function linesForTerminal(text: string, max: number = DEFAULT_MAX): string {
  return text
    .split("\n")
    .map((line) => forTerminal(line, max))
    .join("\n");
}

const BACKTICKS = /`+/g;

/** The length of the longest run of backticks in a string. */
function longestBacktickRun(text: string): number {
  let longest = 0;
  for (const run of text.matchAll(BACKTICKS)) if (run[0].length > longest) longest = run[0].length;
  return longest;
}

/** Text for markdown: one inline code span, which GitHub renders with no mention, link, image or HTML. */
export function forMarkdown(text: string, max: number = DEFAULT_MAX): string {
  const body = neutralize(text, max).replaceAll("|", "\\|");
  if (body === "") return "` `";
  const fence = "`".repeat(longestBacktickRun(body) + 1);
  const padded = body.startsWith("`") || body.endsWith("`") || (body.startsWith(" ") && body.endsWith(" "));
  return padded ? `${fence} ${body} ${fence}` : `${fence}${body}${fence}`;
}

/** A piece of a message: fixed words written by this tool, or text a contract or a provider controls. */
export interface Part {
  readonly text: string;
  readonly untrusted: boolean;
}

export type Message = readonly Part[];

export const trusted = (text: string): Part => ({ text, untrusted: false });
export const untrusted = (text: string): Part => ({ text, untrusted: true });

type Slot = Part | Message | number;

/**
 * Builds a message from a template. The literal parts of the template are fixed words; every value
 * must be a {@link Part}, a nested message or a number, so a string cannot be interpolated by
 * accident: it has to be marked {@link untrusted} or {@link trusted} on purpose.
 */
export function msg(strings: TemplateStringsArray, ...slots: readonly Slot[]): Message {
  const out: Part[] = [];
  strings.forEach((fixed, index) => {
    if (fixed !== "") out.push(trusted(fixed));
    const slot = slots[index];
    if (slot === undefined) return;
    if (typeof slot === "number") out.push(trusted(String(slot)));
    else if (Array.isArray(slot)) for (const part of slot as Message) out.push(part);
    else out.push(slot as Part);
  });
  return out;
}

/** Joins messages with a fixed separator. */
export function joinMessages(items: readonly Message[], separator: string): Message {
  const out: Part[] = [];
  items.forEach((item, index) => {
    if (index > 0) out.push(trusted(separator));
    for (const part of item) out.push(part);
  });
  return out;
}

export const plain = (message: Message): string => message.map((part) => part.text).join("");

/**
 * The messages that were built from parts, by their plain text. A message is a plain string, so
 * the structured results and `--json` carry it unchanged, and the formatters look up which spans of
 * it are untrusted. Two messages with the same text render the same way.
 */
const composed = new Map<string, Message>();

/** The plain text of a message, remembering which spans of it are untrusted. */
export function compose(message: Message): string {
  const text = plain(message);
  composed.set(text, message);
  return text;
}

/** Whether {@link compose} produced this text. */
export const isComposed = (text: string): boolean => composed.has(text);

function renderParts(parts: Message, untrustedRender: (text: string) => string, trustedRender: (text: string) => string, markdown: boolean): string {
  const out: string[] = [];
  let last = "";
  for (const part of parts) {
    if (part.text === "") continue;
    const piece = part.untrusted ? untrustedRender(part.text) : trustedRender(part.text);
    // Two code spans, or a code span and a fixed backtick, must never touch: their fences would merge.
    if (markdown && last.endsWith("`") && piece.startsWith("`")) out.push(" ");
    out.push(piece);
    last = piece;
  }
  return out.join("");
}

const fixedMarkdown = (text: string): string => text.replaceAll("|", "\\|").replaceAll("\n", " ");

function renderMessage(parts: Message, markdown: boolean): string {
  return markdown ? renderParts(parts, forMarkdown, fixedMarkdown, true) : renderParts(parts, forTerminal, (text) => text, false);
}

/**
 * A message that was built here ({@link compose}), rendered for a terminal. A text that was not
 * built from parts is shown as it is: it holds fixed words only. Use {@link messageForTerminal} for
 * a text that must have been built from parts.
 */
export function textForTerminal(text: string): string {
  const parts = composed.get(text);
  return parts === undefined ? text : renderMessage(parts, false);
}

/** The same as {@link textForTerminal}, for markdown (a line or a table cell). */
export function textForMarkdown(text: string): string {
  const parts = composed.get(text);
  return parts === undefined ? fixedMarkdown(text) : renderMessage(parts, true);
}

/** Like {@link textForTerminal}, but a text that was not built from parts is wholly untrusted. */
export function messageForTerminal(text: string): string {
  const parts = composed.get(text);
  return parts === undefined ? forTerminal(text) : renderMessage(parts, false);
}

/** Like {@link textForMarkdown}, but a text that was not built from parts is wholly untrusted. */
export function messageForMarkdown(text: string): string {
  const parts = composed.get(text);
  return parts === undefined ? forMarkdown(text) : renderMessage(parts, true);
}
