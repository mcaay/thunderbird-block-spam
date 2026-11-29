import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mailWith(messages: Record<string, unknown>) {
  vi.resetModules();
  vi.stubGlobal("browser", { messages });
  const { ThunderbirdMail } = await import("../../src/tb/mail");
  return new ThunderbirdMail();
}

describe("the structure of a message as Thunderbird reports it", () => {
  it("is read without decrypting, with every Content-Type and its parameters, and the text of text parts only", async () => {
    const getFull = vi.fn(async () => ({
      contentType: "message/rfc822",
      headers: { "Content-Type": ['multipart/mixed; boundary="a"'] },
      parts: [
        { contentType: "text/plain", headers: { "content-type": ["text/plain; charset=utf-8"] }, body: "Hello" },
        { contentType: "application/pkcs7-mime", headers: { "content-type": ["application/pkcs7-mime; smime-type=enveloped-data"] }, body: "binary", decryptionStatus: "skipped" },
      ],
    }));
    const mail = await mailWith({ getFull });
    expect(await mail.structure(7)).toEqual({
      contentType: 'multipart/mixed; boundary="a"',
      parts: [
        { contentType: "text/plain; charset=utf-8", body: "Hello", parts: [] },
        { contentType: "application/pkcs7-mime; smime-type=enveloped-data", decryption: "skipped", parts: [] },
      ],
    });
    expect(getFull).toHaveBeenCalledWith(7, { decrypt: false });
  });

  it("is asked for without the option where Thunderbird does not know it, and fails as it fails otherwise", async () => {
    const getFull = vi.fn(async (_id: number, options?: { decrypt?: boolean }) => {
      if (options !== undefined) {
        throw new Error('Type error for parameter options (Property "decrypt" is unsupported by Thunderbird) for messages.getFull.');
      }
      return { contentType: "text/plain", body: "Hi" };
    });
    const mail = await mailWith({ getFull });
    expect(await mail.structure(3)).toEqual({ contentType: "text/plain", body: "Hi", parts: [] });
    const broken = await mailWith({ getFull: async () => Promise.reject(new Error("Message not found")) });
    await expect(broken.structure(3)).rejects.toThrow("Message not found");
  });

  it("says where it stopped reading a structure nested deeper than is looked at", async () => {
    let full: Record<string, unknown> = { contentType: "application/pgp-encrypted" };
    for (let index = 0; index < 40; index += 1) {
      full = { contentType: "multipart/mixed", parts: [full] };
    }
    const mail = await mailWith({ getFull: async () => full });
    let part = await mail.structure(1);
    let depth = 0;
    while (part.parts[0] !== undefined) {
      part = part.parts[0];
      depth += 1;
    }
    expect(depth).toBe(32);
    expect(part.truncated).toBe(true);
  });
});

describe("the attached message of a forward", () => {
  it("names the original sender only for a forward sent as an attachment", async () => {
    const attached = (subject: string) => ({ contentType: "message/rfc822", name: "a.eml", partName: "2", size: 10, message: { author: "Cold <cold@outreach.example>", subject } });
    let attachments: unknown[] = [attached("Offer")];
    const mail = await mailWith({ listAttachments: async () => attachments });
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBe("Cold <cold@outreach.example>");
    expect(await mail.attachedMessageFrom(1, "Fwd: Look at this")).toBeNull();
    attachments = [attached("Offer"), { contentType: "application/pdf", name: "x.pdf", partName: "3", size: 10 }];
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBeNull();
  });
});
