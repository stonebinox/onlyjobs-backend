import fs from 'fs';
import os from 'os';
import path from 'path';
import mongoose from 'mongoose';
import User from '../models/User';
import { DEFAULT_MIN_SCORE } from '../constants/matching';
import { runMigration } from '../scripts/migrateDefaultMinScore';

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'y7c2-')), 'rollback.json');
let n = 0;
const mk = async (minScore: number | null | 'unset', extra: Record<string, unknown> = {}) => {
  n++;
  const u = await User.create({ email: `y7c2-${n}@example.com`, name: 'T', password: 'x', ...extra });
  if (minScore === 'unset') await User.collection.updateOne({ _id: u._id }, { $unset: { 'preferences.minScore': '' } });
  else await User.collection.updateOne({ _id: u._id }, { $set: { 'preferences.minScore': minScore } });
  return u._id;
};
const val = async (id: mongoose.Types.ObjectId) =>
  (await User.collection.findOne({ _id: id }))?.preferences?.minScore;

describe('y7c2 default minScore smoke', () => {
  it('schema default is the constant (60)', async () => {
    expect(DEFAULT_MIN_SCORE).toBe(60);
    const u = await User.create({ email: 'y7c2-default@example.com', name: 'T', password: 'x' });
    expect((await User.collection.findOne({ _id: u._id }))?.preferences?.minScore).toBe(60);
  });

  it('migration: dry run writes nothing, apply updates only 30/null/missing, idempotent, guarded', async () => {
    const a = await mk(30);
    const b = await mk(null);
    const c = await mk('unset');
    const d = await mk(30, { 'preferences.matchingEnabled': false });
    const keep = await Promise.all([0, 40, 60, 65, 95].map((v) => mk(v)));
    const file = tmpFile();

    const dry = await runMigration({ apply: false, file, log: () => {} });
    expect(dry.targets).toBe(4);
    expect(dry.nullOrMissing).toBe(2);
    expect(dry.enabled + dry.disabled).toBe(4);
    expect(await val(a)).toBe(30);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).users).toHaveLength(4);

    // user b changes their own setting between dry run and apply
    await User.collection.updateOne({ _id: b }, { $set: { 'preferences.minScore': 45 } });
    const applied = await runMigration({ apply: true, file, log: () => {} });
    expect(applied.modified).toBe(3);
    expect(applied.skipped).toBe(1);
    for (const id of [a, c, d]) expect(await val(id)).toBe(60);
    expect(await val(b)).toBe(45);
    expect(await Promise.all(keep.map(val))).toEqual([0, 40, 60, 65, 95]);

    const again = await runMigration({ apply: true, file, log: () => {} });
    expect(again.modified).toBe(0);
  });

  it('requires --file', async () => {
    await expect(runMigration({ apply: false, file: '' })).rejects.toThrow(/--file/);
  });
});
