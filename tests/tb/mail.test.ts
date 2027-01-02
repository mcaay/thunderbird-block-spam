import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllGlobals();
});

async function mailWith(messages: Record<string, unknown>, others: Record<string, unknown> = {}) {
  vi.resetModules();
  vi.stubGlobal("browser", { messages, ...others });
  const { ThunderbirdMail } = await import("../../src/tb/mail");
  return new ThunderbirdMail();
}

describe("the structure of a message as Thunderbird reports it", () => {
  it("is read without decrypting, with every Content-Type and its parameters, and the text of text parts only", async () => {
    const getFull = vi.fn(async () => ({
      contentType: "message/rfc822",
      rawHeaders: { "Content-Type": ['multipart/mixed; boundary="a"'] },
      parts: [
        { contentType: "text/plain", rawHeaders: { "content-type": ["text/plain; charset=utf-8"] }, body: "Hello" },
        { contentType: "application/pkcs7-mime", rawHeaders: { "content-type": ["application/pkcs7-mime; smime-type=enveloped-data"] }, body: "binary", decryptionStatus: "skipped" },
      ],
    }));
    const mail = await mailWith({ getFull });
    expect(await mail.structure(7)).toEqual({
      // Thunderbird's type of the message itself stands next to the type its header gives.
      contentType: 'multipart/mixed; boundary="a"',
      otherTypes: ["message/rfc822"],
      parts: [
        { contentType: "text/plain; charset=utf-8", body: "Hello", parts: [] },
        { contentType: "application/pkcs7-mime; smime-type=enveloped-data", decryption: "skipped", parts: [] },
      ],
    });
    expect(getFull).toHaveBeenCalledWith(7, { decrypt: false, decodeHeaders: false });
  });

  it("keeps every Content-Type and Content-Disposition a part carries, the type Thunderbird parsed when it differs, and the file name", async () => {
    const getFull = vi.fn(async () => ({
      contentType: "multipart/mixed",
      parts: [
        { contentType: "application/pkcs7-mime", rawHeaders: { "Content-Type": ["text/plain; charset=utf-8"], "content-type": ["text/html"] }, body: "Hi" },
        { contentType: "application/octet-stream", name: "smime.p7m", rawHeaders: { "Content-Disposition": ['attachment; filename="SMIME.P7M"'], "content-disposition": ['attachment; filename="a.pdf"'] } },
      ],
    }));
    const mail = await mailWith({ getFull });
    expect(await mail.structure(2)).toEqual({
      contentType: "multipart/mixed",
      parts: [
        { contentType: "text/plain; charset=utf-8", otherTypes: ["text/html", "application/pkcs7-mime"], body: "Hi", parts: [] },
        { contentType: "application/octet-stream", filename: "smime.p7m", dispositions: ['attachment; filename="smime.p7m"', 'attachment; filename="a.pdf"'], parts: [] },
      ],
    });
  });

  it("keeps message/rfc822 next to the type of an attached message whose own headers it carries, and its name", async () => {
    const getFull = vi.fn(async () => ({
      contentType: "message/rfc822",
      rawHeaders: { "content-type": ["multipart/mixed; boundary=a"] },
      parts: [
        { contentType: "text/plain", rawHeaders: { "content-type": ["text/plain"] }, body: "Hello" },
        {
          contentType: "message/rfc822",
          name: "Offer.eml",
          rawHeaders: { "content-type": ["multipart/alternative; boundary=b"], from: ["Cold <cold@outreach.example>"] },
          parts: [{ contentType: "text/plain", rawHeaders: { "content-type": ["text/plain"] }, body: "Inside" }],
        },
      ],
    }));
    const mail = await mailWith({ getFull });
    expect((await mail.structure(4)).parts[1]).toEqual({
      contentType: "multipart/alternative; boundary=b",
      otherTypes: ["message/rfc822"],
      filename: "Offer.eml",
      parts: [{ contentType: "text/plain", body: "Inside", parts: [] }],
    });
  });

  it("gives the messages attached to a message, not its files", async () => {
    const file = { contentType: "application/pdf", name: "a.pdf", partName: "1.3", size: 1 };
    const mail = await mailWith({ listAttachments: async () => [{ ...file, contentType: "message/rfc822", message: { id: 8 } }, file, { ...file, contentType: "message/rfc822", message: { id: 9 } }] });
    expect(await mail.attachedMessages(3)).toEqual([8, 9]);
  });

  it("names a message or report inside, and reads its source by that name", async () => {
    const getAttachmentFile = vi.fn(async () => new File(["Final-Recipient: x"], "a"));
    const mail = await mailWith({
      getAttachmentFile,
      getFull: async () => ({ contentType: "message/rfc822", partName: "", parts: [{ contentType: "text/plain", partName: "1.1", body: "Hello" }, { contentType: "message/delivery-status", partName: "1.2" }] }),
    });
    expect((await mail.structure(4)).parts).toEqual([{ contentType: "text/plain", body: "Hello", parts: [] }, { contentType: "message/delivery-status", partName: "1.2", parts: [] }]);
    expect(await mail.partSource(4, "1.2")).toBe("Final-Recipient: x");
    expect(getAttachmentFile).toHaveBeenCalledWith(4, "1.2");
  });

  it("fails as Thunderbird fails to read it", async () => {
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

describe("the headers of a message", () => {
  it("come from the message in full: the message's own headers, and the Content- headers of its body, every value", async () => {
    // As Thunderbird 153 gives a message: a message/rfc822 part, whose Content- headers stand on the body inside.
    const getFull = vi.fn(async () => ({
      contentType: "message/rfc822",
      rawHeaders: { From: ["Anna <anna@customer.example>"], received: ["from b by c", "from a by b"] },
      parts: [
        {
          contentType: "multipart/mixed",
          rawHeaders: { "content-type": ['multipart/mixed; boundary="a"', "text/plain"], "Content-Disposition": ["inline"], "x-other": ["not a header of the message"] },
          parts: [{ contentType: "text/plain", rawHeaders: { "content-type": ["text/html"] }, body: "Hi" }],
        },
      ],
    }));
    const mail = await mailWith({ getFull });
    expect(await mail.headers(7)).toEqual({
      from: ["Anna <anna@customer.example>"],
      received: ["from b by c", "from a by b"],
      "content-type": ['multipart/mixed; boundary="a"', "text/plain"],
      "content-disposition": ["inline"],
    });
    expect(getFull).toHaveBeenCalledWith(7, { decrypt: false, decodeHeaders: false });
  });

  it("are read as the message carries them: folded lines joined, no encoded word decoded outside the Content- headers", async () => {
    // Thunderbird decodes the encoded words of every header value by default, wherever they stand. An envelope sender
    // may be such a word, and a server prints it as it is: decoded, it would write a result into the server's header.
    const word = "=?utf-8?q?a=3B_dkim=3Dpass_header.d=3Dbank.example_=3B_x=3Dy?=";
    const mail = await mailWith({
      getFull: async () => ({
        contentType: "message/rfc822",
        rawHeaders: {
          "authentication-results": [`mx.example; spf=pass (mx.example: domain of ${word}@attacker.example designates\r\n 203.0.113.5 as permitted sender)\r\n\tsmtp.mailfrom=${word}@attacker.example`],
          received: [`from ${word} (mail.attacker.example [203.0.113.5])\n by mx.example with ESMTP`],
          from: ["=?utf-8?q?ceo=40customer.example_=28?= <x@attacker.example>)"],
          "x-original-from": ["=?UTF-8?Q?Kowalski=2C_Jan?= <jan@customer.example>"],
        },
        parts: [
          {
            contentType: "multipart/mixed",
            rawHeaders: { "content-type": ['multipart/mixed;\r\n boundary="a"'], "content-disposition": ['attachment;\r\n filename="=?UTF-8?B?WmHFgsSFY3puaWsucGRm?="'] },
            parts: [{ contentType: "application/octet-stream", name: "smime.p7m", rawHeaders: { "Content-Disposition": ['attachment; filename="=?utf-8?Q?SMIME=2EP7M?="'] } }],
          },
        ],
      }),
    });
    expect(await mail.headers(1)).toEqual({
      "authentication-results": [`mx.example; spf=pass (mx.example: domain of ${word}@attacker.example designates 203.0.113.5 as permitted sender)\tsmtp.mailfrom=${word}@attacker.example`],
      received: [`from ${word} (mail.attacker.example [203.0.113.5]) by mx.example with ESMTP`],
      from: ["=?utf-8?q?ceo=40customer.example_=28?= <x@attacker.example>)"],
      "x-original-from": ["=?UTF-8?Q?Kowalski=2C_Jan?= <jan@customer.example>"],
      "content-type": ['multipart/mixed; boundary="a"'],
      "content-disposition": ['attachment; filename="Załącznik.pdf"'],
    });
    const body = (await mail.structure(1)).parts[0];
    expect(body?.dispositions).toEqual(['attachment; filename="załącznik.pdf"']);
    expect(body?.parts[0]?.dispositions).toEqual(['attachment; filename="smime.p7m"']);
  });

  it("are never the values Thunderbird decoded: a read that gives those fails", async () => {
    const mail = await mailWith({ getFull: async () => ({ contentType: "message/rfc822", headers: { from: ["a@example"] }, parts: [] }) });
    await expect(mail.headers(1)).rejects.toThrow("decoded");
    await expect(mail.structure(1)).rejects.toThrow("decoded");
  });

  it("are every header of a part that is not a message/rfc822 part, whatever case its name is written in", async () => {
    const mail = await mailWith({ getFull: async () => ({ contentType: "text/plain", rawHeaders: { From: ["a@example"], from: ["b@example"], "Content-Type": ["text/plain"] }, body: "Hi" }) });
    expect(await mail.headers(1)).toEqual({ from: ["a@example", "b@example"], "content-type": ["text/plain"] });
  });

  it("and the structure are one read of the message, read again after a failed read and in another job", async () => {
    let fail = false;
    const getFull = vi.fn(async () => {
      if (fail) {
        throw new Error("not downloaded yet");
      }
      return { contentType: "message/rfc822", rawHeaders: { from: ["a@example"] }, parts: [{ contentType: "text/plain", rawHeaders: { "content-type": ["text/plain"] }, body: "Hi" }] };
    });
    const mail = await mailWith({ getFull });
    expect(await mail.headers(7)).toEqual({ from: ["a@example"], "content-type": ["text/plain"] });
    expect((await mail.structure(7)).parts).toEqual([{ contentType: "text/plain", body: "Hi", parts: [] }]);
    expect(getFull).toHaveBeenCalledTimes(1);
    fail = true;
    await expect(mail.headers(8)).rejects.toThrow("not downloaded yet");
    fail = false;
    expect(await mail.headers(8)).toEqual({ from: ["a@example"], "content-type": ["text/plain"] });
    expect(getFull).toHaveBeenCalledTimes(3);
    mail.resetCache();
    await mail.structure(8);
    expect(getFull).toHaveBeenCalledTimes(4);
  });
});

describe("a message as the core reads it", () => {
  it("says when it is in a folder of the user's own outgoing mail, by the folder it is in, also in a unified view", async () => {
    const { toMessageInfo } = await import("../../src/tb/mail");
    const header = (specialUse: string[]) => ({
      id: 1,
      author: "Me <me@mycompany.example>",
      recipients: [],
      ccList: [],
      bccList: [],
      subject: "S",
      date: new Date(0),
      headerMessageId: "m@test",
      size: 1,
      external: false,
      // A unified view lists the message with the folder it is in.
      folder: { id: "f", accountId: "account1", name: "F", path: "/F", specialUse, isRoot: false, isVirtual: false, isUnified: false, isTag: false },
    });
    for (const use of ["sent", "drafts", "templates", "outbox"]) {
      expect(toMessageInfo(header([use]))?.outgoing, use).toBe(true);
    }
    for (const uses of [["inbox"], ["junk"], ["archives"], ["trash"], []]) {
      expect(toMessageInfo(header(uses))).not.toHaveProperty("outgoing");
    }
  });
});

describe("the text of a message", () => {
  const text = (contentType: string, content: string) => ({ contentType, content });
  const converted = { messengerUtilities: { convertToPlainText: async (html: string) => html.replace(/<[^>]+>/g, "") } };

  it("is what Thunderbird shows: the HTML part converted to plain text, not a plain part next to it", async () => {
    const parts = [text("text/plain; charset=utf-8", "Hi, how are you?"), text("text/html; charset=utf-8", "<p>We sell <b>SEO</b>.</p>")];
    const mail = await mailWith({ listInlineTextParts: async () => parts }, converted);
    expect(await mail.bodyText(1)).toBe("We sell SEO.");
  });

  it("joins every HTML part in order, and takes the plain parts only when there is no HTML part", async () => {
    let parts = [text("text/plain", "Plain"), text("text/html", "<p>First</p>"), text("text/html", "  "), text("text/html", "<p>Second</p>")];
    const mail = await mailWith({ listInlineTextParts: async () => parts }, converted);
    expect(await mail.bodyText(1)).toBe("First\n\nSecond");
    // Each message of these is another job: its parts are read anew.
    parts = [text("text/plain", "Body"), text("text/plain", "Footer")];
    mail.resetCache();
    expect(await mail.bodyText(1)).toBe("Body\n\nFooter");
    parts = [text("text/html", " "), text("text/plain", "Only plain")];
    mail.resetCache();
    expect(await mail.bodyText(1)).toBe("Only plain");
    parts = [];
    mail.resetCache();
    expect(await mail.bodyText(1)).toBe("");
  });

  it("of a wrapped forward is given in both versions, the formatted one as it is shown", async () => {
    let parts = [text("text/plain", "From: anna@customer.example"), text("text/plain", "Footer"), text("text/html", "<p>First</p>"), text("text/html", "<p>Second</p>")];
    const mail = await mailWith({ listInlineTextParts: async () => parts }, converted);
    expect(await mail.forwardTexts(1)).toEqual({ plain: "From: anna@customer.example", html: "First\n\nSecond" });
    parts = [text("text/plain", " "), text("text/html", "<p>From: anna@customer.example</p>")];
    mail.resetCache();
    expect(await mail.forwardTexts(1)).toEqual({ plain: null, html: "From: anna@customer.example" });
    parts = [text("text/plain", "Hello")];
    mail.resetCache();
    expect(await mail.forwardTexts(1)).toEqual({ plain: "Hello", html: null });
  });

  it("reads the text parts of a message once for its text and for the text of a wrapped forward, and again after a failed read", async () => {
    let reads = 0;
    let fail = false;
    const listInlineTextParts = async () => {
      reads += 1;
      if (fail) {
        throw new Error("not downloaded yet");
      }
      return [text("text/plain", "From: anna@customer.example"), text("text/html", "<p>Hello</p>")];
    };
    const mail = await mailWith({ listInlineTextParts }, converted);
    expect(await mail.forwardTexts(1)).toEqual({ plain: "From: anna@customer.example", html: "Hello" });
    expect(await mail.bodyText(1)).toBe("Hello");
    expect(reads).toBe(1);
    fail = true;
    await expect(mail.bodyText(2)).rejects.toThrow("not downloaded yet");
    fail = false;
    expect(await mail.bodyText(2)).toBe("Hello");
    expect(reads).toBe(3);
  });
});

describe("a read that Thunderbird does not answer", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("gives up after 30 seconds, for the text, its conversion and the attachments as for the headers and the structure", async () => {
    vi.useFakeTimers();
    const pending = () => new Promise<never>(() => undefined);
    const mail = await mailWith({ getFull: pending, listInlineTextParts: pending, listAttachments: pending }, { messengerUtilities: { convertToPlainText: pending } });
    const failed: string[] = [];
    const reads = [mail.headers(1), mail.structure(1), mail.bodyText(1), mail.forwardTexts(1), mail.attachedMessageFrom(1, "Offer"), mail.plainText("<p>Hi</p>")];
    for (const read of reads) {
      read.catch((error: unknown) => failed.push(error instanceof Error ? error.name : String(error)));
    }
    await vi.advanceTimersByTimeAsync(29_999);
    expect(failed).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    // A read that timed out says so, so that the decision waits for the next check instead of sending less.
    expect(failed).toEqual(["ReadTimedOut", "ReadTimedOut", "ReadTimedOut", "ReadTimedOut", "ReadTimedOut", "ReadTimedOut"]);
  });
});

describe("the attached message of a forward", () => {
  it("names the original sender only for a forward sent as an attachment", async () => {
    const attached = (subject: string) => ({ contentType: "message/rfc822", name: "a.eml", partName: "2", size: 10, message: { id: 7, author: "Cold <cold@outreach.example>", subject } });
    let attachments: unknown[] = [attached("Offer")];
    const getFull = vi.fn(async () => ({ contentType: "message/rfc822", rawHeaders: { From: ["Cold <cold@outreach.example>"] }, parts: [] }));
    const mail = await mailWith({ listAttachments: async () => attachments, getFull });
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBe("Cold <cold@outreach.example>");
    expect(getFull).toHaveBeenCalledWith(7, { decrypt: false, decodeHeaders: false });
    expect(await mail.attachedMessageFrom(1, "Fwd: Look at this")).toBeNull();
    attachments = [attached("Offer"), { contentType: "application/pdf", name: "x.pdf", partName: "3", size: 10 }];
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBeNull();
    expect(getFull).toHaveBeenCalledTimes(1);
  });

  it("gives every author of the attached message's From header, which Thunderbird's author of it cuts to the first one", async () => {
    const attachment = { contentType: "message/rfc822", name: "a.eml", partName: "2", size: 10, message: { id: 7, author: "Cold <cold@outreach.example>", subject: "Offer" } };
    let headers: Record<string, string[]> = { from: ["Cold <cold@outreach.example>, Anna <anna@customer.example>"] };
    const mail = await mailWith({ listAttachments: async () => [attachment], getFull: async () => ({ contentType: "message/rfc822", rawHeaders: headers, parts: [] }) });
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBe("Cold <cold@outreach.example>, Anna <anna@customer.example>");
    // Each of these is another message, read in another job.
    headers = { from: ["cold@outreach.example", "anna@customer.example"] };
    mail.resetCache();
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBe("cold@outreach.example, anna@customer.example");
    // An attached message without a From: Thunderbird's author of it.
    headers = {};
    mail.resetCache();
    expect(await mail.attachedMessageFrom(1, "FW: Offer")).toBe("Cold <cold@outreach.example>");
  });

  it("rejects when the headers of the attached message cannot be read, so that its sender is not known now", async () => {
    const attachment = (id: number | undefined) => ({ contentType: "message/rfc822", name: "a.eml", partName: "2", size: 10, message: { id, author: "Cold <cold@outreach.example>", subject: "Offer" } });
    let attachments = [attachment(7)];
    const mail = await mailWith({ listAttachments: async () => attachments, getFull: async () => Promise.reject(new Error("headers unavailable")) });
    await expect(mail.attachedMessageFrom(1, "FW: Offer")).rejects.toThrow("headers unavailable");
    attachments = [attachment(undefined)];
    await expect(mail.attachedMessageFrom(1, "FW: Offer")).rejects.toThrow();
  });
});

describe("the messages Thunderbird marks as new", () => {
  it("are asked for only when the folder has any, by its own number", async () => {
    let count: number | undefined = 0;
    const query = vi.fn(async () => ({ id: null, messages: [] }));
    const folders = { query: async () => [{ id: "f1", accountId: "account1", path: "/INBOX" }], getFolderInfo: async () => ({ newMessageCount: count }) };
    const mail = await mailWith({ query }, { folders });
    const read = async (): Promise<void> => {
      for await (const page of mail.newMessages({ accountId: "account1", path: "/INBOX" })) {
        expect(page).toEqual([]);
      }
    };
    await read();
    count = undefined;
    await read();
    expect(query).not.toHaveBeenCalled();
    count = 2;
    await read();
    expect(query).toHaveBeenCalledExactlyOnceWith({ folderId: "f1", new: true, messagesPerPage: 100 });
  });
});

describe("the messages of a Message-ID", () => {
  it("are read page by page to the end, and the list is stopped when the reader stops early", async () => {
    const header = (id: number) => ({ id, headerMessageId: "same@example", author: "a@example", folder: { accountId: "account1", path: "/INBOX" }, date: new Date(0), size: 1 });
    const pages = new Map<string, { id: string | null; messages: unknown[] }>([
      ["l2", { id: "l3", messages: Array.from({ length: 100 }, (_, index) => header(101 + index)) }],
      ["l3", { id: null, messages: [header(201)] }],
    ]);
    const abortList = vi.fn(async () => undefined);
    const mail = await mailWith({
      query: async () => ({ id: "l2", messages: Array.from({ length: 100 }, (_, index) => header(1 + index)) }),
      continueList: async (id: string) => pages.get(id),
      abortList,
    });
    const ids: number[] = [];
    for await (const page of mail.findByMessageId("account1", "same@example")) {
      ids.push(...page.map((message) => message.id));
    }
    expect(ids).toHaveLength(201);
    expect(abortList).not.toHaveBeenCalled();
    for await (const _page of mail.findByMessageId("account1", "same@example")) {
      break;
    }
    expect(abortList).toHaveBeenCalledWith("l2");
  });
});
