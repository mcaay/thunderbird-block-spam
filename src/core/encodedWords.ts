// RFC 2047 encoded words: how a mail header writes text that is not plain ASCII.

/** An encoded word: "=?charset?B?text?=" or "=?charset?Q?text?=". */
const ENCODED_WORD = /=\?([^?\s]*)\?([bq])\?([^?\s]*)\?=/gi;

/** The space between two encoded words, which is no part of the text they give. */
const BETWEEN_ENCODED_WORDS = /(\?=)[ \t]+(?==\?[^?\s]*\?[bq]\?[^?\s]*\?=)/gi;

/**
 * A header value with its encoded words decoded, each in its charset; one that cannot be decoded (an unknown charset,
 * text that is no base64) stays as it is written.
 */
export function decodedWords(value: string): string {
  return value.replace(BETWEEN_ENCODED_WORDS, "$1").replace(ENCODED_WORD, (word: string, charset: string, form: string, text: string) => {
    try {
      const bytes =
        form.toLowerCase() === "b"
          ? atob(text)
          : text.replace(/_/g, " ").replace(/=([0-9a-f]{2})/gi, (_all, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));
      // The charset can carry a language behind "*" (RFC 2231).
      return new TextDecoder(charset.split("*")[0]).decode(Uint8Array.from(bytes, (char) => char.charCodeAt(0) & 0xff));
    } catch {
      return word;
    }
  });
}
