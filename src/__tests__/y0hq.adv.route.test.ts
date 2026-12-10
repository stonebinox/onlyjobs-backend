/** onlyjobs-y0hq adversarial: R4 (503), R5 (owner alert), R6 (success). Real PDF extraction; openai + emailService mocked. */
import fs from "fs";
import path from "path";
import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import request from "supertest";

const mockCreate = jest.fn();
const mockAlert = jest.fn();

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
jest.mock("../services/emailService", () => {
  const actual = jest.requireActual("../services/emailService");
  const out: any = { __esModule: true };
  for (const k of Object.keys(actual)) out[k] = typeof actual[k] === "function" ? jest.fn().mockResolvedValue(true) : actual[k];
  out.sendAdminCvUploadFailureEmail = (...a: any[]) => mockAlert(...a);
  return out;
});

process.env.JWT_SECRET = "test";
process.env.OPENAI_API_KEY = "sk-test";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const sdk = require("openai");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const app = require("../app").default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const User = require("../models/User").default;
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { hasMeaningfulResume } = require("../utils/resumePredicate");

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
const SHORT_PDF = makePdf(["hi"]);

const UPLOADS = path.join(process.cwd(), "uploads");
const listFiles = (d: string): string[] =>
  !fs.existsSync(d) ? [] : fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? listFiles(path.join(d, e.name)) : [path.join(d, e.name)]).sort();

const ok = (content = JSON.stringify({ name: "Jane", resume: { summary: "Brand new summary", skills: ["Go (8/10)"], experience: ["New job"], education: ["BSc"] }, preferences: { jobTypes: ["Full-time"], location: ["Remote"], remoteOnly: true, minSalary: 0, industries: [] } })) =>
  ({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }] });
const timeout = () => Promise.reject(new sdk.APIConnectionTimeoutError());
const settle = () => new Promise((r) => setTimeout(r, 150));

async function makeUser() {
  const id = new mongoose.Types.ObjectId();
  const email = `u-${id}@example.test`;
  await User.create({
    _id: id, email, password: "x", name: "Old Name", isVerified: true,
    resume: { summary: "Old summary", skills: ["Java"], experience: ["Old job"], education: ["Old school"] },
    preferences: { jobTypes: ["Contract"], location: ["Berlin"], remoteOnly: false, minSalary: 5, industries: ["Fin"], minScore: 70, matchingEnabled: true },
  });
  return { id: String(id), email, token: jwt.sign({ id: String(id) }, "test") };
}
const raw = (id: string) => User.collection.findOne({ _id: new mongoose.Types.ObjectId(id) });
const upload = (token: string, buf: Buffer = PDF, name = "cv.pdf", type = "application/pdf") =>
  request(app).post("/api/users/cv").set("Authorization", `Bearer ${token}`).attach("file", buf, { filename: name, contentType: type });

const expect503 = (res: any) => {
  expect(res.status).toBe(503);
  expect(res.body).toEqual({ success: false, code: "transient", retryable: true, message: expect.any(String) });
  expect(res.body.message).toMatch(/try[^.]*again|retry/i);
};

jest.setTimeout(30000);
beforeEach(() => {
  mockCreate.mockReset();
  mockAlert.mockReset();
  mockAlert.mockResolvedValue(true);
});
afterEach(() => jest.useRealTimers());

describe("R4 transient route response", () => {
  it("R4 persistent timeout -> exact 503 body, 2 calls, doc unchanged, no temp file", async () => {
    const u = await makeUser();
    const before = JSON.stringify(await raw(u.id));
    const files = listFiles(UPLOADS);
    mockCreate.mockImplementation(timeout);
    const res = await upload(u.token);
    expect503(res);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    await settle();
    expect(JSON.stringify(await raw(u.id))).toBe(before);
    expect(listFiles(UPLOADS)).toEqual(files);
  });
});

describe("R5 owner alert", () => {
  it("R5 one alert with the right details; user doc not written", async () => {
    const u = await makeUser();
    const before = JSON.stringify(await raw(u.id));
    mockCreate.mockImplementation(timeout);
    await upload(u.token);
    await settle();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    const d = mockAlert.mock.calls[0][0];
    expect(d).toEqual({ userId: u.id, userEmail: u.email, outcome: "transient", fileType: expect.any(String), errorClass: expect.any(String), errorMessage: expect.any(String) });
    expect(typeof d.userId).toBe("string");
    expect(d.fileType).toMatch(/pdf/i);
    expect(d.errorMessage.length).toBeGreaterThan(0);
    expect(JSON.stringify(await raw(u.id))).toBe(before);
  });

  it("R5 errorClass names the underlying SDK error (not 'Error' / wrapper)", async () => {
    const u = await makeUser();
    mockCreate.mockImplementation(timeout);
    await upload(u.token);
    await settle();
    expect(mockAlert.mock.calls[0][0].errorClass).toBe("APIConnectionTimeoutError");
  });

  it("R5 same user twice within the hour -> one alert; other user gets own", async () => {
    const a = await makeUser();
    const b = await makeUser();
    mockCreate.mockImplementation(timeout);
    expect503(await upload(a.token));
    expect503(await upload(a.token));
    await settle();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect503(await upload(b.token));
    await settle();
    expect(mockAlert).toHaveBeenCalledTimes(2);
    expect(mockAlert.mock.calls[1][0].userId).toBe(b.id);
  });

  it("R5 concurrent failures of one user -> one alert", async () => {
    const u = await makeUser();
    mockCreate.mockImplementation(timeout);
    await Promise.all([upload(u.token), upload(u.token), upload(u.token)]);
    await settle();
    expect(mockAlert).toHaveBeenCalledTimes(1);
  });

  it("R5 window boundary: suppressed at +59min, alerts again at +61min", async () => {
    const u = await makeUser();
    mockCreate.mockImplementation(timeout);
    const t0 = Date.now();
    jest.useFakeTimers({ now: t0, doNotFake: ["nextTick", "setImmediate", "clearImmediate", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "queueMicrotask", "hrtime", "performance"] });
    await upload(u.token);
    await settle();
    jest.setSystemTime(t0 + 59 * 60_000);
    await upload(u.token);
    await settle();
    expect(mockAlert).toHaveBeenCalledTimes(1);
    jest.setSystemTime(t0 + 61 * 60_000);
    await upload(u.token);
    await settle();
    expect(mockAlert).toHaveBeenCalledTimes(2);
  });

  const broken: [string, () => any][] = [
    ["rejects", () => Promise.reject(new Error("resend down"))],
    ["throws synchronously", () => { throw new Error("sync boom"); }],
    ["returns false", () => Promise.resolve(false)],
    ["never settles", () => new Promise(() => {})],
  ];
  it.each(broken)("R5 alert %s -> response is still the same 503, doc untouched", async (_n, impl) => {
    const u = await makeUser();
    const before = JSON.stringify(await raw(u.id));
    mockAlert.mockImplementation(impl);
    mockCreate.mockImplementation(timeout);
    const res = await upload(u.token).timeout(8000);
    expect503(res);
    expect(mockAlert).toHaveBeenCalledTimes(1);
    await settle();
    expect(JSON.stringify(await raw(u.id))).toBe(before);
  });

  it("R5 unreadable (422) does not alert", async () => {
    const u = await makeUser();
    const res = await upload(u.token, SHORT_PDF);
    await settle();
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("unreadable");
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("R5 unsupported_type (400) does not alert", async () => {
    const u = await makeUser();
    const res = await upload(u.token, Buffer.from("just plain text ".repeat(40)), "cv.txt", "text/plain");
    await settle();
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("unsupported_type");
    expect(mockAlert).not.toHaveBeenCalled();
  });

  it("R5 invalid_output (non-JSON) -> 422 and alerts; doc unchanged", async () => {
    const u = await makeUser();
    const before = JSON.stringify(await raw(u.id));
    mockCreate.mockResolvedValue(ok("this is not json at all"));
    const res = await upload(u.token);
    await settle();
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("invalid_output");
    expect(mockAlert).toHaveBeenCalledTimes(1);
    expect(mockAlert.mock.calls[0][0]).toMatchObject({ userId: u.id, userEmail: u.email, outcome: "invalid_output" });
    expect(JSON.stringify(await raw(u.id))).toBe(before);
  });
});

describe("R6 success after one timeout", () => {
  it("R6 saves the resume, no alert, no temp file", async () => {
    const u = await makeUser();
    const files = listFiles(UPLOADS);
    mockCreate.mockImplementationOnce(timeout).mockResolvedValue(ok());
    const res = await upload(u.token);
    expect([200, 201]).toContain(res.status);
    expect(mockCreate).toHaveBeenCalledTimes(2);
    await settle();
    const doc: any = await raw(u.id);
    expect(hasMeaningfulResume(doc.resume)).toBe(true);
    expect(doc.resume.summary).toBe("Brand new summary");
    expect(mockAlert).not.toHaveBeenCalled();
    expect(listFiles(UPLOADS)).toEqual(files);
  });
});
