import { describe, expect, test } from "bun:test";
import {
  clip,
  codePointLength,
  compose,
  forMarkdown,
  forTerminal,
  joinMessages,
  linesForTerminal,
  messageForMarkdown,
  messageForTerminal,
  msg,
  textForMarkdown,
  textForTerminal,
  trusted,
  untrusted,
} from "../src/untrusted.ts";
import { CORPUS, LONG_BACKTICKS, LONG_TEXT, markdownViolations, scanSpans, splitRow, TERMINAL_FORBIDDEN } from "./support/hostile.ts";

const cp = (...points: readonly number[]): string => String.fromCodePoint(...points);

describe("forTerminal", () => {
  test("benign text is unchanged", () => {
    expect(forTerminal("1.94.1")).toBe("1.94.1");
    expect(forTerminal("hello, world: 25.3.0#dcbea44 (ok) -> fine")).toBe("hello, world: 25.3.0#dcbea44 (ok) -> fine");
    expect(forTerminal(`naive caf${cp(0xe9)} ${cp(0x4e2d, 0x6587)} ${cp(0x1f600)}`)).toBe(`naive caf${cp(0xe9)} ${cp(0x4e2d, 0x6587)} ${cp(0x1f600)}`);
  });

  test("ESC, CR, NUL, DEL and the C1 controls become visible escapes", () => {
    expect(forTerminal(`${cp(0x1b)}[2J`)).toBe("\\u{1b}[2J");
    expect(forTerminal("a\rb")).toBe("a\\u{d}b");
    expect(forTerminal("a\nb")).toBe("a\\u{a}b");
    expect(forTerminal("a\tb")).toBe("a\\u{9}b");
    expect(forTerminal(cp(0, 0x7f, 0x80, 0x9f))).toBe("\\u{0}\\u{7f}\\u{80}\\u{9f}");
  });

  test("bidirectional controls and invisible characters become visible escapes", () => {
    expect(forTerminal(cp(0x202e))).toBe("\\u{202e}");
    expect(forTerminal(cp(0x2066, 0x2069))).toBe("\\u{2066}\\u{2069}");
    expect(forTerminal(cp(0x200b, 0x200c, 0x200d, 0xfeff, 0x2028, 0x2029))).toBe("\\u{200b}\\u{200c}\\u{200d}\\u{feff}\\u{2028}\\u{2029}");
    expect(forTerminal(cp(0xa0, 0x3000))).toBe("\\u{a0}\\u{3000}");
    expect(forTerminal(cp(0xe0041))).toBe("\\u{e0041}");
    expect(forTerminal(cp(0xe0100))).toBe("\\u{e0100}");
    expect(forTerminal(cp(0x3164))).toBe("\\u{3164}");
  });

  test("private-use, noncharacter and unassigned code points become visible escapes", () => {
    expect(forTerminal(cp(0xe000, 0xf8ff))).toBe("\\u{e000}\\u{f8ff}");
    expect(forTerminal(cp(0xf0000, 0x10ffff))).toBe("\\u{f0000}\\u{10ffff}");
    expect(forTerminal(cp(0xfdd0, 0xfffe, 0xffff))).toBe("\\u{fdd0}\\u{fffe}\\u{ffff}");
    expect(forTerminal(cp(0x378))).toBe("\\u{378}");
  });

  test("a literal backslash is escaped, so the output cannot forge an escape", () => {
    expect(forTerminal("\\u{202e}")).toBe("\\\\u{202e}");
    expect(forTerminal("a\\b")).toBe("a\\\\b");
  });

  test("an emoji with a variation selector stays readable", () => {
    const text = `heart ${cp(0x2764, 0xfe0f)} ok`;
    expect(forTerminal(text)).toBe(text);
  });

  test("lone surrogates are escaped and never throw; a valid pair is kept", () => {
    expect(forTerminal(`a${cp(0xd800)}b`)).toBe("a\\u{d800}b");
    expect(forTerminal(`a${cp(0xdc00)}b`)).toBe("a\\u{dc00}b");
    expect(forTerminal(`${cp(0xdc00)}${cp(0xd800)}`)).toBe("\\u{dc00}\\u{d800}");
    expect(forTerminal(cp(0x1f600))).toBe(cp(0x1f600));
  });

  test("truncates to a maximum with a marker that says how many characters were dropped", () => {
    expect(forTerminal("abcdef", 3)).toBe("abc...[truncated 3 characters]");
    expect(forTerminal("abcdef", 6)).toBe("abcdef");
    expect(forTerminal(cp(0x1f600).repeat(5), 2)).toBe(`${cp(0x1f600).repeat(2)}...[truncated 3 characters]`);
    const long = forTerminal(LONG_TEXT);
    expect(long).toEndWith("...[truncated 97952 characters]");
    expect(long.length).toBeLessThan(2100);
  });

  test("the output is bounded even when every character expands to an escape", () => {
    const out = forTerminal(cp(0x10ffff).repeat(10_000), 100);
    expect(out.length).toBeLessThanOrEqual(100 * 10 + 50);
  });

  test("linesForTerminal keeps the line breaks and neutralizes each line", () => {
    expect(linesForTerminal(`a\n${cp(0x1b)}[2J\nb`)).toBe("a\n\\u{1b}[2J\nb");
  });
});

describe("forMarkdown", () => {
  test("benign text is a readable code span", () => {
    expect(forMarkdown("1.94.1")).toBe("`1.94.1`");
    expect(forMarkdown("27.0.0#5a7c5fe76530bf4248477ac812fc757146b98cc4")).toBe("`27.0.0#5a7c5fe76530bf4248477ac812fc757146b98cc4`");
  });

  test("the fence is longer than any backtick run inside, padded where the text starts or ends with one", () => {
    expect(forMarkdown("a`b")).toBe("``a`b``");
    expect(forMarkdown("a``b")).toBe("```a``b```");
    expect(forMarkdown("`")).toBe("`` ` ``");
    expect(forMarkdown("`a")).toBe("`` `a ``");
    expect(forMarkdown("a`")).toBe("`` a` ``");
    expect(forMarkdown("``")).toBe("``` `` ```");
    expect(forMarkdown("")).toBe("` `");
  });

  test("every backtick run length from 1 to 8 at the start, middle and end renders as one balanced span", () => {
    for (let n = 1; n <= 8; n++) {
      const run = "`".repeat(n);
      for (const text of [`${run}x`, `x${run}y`, `x${run}`, run]) {
        const { segments, unmatched } = scanSpans(forMarkdown(text));
        expect(unmatched).toBe(0);
        expect(segments).toHaveLength(1);
        expect(segments[0]?.code).toBe(true);
      }
    }
  });

  test("an extremely long run of backticks is truncated and still one span", () => {
    const out = forMarkdown(LONG_BACKTICKS);
    expect(out.length).toBeLessThan(7_000);
    const { segments, unmatched } = scanSpans(out);
    expect(unmatched).toBe(0);
    expect(segments).toHaveLength(1);
    expect(out).toContain("...[truncated 97952 characters]");
  });

  test("a pipe is written \\| and the row keeps its cells; a backslash is doubled first", () => {
    expect(forMarkdown("a|b")).toBe("`a\\|b`");
    expect(forMarkdown("a\\|b")).toBe("`a\\\\\\|b`");
    expect(splitRow(`| x | ${forMarkdown("a | b || c")} |`)).toHaveLength(4);
  });

  test("there is no newline in the output, whatever the input", () => {
    for (const { text } of CORPUS) {
      const out = forMarkdown(text);
      expect(out).not.toContain("\n");
      expect(out).not.toContain("\r");
    }
  });

  test("mentions, links, images, html, comments and headings are inside the span", () => {
    for (const { text } of CORPUS) {
      const out = forMarkdown(text);
      expect(markdownViolations(`- x ${out} y`)).toEqual([]);
    }
  });

  test("marker for truncation is inside the span", () => {
    expect(forMarkdown("abcdef", 3)).toBe("`abc...[truncated 3 characters]`");
  });
});

describe("clip", () => {
  test("stores the first characters and the marker, and nothing else is changed", () => {
    expect(clip("abc", 5)).toBe("abc");
    expect(clip("abcdef", 3)).toBe("abc...[truncated 3 characters]");
    expect(clip(`@everyone${cp(0x202e)}`, 100)).toBe(`@everyone${cp(0x202e)}`);
  });

  test("counts code points", () => {
    expect(codePointLength(cp(0x1f600, 0x1f600))).toBe(2);
    expect(codePointLength(cp(0xd800))).toBe(1);
    expect(clip(cp(0x1f600).repeat(3), 2)).toBe(`${cp(0x1f600).repeat(2)}...[truncated 1 characters]`);
  });
});

describe("messages built from parts", () => {
  test("the plain text is the data, and the two renderers neutralize the untrusted parts only", () => {
    const hostile = "@everyone `x` | <b>";
    const text = compose(msg`meta ${untrusted(hostile)} added: ${untrusted("1.0")} (${3})`);
    expect(text).toBe(`meta ${hostile} added: 1.0 (3)`);
    expect(messageForTerminal(text)).toBe(text);
    expect(messageForMarkdown(text)).toBe("meta ``@everyone `x` \\| <b>`` added: `1.0` (3)");
  });

  test("a trusted part is written as it is, and a pipe or newline in it cannot break a table", () => {
    const text = compose(msg`${trusted("a | b\nc")}`);
    expect(messageForMarkdown(text)).toBe("a \\| b c");
  });

  test("a message that was not built from parts is wholly untrusted", () => {
    expect(messageForMarkdown("@everyone")).toBe("`@everyone`");
    expect(messageForTerminal(`${cp(0x1b)}[2J`)).toBe("\\u{1b}[2J");
  });

  test("text that holds fixed words only is written as it is", () => {
    expect(textForMarkdown("no change: the live code is the pinned code")).toBe("no change: the live code is the pinned code");
    expect(textForTerminal("fixed words")).toBe("fixed words");
  });

  test("two code spans never touch", () => {
    const text = compose(joinMessages([msg`${untrusted("a")}${untrusted("b")}`], ""));
    expect(messageForMarkdown(text)).toBe("`a` `b`");
    const tricky = compose(msg`${untrusted("a")}${trusted("`b`")}`);
    expect(markdownViolations(messageForMarkdown(tricky))).toEqual([]);
  });
});

describe("performance on hostile input", () => {
  test("a 1 MiB string is rendered by both renderers well inside a second", () => {
    const text = `${cp(0x202e)}\`|@`.repeat(262_144);
    const started = performance.now();
    forTerminal(text);
    forMarkdown(text);
    forMarkdown(LONG_BACKTICKS.repeat(10));
    clip(text, 1024);
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  test("100,000 short strings are rendered inside two seconds", () => {
    const started = performance.now();
    let total = 0;
    for (let i = 0; i < 100_000; i++) {
      const text = i % 3 === 0 ? `value ${String(i)}` : i % 3 === 1 ? `@user${String(i)} \`code\` | ${cp(0x202e)}` : `${cp(0xd800)}${String(i)}`;
      total += forTerminal(text).length + forMarkdown(text).length;
    }
    expect(total).toBeGreaterThan(0);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  test("no unfavorable input makes a renderer quadratic: ten times the input takes about ten times as long", () => {
    const time = (size: number): number => {
      const text = `\`${cp(0x200b)}|`.repeat(size);
      const started = performance.now();
      for (let i = 0; i < 20; i++) forMarkdown(text, 1_000_000_000);
      return performance.now() - started;
    };
    time(10_000);
    const small = time(50_000);
    const large = time(500_000);
    expect(large).toBeLessThan(Math.max(small, 5) * 40);
  });
});

describe("a seeded property test", () => {
  function rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 4294967296;
    };
  }

  const pieces: readonly string[] = [...CORPUS.map((entry) => entry.text), "`", "``", "|", "\\", "\n", "@a", "[", "](", "<", "ok"];

  function randomText(next: () => number): string {
    const parts: string[] = [];
    const count = Math.floor(next() * 12);
    for (let i = 0; i < count; i++) {
      const kind = next();
      if (kind < 0.35) parts.push(pieces[Math.floor(next() * pieces.length)] ?? "");
      else if (kind < 0.55) parts.push(String.fromCharCode(Math.floor(next() * 0x10000)));
      else if (kind < 0.7) parts.push(String.fromCharCode(0xd800 + Math.floor(next() * 0x800)));
      else if (kind < 0.85) parts.push(String.fromCodePoint(Math.floor(next() * 0x110000) & 0x10ffff).replace(/[\ud800-\udfff]/g, "?"));
      else parts.push(String.fromCharCode(Math.floor(next() * 128)));
    }
    return parts.join("");
  }

  test("5,000 random strings satisfy every invariant of both renderers and never throw", () => {
    const next = rng(20260101);
    for (let i = 0; i < 5_000; i++) {
      const text = randomText(next);
      const max = i % 7 === 0 ? 5 : 2048;
      const terminal = forTerminal(text, max);
      expect(TERMINAL_FORBIDDEN.test(terminal)).toBe(false);
      expect(terminal).not.toContain("\n");
      expect(terminal.length).toBeLessThanOrEqual(max * 10 + 60);
      const markdown = forMarkdown(text, max);
      expect(markdown).not.toContain("\n");
      expect(TERMINAL_FORBIDDEN.test(markdown)).toBe(false);
      const { segments, unmatched } = scanSpans(markdown);
      expect(unmatched).toBe(0);
      expect(segments).toHaveLength(1);
      expect(segments[0]?.code).toBe(true);
      expect(segments[0]?.start).toBe(0);
      expect(segments[0]?.end).toBe(markdown.length);
      expect(splitRow(`| ${markdown} |`)).toHaveLength(3);
      expect(markdownViolations(`| x | ${markdown} |`)).toEqual([]);
    }
  });
});
