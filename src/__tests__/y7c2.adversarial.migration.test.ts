// y7c2 adversarial: migration script (AC6)
delete process.env.MONGODB_URI;
import fs from "fs";
import os from "os";
import path from "path";
import mongoose from "mongoose";
import { runMigration, TARGET_FILTER, RollbackFile } from "../scripts/migrateDefaultMinScore";

const users = () => mongoose.connection.collection("users");
const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "y7c2-")), "rollback.json");
let n = 0;
const mk = async (minScore: number | null | "missing", extra: Record<string, unknown> = {}) => {
  const preferences: Record<string, unknown> = { matchingEnabled: true, ...extra };
  if (minScore !== "missing") preferences.minScore = minScore;
  const r = await users().insertOne({ email: `m${n++}@x.com`, password: "x", preferences, createdAt: new Date(), updatedAt: new Date() });
  return r.insertedId;
};
const val = async (id: any) => (await users().findOne({ _id: id }))!.preferences.minScore;
const quiet = { log: () => {} };

async function seed() {
  const ids: Record<string, any> = {};
  ids.s30 = await mk(30);
  ids.s30off = await mk(30, { matchingEnabled: false });
  ids.nul = await mk(null);
  ids.nulOff = await mk(null, { matchingEnabled: false });
  ids.miss = await mk("missing");
  ids.missOff = await mk("missing", { matchingEnabled: false });
  for (const v of [0, 40, 60, 65, 70, 95, 29, 31, 59, 100]) ids["k" + v] = await mk(v);
  // user with no preferences object at all
  ids.noPrefs = (await users().insertOne({ email: `np${n++}@x.com`, password: "x" })).insertedId;
  return ids;
}
const TARGET_KEYS = ["s30", "s30off", "nul", "nulOff", "miss", "missOff", "noPrefs"];
const SAFE_KEYS = [0, 40, 60, 65, 70, 95, 29, 31, 59, 100].map((v) => "k" + v);

describe("y7c2 migration", () => {
  it("dry run writes nothing to users, lists exactly the targets with prior values", async () => {
    const ids = await seed();
    const before = await users().find({}).sort({ _id: 1 }).toArray();
    const f = file();
    const res = await runMigration({ apply: false, file: f, ...quiet });
    const after = await users().find({}).sort({ _id: 1 }).toArray();
    expect(after).toEqual(before); // byte-for-byte incl. updatedAt
    expect(res.targets).toBe(TARGET_KEYS.length);
    expect(res.modified).toBe(0);
    expect(res.enabled + res.disabled).toBe(res.targets);
    expect(res.disabled).toBe(3); // s30off, nulOff, missOff
    expect(res.nullOrMissing).toBe(5); // nul, nulOff, miss, missOff, noPrefs
    const rb: RollbackFile = JSON.parse(fs.readFileSync(f, "utf8"));
    expect(rb.newValue).toBe(60);
    expect(rb.users.map((u) => u.id).sort()).toEqual(TARGET_KEYS.map((k) => ids[k].toString()).sort());
    const byId = Object.fromEntries(rb.users.map((u) => [u.id, u]));
    expect(byId[ids.s30.toString()].priorMinScore).toBe(30);
    expect(byId[ids.s30.toString()].priorWasMissing).toBe(false);
    expect(byId[ids.nul.toString()].priorMinScore).toBeNull();
    expect(byId[ids.nul.toString()].priorWasMissing).toBe(false);
    expect(byId[ids.miss.toString()].priorMinScore).toBeNull();
    expect(byId[ids.miss.toString()].priorWasMissing).toBe(true);
    for (const k of SAFE_KEYS) expect(byId[ids[k].toString()]).toBeUndefined();
    expect(typeof byId[ids.s30.toString()].email).toBe("string");
  });

  it("TARGET_FILTER matches exactly 30/null/missing", async () => {
    const ids = await seed();
    const found = (await users().find(TARGET_FILTER as any).toArray()).map((u) => u._id.toString()).sort();
    const noPrefsIncluded = found.includes(ids.noPrefs.toString());
    const expected = TARGET_KEYS.filter((k) => k !== "noPrefs").map((k) => ids[k].toString());
    for (const e of expected) expect(found).toContain(e);
    for (const k of SAFE_KEYS) expect(found).not.toContain(ids[k].toString());
    expect(noPrefsIncluded).toBe(true); // missing preferences.minScore includes no preferences at all
  });

  it("--apply updates only listed targets to 60, leaves 0/40/60/65/70/95 (and 29/31/59/100) untouched, second apply modifies 0", async () => {
    const ids = await seed();
    const f = file();
    await runMigration({ apply: false, file: f, ...quiet });
    const res = await runMigration({ apply: true, file: f, ...quiet });
    expect(res.modified).toBe(TARGET_KEYS.length);
    expect(res.skipped).toBe(0);
    for (const k of TARGET_KEYS) expect(await val(ids[k])).toBe(60);
    const expectedSafe: Record<string, number> = { k0: 0, k40: 40, k60: 60, k65: 65, k70: 70, k95: 95, k29: 29, k31: 31, k59: 59, k100: 100 };
    for (const k of SAFE_KEYS) expect(await val(ids[k])).toBe(expectedSafe[k]);
    const again = await runMigration({ apply: true, file: f, ...quiet });
    expect(again.modified).toBe(0);
    for (const k of TARGET_KEYS) expect(await val(ids[k])).toBe(60);
  });

  it("apply preserves matchingEnabled=false users' flag and other fields", async () => {
    const ids = await seed();
    const f = file();
    await runMigration({ apply: false, file: f, ...quiet });
    await runMigration({ apply: true, file: f, ...quiet });
    const d = await users().findOne({ _id: ids.s30off });
    expect(d!.preferences.matchingEnabled).toBe(false);
    expect(d!.email).toBeDefined();
  });

  it("listed user whose value changed after dry run is skipped (not overwritten), including change to 0 and 45", async () => {
    const ids = await seed();
    const f = file();
    await runMigration({ apply: false, file: f, ...quiet });
    await users().updateOne({ _id: ids.s30 }, { $set: { "preferences.minScore": 45 } });
    await users().updateOne({ _id: ids.nul }, { $set: { "preferences.minScore": 0 } });
    await users().updateOne({ _id: ids.miss }, { $set: { "preferences.minScore": 80 } });
    const res = await runMigration({ apply: true, file: f, ...quiet });
    expect(await val(ids.s30)).toBe(45);
    expect(await val(ids.nul)).toBe(0);
    expect(await val(ids.miss)).toBe(80);
    expect(res.skipped).toBe(3);
    expect(res.modified).toBe(TARGET_KEYS.length - 3);
  });

  it("target user created AFTER dry run is not touched by --apply", async () => {
    await seed();
    const f = file();
    await runMigration({ apply: false, file: f, ...quiet });
    const late30 = await mk(30);
    const lateMiss = await mk("missing");
    const lateNull = await mk(null);
    await runMigration({ apply: true, file: f, ...quiet });
    expect(await val(late30)).toBe(30);
    expect(await val(lateMiss)).toBeUndefined();
    expect(await val(lateNull)).toBeNull();
  });

  it("empty target set: dry run works and apply modifies 0", async () => {
    await mk(70);
    const f = file();
    const r = await runMigration({ apply: false, file: f, ...quiet });
    expect(r.targets).toBe(0);
    const a = await runMigration({ apply: true, file: f, ...quiet });
    expect(a.modified).toBe(0);
  });

  it("apply with ids in file that are all deleted users does not throw and modifies 0", async () => {
    const ids = await seed();
    const f = file();
    await runMigration({ apply: false, file: f, ...quiet });
    await users().deleteMany({});
    const a = await runMigration({ apply: true, file: f, ...quiet });
    expect(a.modified).toBe(0);
    expect(ids).toBeDefined();
  });
});
