import fs from "fs";
import mongoose from "mongoose";

import User from "../models/User";
import { DEFAULT_MIN_SCORE } from "../constants/matching";

// onlyjobs-y7c2: move users on the old default (30, null or missing) to DEFAULT_MIN_SCORE.
// Dry run by default; --apply writes. Both modes need --file <path>:
//   dry run  -> writes the target ids + prior values to <path> (rollback record)
//   --apply  -> reads ids from <path> and updates ONLY those, guarded on each value still being in the exact state the dry run recorded

const OLD_DEFAULT = 30;
// Matches exactly 30, null, or a missing field ({ $in: [null] } matches both null and missing)
export const TARGET_FILTER = { "preferences.minScore": { $in: [OLD_DEFAULT, null] } };

export interface MigrationOptions {
  apply: boolean;
  file: string;
  log?: (line: string) => void;
}

export interface RollbackEntry {
  id: string;
  email: string;
  priorMinScore: number | null; // null = field was null or missing
  priorWasMissing: boolean;
  priorPreferencesWasNull?: boolean; // preferences itself was null (restore by setting it back to null)
}

export interface RollbackFile {
  createdAt: string;
  newValue: number;
  users: RollbackEntry[];
}

export interface MigrationResult {
  targets: number;
  enabled: number;
  disabled: number;
  nullOrMissing: number;
  modified: number;
  skipped: number;
}

const iso = (d?: Date | null) => (d ? new Date(d).toISOString() : "-");

export const runMigration = async (options: MigrationOptions): Promise<MigrationResult> => {
  const log = options.log ?? console.log;
  const result: MigrationResult = {
    targets: 0,
    enabled: 0,
    disabled: 0,
    nullOrMissing: 0,
    modified: 0,
    skipped: 0,
  };
  if (!options.file) throw new Error("--file <rollback.json> is required");

  if (!options.apply) {
    const users = await User.collection
      .find(TARGET_FILTER, {
        projection: {
          email: 1,
          preferences: 1, // whole field: a subpath projection hides a literal null
          matchingDisabledReason: 1,
          lastLoginAt: 1,
        },
      })
      .sort({ _id: 1 })
      .toArray();

    const entries: RollbackEntry[] = [];
    log(["id", "email", "minScore", "matchingEnabled", "matchingDisabledReason", "lastLoginAt"].join(" | "));
    for (const u of users) {
      const raw = u.preferences?.minScore;
      const enabled = u.preferences?.matchingEnabled !== false;
      const missing = raw === undefined;
      const prefsNull = u.preferences === null;
      entries.push({
        id: String(u._id),
        email: u.email,
        priorMinScore: raw ?? null,
        priorWasMissing: missing,
        ...(prefsNull ? { priorPreferencesWasNull: true } : {}),
      });
      if (raw === null || missing) result.nullOrMissing++;
      if (enabled) result.enabled++;
      else result.disabled++;
      log(
        [
          String(u._id),
          u.email,
          missing ? "(missing)" : String(raw),
          String(enabled),
          u.matchingDisabledReason ?? "-",
          iso(u.lastLoginAt),
        ].join(" | ")
      );
    }
    result.targets = entries.length;
    const out: RollbackFile = {
      createdAt: new Date().toISOString(),
      newValue: DEFAULT_MIN_SCORE,
      users: entries,
    };
    fs.writeFileSync(options.file, JSON.stringify(out, null, 2));
    log("--- Summary (DRY RUN, no database writes) ---");
    log(`Targets: ${result.targets}`);
    log(`  matching enabled: ${result.enabled}`);
    log(`  matching disabled: ${result.disabled}`);
    log(`  minScore null or missing: ${result.nullOrMissing} (also counted above)`);
    log(`Rollback file written: ${options.file}`);
    return result;
  }

  const parsed = JSON.parse(fs.readFileSync(options.file, "utf8")) as RollbackFile;
  result.targets = parsed.users.length;
  // Guard: each listed user is updated only if their value is in EXACTLY the state the dry run recorded.
  // One guarded updateMany per recorded state; entries with any other recorded state are never touched.
  const groups: Record<"thirty" | "null" | "missing" | "prefsNull", mongoose.Types.ObjectId[]> = {
    thirty: [],
    null: [],
    missing: [],
    prefsNull: [],
  };
  for (const u of parsed.users) {
    const id = new mongoose.Types.ObjectId(u.id);
    if (u.priorPreferencesWasNull) groups.prefsNull.push(id);
    else if (u.priorWasMissing) groups.missing.push(id);
    else if (u.priorMinScore === null) groups.null.push(id);
    else if (u.priorMinScore === OLD_DEFAULT) groups.thirty.push(id);
  }
  const guards: Array<[mongoose.Types.ObjectId[], Record<string, unknown>]> = [
    [groups.thirty, { "preferences.minScore": { $eq: OLD_DEFAULT, $type: "number" } }], // still the number 30
    [groups.null, { "preferences.minScore": { $type: "null" } }], // present AND null (a plain null query would also match missing)
    // still absent, and preferences not null ($set on a path inside a null preferences throws)
    [groups.missing, { "preferences.minScore": { $exists: false }, preferences: { $not: { $type: "null" } } }],
  ];
  for (const [groupIds, guard] of guards) {
    if (groupIds.length === 0) continue;
    const res = await User.collection.updateMany(
      { _id: { $in: groupIds }, ...guard },
      { $set: { "preferences.minScore": DEFAULT_MIN_SCORE } }
    );
    result.modified += res.modifiedCount;
  }
  if (groups.prefsNull.length > 0) {
    // preferences is still literally null: replace it with an object holding the new default
    const res = await User.collection.updateMany(
      { _id: { $in: groups.prefsNull }, preferences: { $type: "null" } },
      { $set: { preferences: { minScore: DEFAULT_MIN_SCORE } } }
    );
    result.modified += res.modifiedCount;
  }
  result.skipped = result.targets - result.modified;
  log("--- Summary (APPLY) ---");
  log(`Ids in file: ${result.targets}`);
  log(`Modified: ${result.modified}`);
  log(`Skipped (changed since dry run, or already migrated): ${result.skipped}`);
  return result;
};

const parseArgs = (argv: string[]): MigrationOptions => {
  const fileIdx = argv.indexOf("--file");
  const file = fileIdx !== -1 ? argv[fileIdx + 1] : undefined;
  if (!file || file.startsWith("--")) throw new Error("--file <rollback.json> is required");
  return { apply: argv.includes("--apply"), file };
};

const main = async (): Promise<void> => {
  const opts = parseArgs(process.argv.slice(2));
  // Loaded lazily so importing runMigration (tests) never reads .env
  (await import("dotenv")).config();
  const { default: connectDB } = await import("../utils/connectDB");
  await connectDB();
  await runMigration(opts);
  await mongoose.disconnect();
};

if (require.main === module) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Migration failed:", err);
      process.exit(1);
    });
}
