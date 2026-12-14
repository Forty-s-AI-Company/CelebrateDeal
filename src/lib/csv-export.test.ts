import { describe, expect, it, vi } from "vitest";
import {
  CSV_UTF8_BOM,
  csvAttachmentFilename,
  csvCell,
  csvDownloadHeaders,
  csvResponse,
  csvStreamResponse,
  csvTaipeiDateTime,
  plainTextExportResponse,
  toCsv,
  type CsvValue,
} from "./csv-export";

// The cell encoders that the exports used before WO-D1, copied verbatim so the
// shared module can be compared against each of them.
const legacyEncoders = {
  invoicesAndPayouts(value: string | number | null | undefined) {
    const raw = String(value ?? "");
    const safe = /^[=+\-@]/.test(raw) ? `'${raw}` : raw;
    return `"${safe.replaceAll('"', '""')}"`;
  },
  electronicInvoices(value: string | number) {
    const raw = String(value);
    const safe = /^[=+\-@]/u.test(raw) ? `'${raw}` : raw;
    return `"${safe.replaceAll('"', '""')}"`;
  },
  liveChat(value: string | boolean) {
    const raw = String(value);
    const safe = /^\s*[=+\-@]/u.test(raw) ? `'${raw}` : raw;
    return `"${safe.replaceAll('"', '""')}"`;
  },
};

const corpus: string[] = [
  "",
  "王小明",
  "plain text",
  "say \"hi\"",
  "a,b",
  "line\nbreak",
  "=1+1",
  "+886912345678",
  "-100",
  "@SUM(A1)",
  "=HYPERLINK(\"https://attacker.example\")",
  " =1+1",
  "\t=1+1",
  "\r\n@SUM(A1)",
  "\u0000=1",
  " safe text",
  "\tleading tab",
  "\rleading cr",
  "100",
  "0.5",
  "2026-12-06T00:00:00.000Z",
  "user@example.test",
  "中=文",
];

describe("csvCell", () => {
  it.each(Object.entries(legacyEncoders))("is never weaker than the previous %s encoder", (_name, legacy) => {
    for (const value of corpus) {
      const before = (legacy as (value: string) => string)(value);
      const after = csvCell(value);
      // Whatever the old encoder neutralised is neutralised identically.
      if (before.startsWith("\"'")) expect(after, JSON.stringify(value)).toBe(before);
      // Values that do not start with whitespace or a control character
      // produce byte-for-byte the same cell as before.
      if (!/^[\s\u0000-\u001f]/u.test(value)) expect(after, JSON.stringify(value)).toBe(before);
    }
  });

  it("matches the previous encoders for numbers, booleans and empty values", () => {
    expect(csvCell(137)).toBe(legacyEncoders.invoicesAndPayouts(137));
    expect(csvCell(-1)).toBe("\"'-1\"");
    expect(csvCell(6.85)).toBe("\"6.85\"");
    expect(csvCell(true)).toBe(legacyEncoders.liveChat(true));
    expect(csvCell(null)).toBe("\"\"");
    expect(csvCell(undefined)).toBe("\"\"");
  });

  it.each([
    ["=1+1", "'=1+1"],
    ["+1", "'+1"],
    ["-1", "'-1"],
    ["@cmd", "'@cmd"],
    [" =1+1", "' =1+1"],
    ["\u00a0=1+1", "'\u00a0=1+1"],
    ["\u0001@x", "'\u0001@x"],
    ["\tplain", "'\tplain"],
    ["\rplain", "'\rplain"],
    ["\r\n@SUM(A1)", "'\r\n@SUM(A1)"],
  ])("prefixes %j with a single quote", (input, expected) => {
    expect(csvCell(input)).toBe(`"${expected}"`);
  });

  // WO-D1 review m3. Invisible characters are built from code points so the
  // test source itself contains no hidden characters.
  const ZWSP = String.fromCharCode(0x200b);
  const ZWNJ = String.fromCharCode(0x200c);
  const ZWJ = String.fromCharCode(0x200d);
  const BOM = String.fromCharCode(0xfeff);
  const DEL = String.fromCharCode(0x7f);

  it.each(["＝1+1", "＋1", "－1", "＠SUM(A1)", " ＝1+1"])("prefixes the full-width formula start %j", (input) => {
    expect(csvCell(input)).toBe(`"'${input}"`);
  });

  it.each([
    ["U+200B", ZWSP],
    ["U+200C", ZWNJ],
    ["U+200D", ZWJ],
    ["U+FEFF", BOM],
    ["DEL", DEL],
  ])("prefixes a value that starts with %s, alone, before text or before a formula", (_name, invisible) => {
    for (const input of [invisible, `${invisible}plain`, `${invisible}=1+1`, `${invisible}＠x`]) {
      expect(csvCell(input), JSON.stringify(input)).toBe(`"'${input}"`);
    }
  });

  it("leaves full-width formula characters and invisible characters inside a value alone", () => {
    for (const input of ["王＝小明", "a－b", "名字＠公司", `王${ZWSP}小明`, `a${DEL}b`]) {
      expect(csvCell(input), JSON.stringify(input)).toBe(`"${input}"`);
    }
  });

  it.each([" safe text", "王=小明", "a-b", "user@example.test", "\nnext line"])("leaves %j as text", (input) => {
    expect(csvCell(input)).toBe(`"${input}"`);
  });

  it("doubles embedded quotes so a value cannot break out of its cell", () => {
    expect(csvCell("a\"b")).toBe("\"a\"\"b\"");
    expect(csvCell("=\"x\"")).toBe("\"'=\"\"x\"\"\"");
  });
});

describe("toCsv", () => {
  const rows: CsvValue[][] = [["名稱", "金額"], ["=x", -2]];

  it("joins with LF by default and CRLF on request, without a trailing break", () => {
    expect(toCsv(rows)).toBe("\"名稱\",\"金額\"\n\"'=x\",\"'-2\"");
    expect(toCsv(rows, { lineEnding: "\r\n" })).toBe("\"名稱\",\"金額\"\r\n\"'=x\",\"'-2\"");
  });
});

describe("download headers", () => {
  it("are private, non-cacheable, nosniff attachments", () => {
    expect(csvDownloadHeaders("orders.csv")).toEqual({
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": "attachment; filename=\"orders.csv\"",
      "Cache-Control": "private, no-store, max-age=0",
      "Pragma": "no-cache",
      "X-Content-Type-Options": "nosniff",
    });
  });

  it("keeps attachment names to safe ASCII", () => {
    expect(csvAttachmentFilename("PAYOUT/../\"unsafe\" name")).toBe("PAYOUT_..__unsafe__name.csv");
    expect(csvAttachmentFilename("報名名單")).toBe("____.csv");
    expect(csvAttachmentFilename("", "payout")).toBe("payout.csv");
    expect(csvAttachmentFilename("invoices.csv")).toBe("invoices.csv");
  });

  it("builds an in-memory response with a UTF-8 BOM", async () => {
    const response = csvResponse([["a"], ["=b"]], "x.csv", { lineEnding: "\r\n" });
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toBe("\"a\"\r\n\"'=b\"");
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
  });

  it("explains a refused download in plain text without caching it", async () => {
    const response = plainTextExportResponse(413, "太多筆", { "Retry-After": "5" });
    expect(response.status).toBe(413);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("private, no-store, max-age=0");
    expect(response.headers.get("retry-after")).toBe("5");
    expect(await response.text()).toBe("太多筆");
  });
});

describe("csvStreamResponse", () => {
  it("streams the BOM, the header and each batch with CRLF line endings", async () => {
    async function* batches() {
      yield [["王小明", "=1+1"]];
      yield [];
      yield [["李小華", 3]];
    }
    const response = csvStreamResponse({ filename: "registrations.csv", header: ["姓名", "值"], batches: batches() });
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(new TextDecoder().decode(bytes)).toBe("\"姓名\",\"值\"\r\n\"王小明\",\"'=1+1\"\r\n\"李小華\",\"3\"\r\n");
    expect(response.headers.get("content-disposition")).toBe("attachment; filename=\"registrations.csv\"");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("reads the source lazily, one batch per pull", async () => {
    const reads: number[] = [];
    async function* batches() {
      for (let index = 0; index < 3; index += 1) {
        reads.push(index);
        yield [[index]];
      }
    }
    const response = csvStreamResponse({ filename: "x.csv", header: ["n"], batches: batches() });
    const reader = response.body!.getReader();
    await reader.read();
    // The stream may pre-pull a little, but never the whole source at once.
    expect(reads.length).toBeLessThan(3);
    await reader.cancel();
  });

  it("fails the download instead of silently truncating when a batch read fails", async () => {
    async function* batches(): AsyncGenerator<CsvValue[][]> {
      yield [["first"]];
      throw new Error("database went away");
    }
    const response = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches() });
    await expect(response.text()).rejects.toThrow("database went away");
  });

  it("reports a mid-stream failure to onError once, and still fails the download if the hook throws", async () => {
    const failure = new Error("database went away");
    async function* batches(): AsyncGenerator<CsvValue[][]> {
      yield [["first"]];
      throw failure;
    }
    const onError = vi.fn();
    const response = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onError });
    await expect(response.text()).rejects.toThrow("database went away");
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(failure);

    async function* failing(): AsyncGenerator<CsvValue[][]> {
      throw failure;
    }
    const throwingHook = vi.fn(() => {
      throw new Error("logger down");
    });
    const second = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: failing(), onError: throwingHook });
    await expect(second.text()).rejects.toThrow("database went away");
    expect(throwingHook).toHaveBeenCalledTimes(1);
  });

  it("does not call onError for a download that completes", async () => {
    async function* batches() {
      yield [["only"]];
    }
    const onError = vi.fn();
    await csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onError }).text();
    expect(onError).not.toHaveBeenCalled();
  });

  it("stops the source when the client cancels", async () => {
    const finished = vi.fn();
    async function* batches() {
      try {
        for (;;) yield [["row"]];
      } finally {
        finished();
      }
    }
    const response = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches() });
    const reader = response.body!.getReader();
    await reader.read();
    await reader.read();
    await reader.cancel();
    expect(finished).toHaveBeenCalled();
  });

  describe("onSettled (A15-03)", () => {
    it("is called once after the last row of a complete download, not before", async () => {
      const onSettled = vi.fn();
      async function* batches() {
        yield [["a"]];
        yield [["b"]];
      }
      const reader = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onSettled }).body!.getReader();
      await reader.read();
      await reader.read();
      await reader.read();
      expect(onSettled).not.toHaveBeenCalled();
      expect((await reader.read()).done).toBe(true);
      expect(onSettled).toHaveBeenCalledTimes(1);
    });

    it("is called once when a batch read fails, after onError", async () => {
      const calls: string[] = [];
      async function* batches(): AsyncGenerator<CsvValue[][]> {
        yield [["a"]];
        throw new Error("database went away");
      }
      const response = csvStreamResponse({
        filename: "x.csv",
        header: ["v"],
        batches: batches(),
        onError: () => calls.push("error"),
        onSettled: () => calls.push("settled"),
      });
      await expect(response.text()).rejects.toThrow("database went away");
      expect(calls).toEqual(["error", "settled"]);
    });

    it("is called once when the client cancels, without reporting a failure", async () => {
      const onSettled = vi.fn();
      const onError = vi.fn();
      async function* batches() {
        for (;;) yield [["row"]];
      }
      const reader = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onError, onSettled }).body!.getReader();
      await reader.read();
      await reader.read();
      await reader.cancel();
      await reader.cancel();
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    it("is called when the client cancels while a batch is still being read, and logs no failure", async () => {
      const onSettled = vi.fn();
      const onError = vi.fn();
      let finishRead: () => void = () => undefined;
      async function* batches() {
        yield [["first"]];
        await new Promise<void>((resolve) => {
          finishRead = resolve;
        });
        yield [["late"]];
      }
      const reader = csvStreamResponse({ filename: "x.csv", header: ["v"], batches: batches(), onError, onSettled }).body!.getReader();
      await reader.read();
      await reader.read();
      const pending = reader.read();
      await Promise.resolve();
      const cancelled = reader.cancel();
      finishRead();
      await cancelled;
      await pending.catch(() => undefined);
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(onError).not.toHaveBeenCalled();
    });

    it("ignores a throwing hook", async () => {
      async function* batches() {
        yield [["a"]];
      }
      const text = await csvStreamResponse({
        filename: "x.csv",
        header: ["v"],
        batches: batches(),
        onSettled: () => {
          throw new Error("hook failed");
        },
      }).text();
      // Response.text() drops the BOM when it decodes.
      expect(text).toBe('"v"\r\n"a"\r\n');
    });
  });

  it("starts with the BOM so the header text is decoded correctly", () => {
    expect(CSV_UTF8_BOM).toBe("\uFEFF");
  });
});

describe("csvTaipeiDateTime", () => {
  it("formats in Taiwan time as a spreadsheet-friendly timestamp", () => {
    expect(csvTaipeiDateTime(new Date("2026-12-05T16:30:05.000Z"))).toBe("2026-12-06 00:30:05");
    expect(csvTaipeiDateTime(null)).toBe("");
  });
});
