/**
 * onlyjobs-y0hq adversarial, real dependencies: the REAL OpenAI SDK (only fetch is faked, so SDK-internal
 * retries are counted) and the REAL emailService (only Resend is faked).
 */
import fs from "fs";
import os from "os";
import path from "path";

const mockFetch = jest.fn();
const mockSend = jest.fn();

jest.mock("openai", () => {
  const actual = jest.requireActual("openai");
  class Wired extends actual.OpenAI {
    constructor(opts: any = {}) { super({ ...opts, apiKey: "sk-test", fetch: (...a: any[]) => mockFetch(...a) }); }
  }
  const out: any = { __esModule: true };
  for (const k of Object.getOwnPropertyNames(actual)) if (!["__esModule", "length", "name", "prototype"].includes(k)) out[k] = actual[k];
  out.default = Wired;
  out.OpenAI = Wired;
  return out;
});
jest.mock("resend", () => ({ Resend: jest.fn(() => ({ emails: { send: (...a: any[]) => mockSend(...a) } })) }));

process.env.OPENAI_API_KEY = "sk-test";
process.env.RESEND_API_KEY = "re_test";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseUserCV } = require("../services/userService");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { sendAdminCvUploadFailureEmail } = require("../services/emailService");

function makePdf(lines: string[]): Buffer {
  const content = "BT /F1 10 Tf 40 750 Td 12 TL " + lines.map((l) => `(${l}) Tj T*`).join(" ") + " ET";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  // the extractor now receives a plain Uint8Array copy; the comment padding is kept as a harmless safety margin
  let pdf = "%PDF-1.4\n%" + "x".repeat(9000) + "\n";
  const offs: number[] = [];
  objs.forEach((o, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n` + offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("");
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}
const PDF = makePdf(Array.from({ length: 12 }, (_, i) => `Line ${i} Jane Doe senior TypeScript engineer with Node and MongoDB experience`));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "y0hq-w-"));
let n = 0;
const cv = () => { const p = path.join(dir, `cv-${n++}.pdf`); fs.writeFileSync(p, PDF); return p; };
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

jest.setTimeout(60000);
beforeEach(() => { mockFetch.mockReset(); mockSend.mockReset(); delete process.env.CV_PARSER_TIMEOUT_MS; });

const hang = (_url: any, init: any) => new Promise((_res, rej) => {
  init.signal.addEventListener("abort", () => { const e = new Error("This operation was aborted"); e.name = "AbortError"; rej(e); });
});
const http = (status: number) => async () => new Response(JSON.stringify({ error: { message: "x" } }), { status, headers: { "content-type": "application/json", "retry-after-ms": "1" } });

describe("R1 wire-level attempt count (real SDK)", () => {
  it("R1 a genuinely hung request: exactly 2 HTTP attempts, then transient", async () => {
    process.env.CV_PARSER_TIMEOUT_MS = "100";
    mockFetch.mockImplementation(hang);
    await expect(parseUserCV(cv())).rejects.toMatchObject({ code: "transient" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([429, 500, 503])("R1 persistent HTTP %i: exactly 2 HTTP attempts", async (s) => {
    mockFetch.mockImplementation(http(s));
    await expect(parseUserCV(cv())).rejects.toMatchObject({ code: "transient" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("R1 network failure: exactly 2 HTTP attempts", async () => {
    mockFetch.mockImplementation(async () => { throw new TypeError("fetch failed"); });
    await expect(parseUserCV(cv())).rejects.toMatchObject({ code: "transient" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401])("R1 HTTP %i: exactly 1 HTTP attempt", async (s) => {
    mockFetch.mockImplementation(http(s));
    await expect(parseUserCV(cv())).rejects.toBeDefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe("R5 real sendAdminCvUploadFailureEmail contract (Resend faked)", () => {
  const details = { userId: "abc123", userEmail: "someone@example.test", outcome: "transient", fileType: "application/pdf", errorClass: "APIConnectionTimeoutError", errorMessage: "Request timed out." };

  it("sends exactly one email carrying the details, resolves true", async () => {
    mockSend.mockResolvedValue({ data: { id: "1" }, error: null });
    await expect(sendAdminCvUploadFailureEmail(details)).resolves.toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const payload = JSON.stringify(mockSend.mock.calls[0][0]);
    for (const v of ["abc123", "someone@example.test", "transient", "APIConnectionTimeoutError", "Request timed out."]) expect(payload).toContain(v);
    expect(JSON.stringify(mockSend.mock.calls[0][0].to)).not.toContain("someone@example.test");
  });

  it("Resend resolving {error} -> false, not success", async () => {
    mockSend.mockResolvedValue({ data: null, error: { message: "nope", name: "validation_error" } });
    await expect(sendAdminCvUploadFailureEmail(details)).resolves.toBe(false);
  });

  it("Resend rejecting -> resolves false, does not throw", async () => {
    mockSend.mockRejectedValue(new Error("network"));
    await expect(sendAdminCvUploadFailureEmail(details)).resolves.toBe(false);
  });
});
