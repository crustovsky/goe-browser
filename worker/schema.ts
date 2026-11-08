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
    err INTEGER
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
    samples INTEGER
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
    samples INTEGER
  )`,
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT
  )`,
];

let ready: Promise<void> | null = null;

export function ensureSchema(db: D1Database): Promise<void> {
  if (!ready) {
    ready = db.batch(SCHEMA.map((s) => db.prepare(s))).then(() => undefined);
    ready.catch(() => (ready = null));
  }
  return ready;
}
