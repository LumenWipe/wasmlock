export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface Frame {
  readonly kind: "object" | "array";
  readonly keys: Set<string>;
  index: number;
  current: string;
  expectKey: boolean;
}

function pathOf(frames: readonly Frame[]): string {
  let path = "$";
  for (const frame of frames) {
    path += frame.kind === "array" ? `[${String(frame.index)}]` : `.${frame.current}`;
  }
  return path;
}

/**
 * Finds object keys that appear twice in one object of syntactically valid JSON text. JSON.parse
 * keeps the last value silently, which a pin file must never do. Returns the path of each repeat.
 */
export function findDuplicateKeys(text: string): string[] {
  const duplicates: string[] = [];
  const stack: Frame[] = [];
  let i = 0;
  while (i < text.length) {
    const char = text.charAt(i);
    const top = stack[stack.length - 1];
    if (char === "{") {
      stack.push({ kind: "object", keys: new Set(), index: 0, current: "", expectKey: true });
    } else if (char === "[") {
      stack.push({ kind: "array", keys: new Set(), index: 0, current: "", expectKey: false });
    } else if (char === "}" || char === "]") {
      stack.pop();
    } else if (char === ",") {
      if (top?.kind === "array") top.index += 1;
      else if (top) top.expectKey = true;
    } else if (char === '"') {
      let end = i + 1;
      while (text.charAt(end) !== '"') end += text.charAt(end) === "\\" ? 2 : 1;
      if (top?.kind === "object" && top.expectKey) {
        const key = JSON.parse(text.slice(i, end + 1)) as string;
        top.current = key;
        top.expectKey = false;
        if (top.keys.has(key)) duplicates.push(pathOf(stack));
        top.keys.add(key);
      }
      i = end;
    }
    i += 1;
  }
  return duplicates;
}

function sortKeys(value: unknown): unknown {
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, value[key]]),
  );
}

/** Two-space JSON with every object's keys sorted and a trailing newline. */
export function canonicalJson(value: unknown): string {
  return `${JSON.stringify(value, (_key, inner: unknown) => sortKeys(inner), 2)}\n`;
}
