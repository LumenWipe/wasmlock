/**
 * The canonical type strings of the interface snapshot, and their grammar.
 *
 *   type  := primitive | Option<type> | Result<type,type> | Vec<type> | Map<type,type>
 *          | BytesN<digits> | "(" [type {"," type}] ["," if one element] ")" | UdtName
 *
 * There is no whitespace anywhere. A user-defined type is its bare name, so the strings keep the
 * references that reachability needs. A UDT whose name collides with a builtin keyword cannot be
 * told apart, so it is not representable (the spec decoder refuses it).
 */

export const PRIMITIVES: ReadonlySet<string> = new Set([
  "val",
  "bool",
  "void",
  "error",
  "u32",
  "i32",
  "u64",
  "i64",
  "timepoint",
  "duration",
  "u128",
  "i128",
  "u256",
  "i256",
  "bytes",
  "string",
  "symbol",
  "address",
  "muxed_address",
]);

const GENERIC_NAMES: ReadonlySet<string> = new Set(["Option", "Result", "Vec", "Map", "BytesN"]);

export const UDT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Nesting deeper than this is refused: no real signature comes close, and it bounds recursion. */
export const MAX_TYPE_DEPTH = 32;

export function isReservedTypeName(name: string): boolean {
  return PRIMITIVES.has(name) || GENERIC_NAMES.has(name);
}

export class TypeStringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TypeStringError";
  }
}

class Parser {
  private index = 0;
  readonly refs = new Set<string>();

  constructor(private readonly text: string) {}

  private fail(message: string): never {
    throw new TypeStringError(`${message} at offset ${String(this.index)} of "${this.text}"`);
  }

  private peek(): string {
    return this.text.charAt(this.index);
  }

  private expect(char: string): void {
    if (this.peek() !== char) this.fail(`expected "${char}"`);
    this.index += 1;
  }

  private word(): string {
    const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(this.text.slice(this.index));
    if (match === null) this.fail("expected a type");
    this.index += match[0].length;
    return match[0];
  }

  parseAll(): void {
    this.type(0);
    if (this.index !== this.text.length) this.fail("unexpected trailing text");
  }

  private type(depth: number): void {
    if (depth > MAX_TYPE_DEPTH) this.fail("nesting is too deep");
    if (this.peek() === "(") {
      this.index += 1;
      if (this.peek() === ")") {
        this.index += 1;
        return;
      }
      let count = 0;
      let trailing = false;
      for (;;) {
        this.type(depth + 1);
        count += 1;
        if (this.peek() !== ",") break;
        this.index += 1;
        if (this.peek() === ")") {
          trailing = true;
          break;
        }
      }
      if (count === 1 && !trailing) this.fail("a one-element tuple is written (T,)");
      if (count > 1 && trailing) this.fail("a tuple of several elements has no trailing comma");
      this.expect(")");
      return;
    }
    const word = this.word();
    if (PRIMITIVES.has(word)) return;
    switch (word) {
      case "Option":
      case "Vec":
        this.expect("<");
        this.type(depth + 1);
        this.expect(">");
        return;
      case "Result":
      case "Map":
        this.expect("<");
        this.type(depth + 1);
        this.expect(",");
        this.type(depth + 1);
        this.expect(">");
        return;
      case "BytesN": {
        this.expect("<");
        const digits = /^(0|[1-9][0-9]{0,9})/.exec(this.text.slice(this.index));
        if (digits === null) this.fail("expected a length");
        this.index += digits[0].length;
        this.expect(">");
        return;
      }
      default:
        this.refs.add(word);
    }
  }
}

/** The user-defined type names a type string refers to, sorted. Throws on a malformed string. */
export function typeRefs(text: string): string[] {
  const parser = new Parser(text);
  parser.parseAll();
  return [...parser.refs].sort();
}

/** Whether the text is a well-formed canonical type string. */
export function isTypeString(text: string): boolean {
  try {
    typeRefs(text);
    return true;
  } catch (error) {
    if (error instanceof TypeStringError) return false;
    throw error;
  }
}
