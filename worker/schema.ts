// Created by the Worker itself on first use, so a one-click deploy needs no migration step.
// Every statement is idempotent.

export const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS samples (
    ts INTEGER PRIMARY KEY,
    car INTEGER,
    kw REAL,
    eto_kwh REAL,
    wh_kwh REAL,
    amp INTEGER,
    acu INTEGER,
    phases INTEGER,
    lmo INTEGER,
    err INTEGER,
    src INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS daily (
    day TEXT PRIMARY KEY,
    kwh REAL,
    solar_kwh REAL,
    grid_peak_kwh REAL,
    grid_offpeak_kwh REAL,
    charge_min INTEGER,
    sessions INTEGER,
    max_kw REAL,
    samples INTEGER,
    src INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    start INTEGER PRIMARY KEY,
    end INTEGER,
    kwh REAL,
    solar_kwh REAL,
    grid_peak_kwh REAL,
    grid_offpeak_kwh REAL,
    charge_min INTEGER,
    max_kw REAL,
    lmo INTEGER,
    samples INTEGER,
    src INTEGER NOT NULL DEFAULT 0,
    chip TEXT
  )`,
  // Meter movement between two sessions of the charger's log that could not be
  // placed in time: the energy is real, when it was charged is unknown.
  `CREATE TABLE IF NOT EXISTS unlogged (
    start INTEGER PRIMARY KEY,
    end INTEGER,
    kwh REAL
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

// Columns added after the first release. Databases created before them get an
// ALTER once; `schema_version` in meta records that it happened.
const VERSION = 2;
const ADDED = [
  "ALTER TABLE samples ADD COLUMN src INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE daily ADD COLUMN src INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN src INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE sessions ADD COLUMN chip TEXT",
];

async function migrate(db: D1Database): Promise<void> {
  await db.batch(SCHEMA.map((s) => db.prepare(s)));
  const row = await db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").first<{ value: string }>();
  if (Number(row?.value) >= VERSION) return;
  for (const sql of ADDED) {
    try {
      await db.prepare(sql).run();
    } catch (e) {
      // A table created by this version already has the column.
      if (!/duplicate column/i.test(String(e))) throw e;
    }
  }
  await db
    .prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(String(VERSION))
    .run();
}

let ready: Promise<void> | null = null;

export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = migrate(db);
    ready.catch(() => (ready = null));
  }
  return ready;
}
