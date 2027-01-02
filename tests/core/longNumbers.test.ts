import { describe, expect, it } from "vitest";
import { BODY_LIMIT, buildPayload, withoutSecrets } from "../../src/core/payload";

// Made-up numbers: the account and card numbers are the published examples of their formats.
const NBSP = "\u00a0";
const NARROW = "\u202f";
const THIN = "\u2009";

describe("long numbers written in groups", () => {
  it("replaces bank accounts, with and without the letters of the country, however they are grouped", () => {
    const groups = ["PL61", "1090", "1014", "0000", "0712", "1981", "2874"];
    for (const separator of ["", " ", "-", NBSP, NARROW, THIN, "\u200b", "  ", " - ", "\u2011", "\t", "\n"]) {
      expect(withoutSecrets(`Konto: ${groups.join(separator)}, Bank`), JSON.stringify(separator)).toBe("Konto: [number], Bank");
    }
    for (const separator of ["", " ", "-", NBSP, NARROW, THIN]) {
      expect(withoutSecrets(`Konto: ${groups.join(separator).slice(2)}, Bank`), JSON.stringify(separator)).toBe("Konto: [number], Bank");
    }
    // Wrapped by a line break, also in a quoted text, and with the letters set apart.
    expect(withoutSecrets("Konto PL61 1090 1014 0000\n0712 1981 2874.")).toBe("Konto [number].");
    expect(withoutSecrets("> Konto 61 1090 1014 0000 0712\r\n> 1981 2874\n> Dziękuję")).toBe("> Konto [number]\n> Dziękuję");
    expect(withoutSecrets("PL 61 1090 1014 0000 0712 1981 2874")).toBe("[number]");
    expect(withoutSecrets("(61 10901014 0000071219812874)")).toBe("([number])");
    // Other countries, also with letters in the number, in small letters and too short for a token.
    for (const iban of ["DE89 3704 0044 0532 0130 00", "GB29 NWBK 6016 1331 9268 19", "NL91ABNA0417164300", "NL91 ABNA 0417 1643 00", "NO9386011117947", "BE68 5390 0754 7034", "fr14 2004 1010 0505 0001 3m02 606"]) {
      expect(withoutSecrets(`IBAN: ${iban} (BIC)`), iban).toBe("IBAN: [number] (BIC)");
    }
    // An account with a slip of the pen in it is a long number still.
    expect(withoutSecrets("62 1090 1014 0000 0712 1981 2874")).toBe("[number]");
    expect(withoutSecrets("PL62 1090 1014 0000 0712 1981 2874")).toBe("PL62 [number]");
  });

  it("replaces card numbers", () => {
    for (const card of ["4111 1111 1111 1111", "4111-1111-1111-1111", "4111111111111111", "3782 822463 10005", "4111 - 1111 - 1111 - 1111", "5555 5555\n5555 4444", `4111${NBSP}1111${NBSP}1111${NBSP}1111`]) {
      expect(withoutSecrets(`Card ${card}, valid 12/28`), card).toBe("Card [number], valid 12/28");
    }
    expect(withoutSecrets("4111 1111 1111 1111 12/28")).toBe("[number] 12/28");
    expect(withoutSecrets("4111111111111111,12/28")).toBe("[number],12/28");
  });

  it("replaces phone numbers and other long numbers in groups", () => {
    for (const phone of [
      "601 234 567", "601-234-567", "601.234.567", "22 123 45 67", "22 123-45-67", "030 1234567", "030/1234567", "22/123 45 67", "06 12 34 56 78", "06.12.34.56.78", "07700 900123", "415-555-2671", "415.555.2671", "1 800 555 0199",
      "123-456-32-18", "302-1234567-1234567", "078-05-1120", "2221 0000 1234", `601${NBSP}234${NBSP}567`, "48 601 234 567",
    ]) {
      expect(withoutSecrets(`Call ${phone} now`), phone).toBe("Call [number] now");
    }
    expect(withoutSecrets("Call +48 601 234 567, +33 6 12 34 56 78 or +44 (0)20 7946 0958.")).toBe("Call +[number], +[number] or +[number].");
    expect(withoutSecrets("tel. (22) 123 45 67, (+48) 601 234 567 and (415) 555-2671")).toBe("tel. [number], [number] and [number]");
    expect(withoutSecrets("601 234 567 8:00-16:00, 601 234 567 9-17")).toBe("[number] 8:00-16:00, [number] 9-17");
    expect(withoutSecrets("601234567,602345678")).toBe("[number],[number]");
    expect(withoutSecrets("In 2026 601 234 567")).toBe("In 2026 [number]");
    expect(withoutSecrets("Faktura z 2026-12-01 601 234 567")).toBe("Faktura z 2026-12-01 [number]");
  });

  it("leaves dates, amounts, versions, addresses and short numbers as they are", () => {
    for (const kept of [
      "Suma 1 234 567,50 zł", "Suma 601 234 567,50", "Total 12 345 678.90 USD", "Total $1,234,567.50", "€ 125 000 000 for you", "150 000 000 dollars", "USD 250 300 400 is yours", "Jackpot: 150 000 000!", "Population 8 234 567 890",
      "1.234.567,00 €", "601.234.567 EUR", "od 100 000-150 000 zł", "10 000\u201312 000 zł", "Salary 10000-20000, 9500-12000", "Zamówienie 12345 1 250,00 zł",
      "2026-12-01 14:30", "2026-12-01 14:30:15", "01.12.2026 08:15", "01/12/2026 - 05/12/2026", "01.05.26 06.05.26 07.05.26", "05.12-08.12.2026", "FV 12/2026/0045", "FV/123/12/2026", "Nature 580 (2020) 123-127", "2026-12-01 2026-12-05", "2024 2025", "2023 2024 2025 2026", "2019-2024", "14:30 15:45 16:00",
      "Chrome 120.0.6099.130, Windows 10.0.19045.4780, version 153.7.0", "192.168.100.200 and 10.0.0.1", "192.168.100.200:8080",
      "00-950 Warszawa", "ul. Prosta 12 00-950 Warszawa", "Beverly Hills, CA 90210-1234", "5 10 15 20 25 30 35", "Lotto 3 12 24 31 40 49", "3-12-24-31-40-49", "1 2 3 4 5 6 7 8 9 10 11 12",
      "12, 345, 678, 901", "120\t340\t560\t780", "120  340  560  780", "| 120 | 340 | 560 | 780 |", "120\n340\n560\n780", "5 120 3 450 12 300", "1500 2300", "Rooms 101 102", "Order 12345 from 2026", "300 companies, 90 days", "9 001 2015",
    ]) {
      expect(withoutSecrets(kept), kept).toBe(kept);
    }
  });

  it("looks at the subject and the paths of links in the same way", () => {
    const payload = buildPayload({ from: "a@b.example", replyTo: null, to: [], subject: "Przelew na PL61 1090 1014 0000 0712 1981 2874", date: 0, body: "https://ex.example/pay/4111-1111-1111-1111/2026-12-01" });
    expect(payload).toContain("Subject: Przelew na [number]\n");
    expect(payload.endsWith("https://ex.example/pay/[number]/2026-12-01")).toBe(true);
    expect(withoutSecrets("https://ex.example/call/601%20234%20567")).toBe("https://ex.example/call/[number]");
    expect(withoutSecrets("https://ex.example/iban/NL91ABNA0417164300")).toMatch(/^https:\/\/ex\.example\/iban\/\[(?:number|removed)\]$/);
  });

  it("costs no more than reading the text, whatever it holds", () => {
    const size = BODY_LIMIT * 4;
    const fill = (part: string): string => part.repeat(Math.ceil(size / part.length));
    for (const hostile of ["1", "1 ", "12 ", "123 ", "1234 ", "4111 1111 1111 1111 ", "PL61 ", "PL61", "1-", "1.", "+1 ", "(1)", "0/1", "1 234 ", "1 234-", "2026-12-01 ", "1\n", "1\u200b", "- ", "pass: ", "pass:", "https://x.example/reset/a@", "@a.", "reset-", "/a1"]) {
      for (const text of [fill(hostile), `https://x.example/${fill(hostile)}`]) {
        const started = performance.now();
        withoutSecrets(text);
        expect(performance.now() - started, JSON.stringify(text.slice(0, 40))).toBeLessThan(1500);
      }
    }
  });
});

describe("codes and addresses in the path of a link, and short labels of a password", () => {
  it("removes a short code after a segment that names what it is for", () => {
    for (const [link, result] of [
      ["https://ex.example/reset/AbCdEf12", "https://ex.example/reset/[removed]"],
      ["https://ex.example/password-reset/x7k2m9/confirm", "https://ex.example/password-reset/[removed]/confirm"],
      ["https://ex.example/verify/AB12-CD34", "https://ex.example/verify/[removed]"],
      ["https://ex.example/invite/QXZKRT", "https://ex.example/invite/[removed]"],
      ["https://ex.example/verify/4821", "https://ex.example/verify/[number]"],
      ["https://ex.example/resetPassword/AbCdEf12", "https://ex.example/resetPassword/[removed]"],
    ] as const) {
      expect(withoutSecrets(link), link).toBe(result);
    }
    for (const kept of ["https://ex.example/reset/password", "https://ex.example/login/step2", "https://ex.example/shop/iPhone15", "https://ex.example/authors/john1985", "https://ex.example/blog/10-ways-to-reset-your-password", "https://ex.example/verify/your-account-now", "https://t.example/AbC123"]) {
      expect(withoutSecrets(kept), kept).toBe(kept);
    }
  });

  it("removes a mail address from the path of a link", () => {
    expect(withoutSecrets("https://ex.example/unsubscribe/jan.kowalski@gmail.com/now")).toBe("https://ex.example/unsubscribe/[removed]/now");
    expect(withoutSecrets("https://ex.example/u/jan.kowalski%40gmail.com")).toBe("https://ex.example/u/[removed]");
    for (const kept of ["https://medium.com/@jan/story", "https://ex.example/img/photo@2x.png", "https://ex.example/npm/pkg@1.2.3"]) {
      expect(withoutSecrets(kept), kept).toBe(kept);
    }
  });

  it("replaces a password after a short label", () => {
    expect(withoutSecrets("login: jan, pass: Kot123")).toBe("login: jan, pass: [removed]");
    expect(withoutSecrets("PWD=qwerty passphrase: correct-horse")).toBe("PWD=[removed] passphrase: [removed]");
    for (const kept of ["Your pass is ready", "Ski pass: from 20 EUR", "Boarding pass: Warsaw", "We pass 2026 on"]) {
      expect(withoutSecrets(kept), kept).toBe(kept);
    }
  });
});
