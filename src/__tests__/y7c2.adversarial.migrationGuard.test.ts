import mongoose from "mongoose";
import fs from "fs";
import os from "os";
import path from "path";
import { runMigration, RollbackFile } from "../scripts/migrateDefaultMinScore";

const users = () => mongoose.connection.collection("users");

let tmp: string;
let file: string;
let seq = 0;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "y7c2-"));
  file = path.join(tmp, "rollback.json");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

type State = "missing" | "null" | 30 | "nopref" | number | string;

const seed = async (state: State) => {
  seq++;
  const doc: any = { email: `u${seq}@example.com`, name: `u${seq}` };
  if (state === "nopref") {
    // no preferences object at all
  } else if (state === "missing") {
    doc.preferences = { matchingEnabled: true };
  } else if (state === "null") {
    doc.preferences = { minScore: null };
  } else {
    doc.preferences = { minScore: state };
  }
  const r = await users().insertOne(doc);
  return r.insertedId;
};

// returns {has, value} of preferences.minScore as stored
const read = async (id: any) => {
  const d: any = await users().findOne({ _id: id });
  const p = d?.preferences;
  const has = !!p && Object.prototype.hasOwnProperty.call(p, "minScore");
  return { has, value: has ? p.minScore : undefined, doc: d };
};

const mutate = async (id: any, to: "missing" | "null" | number | string) => {
  if (to === "missing") {
    await users().updateOne({ _id: id }, { $unset: { "preferences.minScore": "" } });
  } else if (to === "null") {
    await users().updateOne({ _id: id }, { $set: { "preferences.minScore": null } });
  } else {
    await users().updateOne({ _id: id }, { $set: { "preferences.minScore": to } });
  }
};

const dry = () => runMigration({ apply: false, file, log: () => {} });
const apply = () => runMigration({ apply: true, file, log: () => {} });
const readFile = (): RollbackFile => JSON.parse(fs.readFileSync(file, "utf8"));

describe("y7c2 adversarial: dry run", () => {
  it("writes nothing to users and lists every target with prior state", async () => {
    const a = await seed(30);
    const b = await seed("null");
    const c = await seed("missing");
    const d = await seed("nopref");
    await seed(59);
    await seed(61);
    await seed(0);
    const before = await users().find({}).sort({ _id: 1 }).toArray();
    const res = await dry();
    const after = await users().find({}).sort({ _id: 1 }).toArray();
    expect(after).toEqual(before);
    expect(res.targets).toBe(4);
    expect(res.modified).toBe(0);
    const f = readFile();
    expect(f.newValue).toBe(60);
    expect(f.users).toHaveLength(4);
    const byId = new Map(f.users.map((u) => [u.id, u]));
    expect(byId.get(String(a))).toMatchObject({ priorMinScore: 30, priorWasMissing: false });
    expect(byId.get(String(b))).toMatchObject({ priorMinScore: null, priorWasMissing: false });
    expect(byId.get(String(c))).toMatchObject({ priorMinScore: null, priorWasMissing: true });
    expect(byId.get(String(d))).toMatchObject({ priorMinScore: null, priorWasMissing: true });
  });

  it("does not target 0, 40, 59, 61, 95, 100, '30' string, 30.5", async () => {
    for (const v of [0, 40, 59, 61, 95, 100, "30", 30.5]) await seed(v);
    const res = await dry();
    expect(res.targets).toBe(0);
    expect(readFile().users).toHaveLength(0);
  });
});

describe("y7c2 adversarial: apply happy path", () => {
  it("sets unchanged 30/null/missing/no-prefs to numeric 60 and leaves others", async () => {
    const ids = [await seed(30), await seed("null"), await seed("missing"), await seed("nopref")];
    const others: [any, number][] = [];
    for (const v of [0, 40, 59, 61, 95, 100]) others.push([await seed(v), v]);
    await dry();
    const res = await apply();
    expect(res.modified).toBe(4);
    expect(res.skipped).toBe(0);
    for (const id of ids) {
      const r = await read(id);
      expect(r.value).toBe(60);
      expect(typeof r.value).toBe("number");
    }
    for (const [id, v] of others) expect((await read(id)).value).toBe(v);
  });

  it("second apply modifies 0", async () => {
    await seed(30);
    await seed("null");
    await seed("missing");
    await dry();
    const first = await apply();
    expect(first.modified).toBe(3);
    const second = await apply();
    expect(second.modified).toBe(0);
    expect(second.skipped).toBe(3);
  });

  it("users created after the dry run (not in file) are never touched", async () => {
    await seed(30);
    await dry();
    const late30 = await seed(30);
    const lateNull = await seed("null");
    const lateMissing = await seed("missing");
    const res = await apply();
    expect(res.modified).toBe(1);
    expect((await read(late30)).value).toBe(30);
    const n = await read(lateNull);
    expect(n.has).toBe(true);
    expect(n.value).toBeNull();
    expect((await read(lateMissing)).has).toBe(false);
  });

  it("modified + skipped equals number of file entries", async () => {
    const a = await seed(30);
    await seed("null");
    const c = await seed("missing");
    await seed("missing");
    await dry();
    await mutate(a, 40);
    await mutate(c, 30);
    const res = await apply();
    expect(res.modified + res.skipped).toBe(readFile().users.length);
    expect(res.modified).toBe(2);
    expect(res.skipped).toBe(2);
  });
});

describe("y7c2 adversarial: drift guard", () => {
  const cases: Array<[State, any, "missing" | "null" | number | string]> = [
    ["missing", "missing", 30],
    ["missing", "missing", "null"],
    ["null", "null", "missing"],
    ["null", "null", 30],
    [30, 30, "missing"],
    [30, 30, "null"],
    [30, 30, "30"],
    ["nopref", "missing", 30],
    ["nopref", "missing", "null"],
    ["missing", "missing", 0],
    ["missing", "missing", 45],
    ["null", "null", 95],
    [30, 30, 100],
    [30, 30, 59],
    [30, 30, 60], // already 60: not in the legacy set; must remain 60 and be skipped
  ];

  it.each(cases)("recorded %s -> changed to %p: user skipped and left exactly as set", async (initial, _rec, now) => {
    const id = await seed(initial);
    const bystander = await seed(30);
    await dry();
    await mutate(id, now as any);
    const res = await apply();
    expect(res.skipped).toBe(1);
    expect(res.modified).toBe(1);
    const r = await read(id);
    if (now === "missing") {
      expect(r.has).toBe(false);
    } else if (now === "null") {
      expect(r.has).toBe(true);
      expect(r.value).toBeNull();
    } else {
      expect(r.has).toBe(true);
      expect(r.value).toBe(now);
      expect(typeof r.value).toBe(typeof now);
    }
    expect((await read(bystander)).value).toBe(60);
  });

  it("user deleted between dry run and apply does not crash and is counted skipped", async () => {
    const gone = await seed(30);
    const keep = await seed(30);
    await dry();
    await users().deleteOne({ _id: gone });
    const res = await apply();
    expect(res.modified).toBe(1);
    expect(res.skipped).toBe(1);
    expect((await read(keep)).value).toBe(60);
    expect(await users().findOne({ _id: gone })).toBeNull();
  });

  it("apply with a drifted user does not write other fields of that user", async () => {
    const id = await seed("missing");
    await dry();
    await mutate(id, 30);
    const before = await users().findOne({ _id: id });
    await apply();
    const after = await users().findOne({ _id: id });
    expect(after).toEqual(before);
  });

  it("only users listed in a hand-edited file are updated (file is authoritative)", async () => {
    const a = await seed(30);
    const b = await seed(30);
    await dry();
    const f = readFile();
    f.users = f.users.filter((u) => u.id === String(a));
    fs.writeFileSync(file, JSON.stringify(f));
    const res = await apply();
    expect(res.modified).toBe(1);
    expect((await read(a)).value).toBe(60);
    expect((await read(b)).value).toBe(30);
  });

  it("file entry claiming 'null' does not match a missing user (priorWasMissing honoured)", async () => {
    const m = await seed("missing");
    await dry();
    const f = readFile();
    // tamper: claim the user was explicit null
    f.users[0].priorWasMissing = false;
    f.users[0].priorMinScore = null;
    fs.writeFileSync(file, JSON.stringify(f));
    const res = await apply();
    expect(res.modified).toBe(0);
    expect(res.skipped).toBe(1);
    expect((await read(m)).has).toBe(false);
  });

  it("file entry claiming 'missing' does not match an explicit-null user", async () => {
    const n = await seed("null");
    await dry();
    const f = readFile();
    f.users[0].priorWasMissing = true;
    fs.writeFileSync(file, JSON.stringify(f));
    const res = await apply();
    expect(res.modified).toBe(0);
    expect(res.skipped).toBe(1);
    const r = await read(n);
    expect(r.has).toBe(true);
    expect(r.value).toBeNull();
  });

  it("file entry claiming 30 does not match a user at null/missing", async () => {
    const n = await seed("null");
    const m = await seed("missing");
    await dry();
    const f = readFile();
    for (const u of f.users) {
      u.priorMinScore = 30;
      u.priorWasMissing = false;
    }
    fs.writeFileSync(file, JSON.stringify(f));
    const res = await apply();
    expect(res.modified).toBe(0);
    expect(res.skipped).toBe(2);
    expect((await read(n)).value).toBeNull();
    expect((await read(m)).has).toBe(false);
  });
});

describe("y7c2 adversarial: misc", () => {
  it("dry run twice then apply is consistent; dry run rewrites file from current state", async () => {
    const a = await seed(30);
    await dry();
    await mutate(a, 45);
    await dry();
    expect(readFile().users).toHaveLength(0);
    const res = await apply();
    expect(res.modified).toBe(0);
    expect((await read(a)).value).toBe(45);
  });

  it("a user with preferences = null (not object) counts as missing and is migrated", async () => {
    const r = await users().insertOne({ email: "pn@example.com", preferences: null });
    await dry();
    const entry = readFile().users.find((u) => u.id === String(r.insertedId));
    expect(entry).toBeDefined();
    expect(entry!.priorWasMissing).toBe(true);
    const res = await apply();
    expect(res.modified).toBe(1);
    expect((await read(r.insertedId)).value).toBe(60);
  });
});
