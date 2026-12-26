import { describe, expect, it } from "vitest";
import { sourceTexts } from "../../src/core/rawText";

const inBase64 = (text: string): string => (btoa(text).match(/.{1,76}/g) ?? []).join("\r\n");
const part = (encoding: string, body: string, type = "text/plain"): string => `--b\r\nContent-Type: ${type}\r\nContent-Transfer-Encoding: ${encoding}\r\n\r\n${body}\r\n`;

describe("the source of an attached message", () => {
  it("is searched as it is when nothing in it is encoded", () => {
    const source = "To: jan@client.example\n\na=40b";
    expect(sourceTexts(source)).toEqual({ texts: [source], whole: true });
  });

  it("is searched for what is encoded in it too", () => {
    const { texts, whole } = sourceTexts(`To: ola@b.pl\r\n\r\n${part("quoted-printable", "jan=40cli=\r\nent.example")}${part("base64", inBase64(`${"word ".repeat(100)} ewa@client.example`))}--b--`);
    expect(whole).toBe(true);
    expect(texts.join("\n")).toEqual(expect.stringContaining("ola@b.pl"));
    expect(texts.join("\n")).toEqual(expect.stringContaining("jan@client.example"));
    expect(texts.join("\n")).toEqual(expect.stringContaining("ewa@client.example"));
  });

  it("is searched without the files in it that are no text, so that a large one does not use up the limit", () => {
    const file = inBase64(`%PDF\0${"\x01\x02\x03".repeat(100_000)}`);
    const { texts, whole } = sourceTexts(`To: ola@b.pl\r\n\r\n${part("base64", file, "application/pdf")}--b--`);
    expect(whole).toBe(true);
    expect(texts.join("").length).toBeLessThan(1000);
  });

  it.each([
    ["an encrypted part", "Content-Type: multipart/encrypted\n\nx"],
    ["an encrypted file", part("base64", inBase64("x"), 'application/octet-stream; name="smime.p7m"')],
    ["an OpenPGP message", "Hello\n-----BEGIN PGP MESSAGE-----"],
    ["an OpenPGP message in base64", part("base64", inBase64("-----BEGIN PGP MESSAGE-----"))],
    ["text in UTF-16", part("base64", inBase64("j\0a\0n\0"), "text/plain; charset=utf-16le")],
    ["something encoded twice", part("base64", inBase64(part("base64", inBase64("jan@client.example"))), "message/rfc822")],
  ])("is not known in full with %s", (_what, source) => {
    expect(sourceTexts(source).whole).toBe(false);
  });

  it("does not fail on a long one", () => {
    const head = "Content-Transfer-Encoding: base64\n\n";
    expect(sourceTexts(head + "QUJD\n".repeat(1_000_000)).whole).toBe(true);
    expect(sourceTexts(head + "a".repeat(5_000_000)).whole).toBe(true);
    expect(sourceTexts(head + "QUI=\nA=B\n====\nQ\n".repeat(100_000)).whole).toBe(true);
  });
});
