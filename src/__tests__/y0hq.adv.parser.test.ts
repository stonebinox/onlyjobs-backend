/** onlyjobs-y0hq adversarial: R1 (retries), R2 (model), R3 (timeout). */
import fs from "fs";
import os from "os";
import path from "path";

const mockCreate = jest.fn();

jest.mock("openai", () => {
  const actual = jest.requireActual("openai");
  const Ctor: any = jest.fn(() => ({ chat: { completions: { create: mockCreate } } }));
  // keep the real error classes reachable both as named exports and as statics (OpenAI.APIError)
  Object.assign(Ctor, actual.OpenAI);
  const out: any = { __esModule: true };
  for (const k of Object.getOwnPropertyNames(actual)) if (k !== "__esModule" && !["length", "name", "prototype"].includes(k)) out[k] = actual[k];
  out.default = Ctor;
  out.OpenAI = Ctor;
  return out;
});
jest.mock("resend", () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn() } })) }));
jest.mock("posthog-node", () => ({ PostHog: jest.fn(() => ({ capture: jest.fn(), shutdown: jest.fn() })) }));

process.env.GPT_MODEL = "gpt-4.1-some-other-model"; // set BEFORE the service loads
process.env.OPENAI_API_KEY = "sk-test";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sdk = require("openai");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseUserCV, CvParseError } = require("../services/userService");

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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "y0hq-p-"));
let n = 0;
const cv = () => { const p = path.join(dir, `cv-${n++}.pdf`); fs.writeFileSync(p, PDF); return p; };
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const PARSED = { name: "Jane", resume: { summary: "Senior engineer", skills: ["TypeScript (9/10)"], experience: ["X"], education: [] }, preferences: {} };
const ok = () => ({ choices: [{ message: { role: "assistant", content: JSON.stringify(PARSED) }, finish_reason: "stop" }] });
const apiErr = (status: number) => sdk.APIError.generate(status, { error: { message: `status ${status}` } }, `status ${status}`, new Headers());

const run = async (p = cv()) => { try { return { value: await parseUserCV(p), error: undefined as any }; } catch (error: any) { return { value: undefined, error }; } };

beforeEach(() => {
  mockCreate.mockReset();
  delete process.env.CV_PARSER_MODEL;
  delete process.env.CV_PARSER_TIMEOUT_MS;
});
jest.setTimeout(30000);

describe("R1 retries on real SDK errors", () => {
  it("R1.0 premise: real APIConnectionTimeoutError has name 'Error'", () => {
    const e = new sdk.APIConnectionTimeoutError();
    expect(e.name).toBe("Error");
    expect(e).toBeInstanceOf(sdk.APIConnectionError);
  });

  const retryable: [string, () => any][] = [
    ["APIConnectionTimeoutError", () => new sdk.APIConnectionTimeoutError()],
    ["APIConnectionError", () => new sdk.APIConnectionError({ message: "Connection error." })],
    ["429", () => apiErr(429)],
    ["500", () => apiErr(500)],
    ["502", () => apiErr(502)],
    ["503", () => apiErr(503)],
    ["504", () => apiErr(504)],
  ];

  it.each(retryable)("R1 %s once then ok -> resolves after exactly 2 calls", async (_n, make) => {
    mockCreate.mockRejectedValueOnce(make()).mockResolvedValue(ok());
    const r = await run();
    expect(r.error).toBeUndefined();
    expect(r.value.resume.summary).toBe("Senior engineer");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it.each(retryable)("R1 %s always -> CvParseError transient after exactly 2 calls", async (_n, make) => {
    mockCreate.mockImplementation(() => Promise.reject(make()));
    const r = await run();
    expect(r.error).toBeInstanceOf(CvParseError);
    expect(r.error.code).toBe("transient");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 403, 404, 422])("R1 %i -> exactly 1 call, not transient", async (status) => {
    mockCreate.mockImplementation(() => Promise.reject(apiErr(status)));
    const r = await run();
    expect(r.error).toBeDefined();
    expect(r.error.code).not.toBe("transient");
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("R1 plain Error('boom') -> 1 call, not transient", async () => {
    mockCreate.mockImplementation(() => Promise.reject(new Error("boom")));
    const r = await run();
    expect(r.error).toBeDefined();
    expect(r.error.code).not.toBe("transient");
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it("R1 timeout then 401 -> 2 calls, not transient", async () => {
    mockCreate.mockRejectedValueOnce(new sdk.APIConnectionTimeoutError()).mockImplementation(() => Promise.reject(apiErr(401)));
    const r = await run();
    expect(r.error).toBeDefined();
    expect(r.error.code).not.toBe("transient");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  it("R1 retry budget is per call, not per process", async () => {
    mockCreate.mockImplementation(() => Promise.reject(new sdk.APIConnectionTimeoutError()));
    await run();
    await run();
    expect(mockCreate).toHaveBeenCalledTimes(4);
  });
});

function load() {
  let mod: any;
  jest.isolateModules(() => { mod = require("../services/userService"); });
  return mod;
}

describe("R2 model selection", () => {
  const body = () => mockCreate.mock.calls[0][0];

  it("R2 default: gpt-5-mini/minimal/json_object despite GPT_MODEL (set before load)", async () => {
    mockCreate.mockResolvedValue(ok());
    await parseUserCV(cv());
    expect(body().model).toBe("gpt-5-mini");
    expect(body().reasoning_effort).toBe("minimal");
    expect(body().response_format).toEqual({ type: "json_object" });
  });

  it("R2 GPT_MODEL changed at runtime does not affect CV parsing (fresh load too)", async () => {
    const prev = process.env.GPT_MODEL;
    process.env.GPT_MODEL = "o3-pro";
    mockCreate.mockResolvedValue(ok());
    await load().parseUserCV(cv());
    process.env.GPT_MODEL = prev;
    expect(body().model).toBe("gpt-5-mini");
  });

  it("R2 retry request uses the same model settings", async () => {
    mockCreate.mockRejectedValueOnce(new sdk.APIConnectionTimeoutError()).mockResolvedValue(ok());
    await parseUserCV(cv());
    const second = mockCreate.mock.calls[1][0];
    expect(second.model).toBe("gpt-5-mini");
    expect(second.reasoning_effort).toBe("minimal");
    expect(second.response_format).toEqual({ type: "json_object" });
  });

  it("R2 CV_PARSER_MODEL=gpt-4o-mini: that model, no reasoning_effort KEY, json_object", async () => {
    process.env.CV_PARSER_MODEL = "gpt-4o-mini";
    mockCreate.mockResolvedValue(ok());
    await load().parseUserCV(cv());
    expect(body().model).toBe("gpt-4o-mini");
    expect(Object.keys(body())).not.toContain("reasoning_effort");
    expect(body().response_format).toEqual({ type: "json_object" });
  });
});

describe("R3 timeout request option", () => {
  const opts = (i = 0) => mockCreate.mock.calls[i][1];

  it("R3 default 40000", async () => {
    mockCreate.mockResolvedValue(ok());
    await parseUserCV(cv());
    expect(opts()?.timeout).toBe(40000);
  });

  it("R3 env read per call", async () => {
    mockCreate.mockResolvedValue(ok());
    process.env.CV_PARSER_TIMEOUT_MS = "55000";
    await parseUserCV(cv());
    process.env.CV_PARSER_TIMEOUT_MS = "61000";
    await parseUserCV(cv());
    delete process.env.CV_PARSER_TIMEOUT_MS;
    await parseUserCV(cv());
    expect([opts(0).timeout, opts(1).timeout, opts(2).timeout]).toEqual([55000, 61000, 40000]);
  });

  it.each(["abc", "0", "-5", "", "  ", "NaN", "Infinity"])("R3 invalid %j -> 40000", async (v) => {
    process.env.CV_PARSER_TIMEOUT_MS = v;
    mockCreate.mockResolvedValue(ok());
    await parseUserCV(cv());
    expect(opts()?.timeout).toBe(40000);
  });

  it("R3 retry attempt also carries the timeout", async () => {
    process.env.CV_PARSER_TIMEOUT_MS = "55000";
    mockCreate.mockRejectedValueOnce(new sdk.APIConnectionTimeoutError()).mockResolvedValue(ok());
    await parseUserCV(cv());
    expect(opts(1)?.timeout).toBe(55000);
  });
});
