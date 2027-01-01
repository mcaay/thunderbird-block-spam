// The text of an attached message as the message carries it, for the search for addresses alone (see core/mentioned.ts).
// Thunderbird reads attached messages itself, but gives none of them when the message also holds a delivery report, a
// read receipt or another part that is only called a message: then the search reads the source.

import { textOfBytes } from "./bytes";

/** What says that something in the source is encrypted, or written so that the search cannot read it. */
const SEALED = /multipart\/encrypted|application\/(?:pgp-encrypted|(?:x-)?pkcs7-mime)|\.p7m|-----BEGIN PGP MESSAGE-----|charset="?utf-?(?:16|32)/i;
const ENCODED = /content-transfer-encoding:\s*(?:base64|quoted-printable)/i;
const CHARSET = /charset\s*=\s*"?([\w.:-]{1,40})/gi;
/** What a line of base64 never holds: "=" only stands at its end. Ordinary words can look like base64 too, which gives a reading more and does no harm. */
const NOT_BASE64 = /[^a-z0-9+/=]|=[^=]/i;
/** So many characters of base64 in one piece hold no words of their own: only what they encode is searched. */
const LONG_BASE64 = 1000;

/** The source, then what is encoded in it, without files that are no text, and whether that is all of its text. */
export function sourceTexts(source: string): { texts: string[]; whole: boolean } {
  if (!ENCODED.test(source)) {
    return { texts: [source], whole: !SEALED.test(source) };
  }
  // Which part is in which charset is not told: one of them is enough to find a company with letters of its own in its name.
  const charsets = [...new Set([...source.matchAll(CHARSET)].map((match) => (match[1] ?? "").toLowerCase()))];
  const readable = (bytes: string): string => textOfBytes(bytes, charsets) ?? bytes;
  const written: string[] = [];
  const decoded: string[] = [];
  let piece: string[] = [];
  const endPiece = (): void => {
    const text = piece.join("").replace(/=+$/, "");
    if (text.length <= LONG_BASE64) {
      written.push(...piece);
    }
    piece = [];
    // One character left over gives no byte.
    const inner = atob(text.length % 4 === 1 ? text.slice(0, -1) : text);
    if (!inner.includes("\0")) {
      decoded.push(readable(inner));
    }
  };
  for (const raw of source.split("\n")) {
    const line = raw.trimEnd();
    const encoded = line !== "" && !NOT_BASE64.test(line);
    if (encoded) {
      piece.push(line);
    }
    if (piece.length > 0 && (!encoded || line.endsWith("="))) {
      endPiece();
    }
    if (!encoded) {
      written.push(line);
    }
  }
  if (piece.length > 0) {
    endPiece();
  }
  const rest = written.join("\n");
  const plain = rest.replace(/=\n/g, "").replace(/(?:=[0-9a-f]{2})+/gi, (run) => readable(run.replace(/=(..)/g, (_match, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))));
  const inside = decoded.join("\n");
  // Something encoded inside something encoded is not followed.
  return { texts: [rest, plain, inside], whole: !ENCODED.test(inside) && ![rest, inside].some((text) => SEALED.test(text)) };
}
