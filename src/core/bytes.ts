// Bytes that stand for text, as a transfer encoding or a link gives them.

/**
 * The text of bytes given as one character each: in UTF-8 when they are that, otherwise in the first of `charsets` that
 * reads them. Null when none does.
 */
export function textOfBytes(bytes: string, charsets: readonly string[] = []): string | null {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(bytes)) {
    return bytes;
  }
  const raw = Uint8Array.from(bytes, (char) => char.charCodeAt(0) & 0xff);
  for (const charset of ["utf-8", ...charsets]) {
    try {
      return new TextDecoder(charset, { fatal: true }).decode(raw);
    } catch {
      // Not in this charset, or one nobody knows.
    }
  }
  return null;
}
