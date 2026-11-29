/** True when the text holds a control character other than a line feed (ESC, BEL, CR, NUL, DEL, a tab). */
export function hasRawControl(text: string): boolean {
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (code === 0x0a) continue;
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return true;
  }
  return false;
}

/** True when the text holds a bidirectional override, a zero-width character or a line separator, written raw. */
export function hasRawInvisible(text: string): boolean {
  return /[\u200b-\u200f\u2028-\u202e\u2066-\u2069]/u.test(text);
}
