// Imports the charger's own session log, for the time before this Worker ran
// and for charges it missed. It runs by itself from the cron, a few days of
// log per minute, so the first backfill of a long history is spread over some
// minutes and every step stays inside the limits of the Workers free plan.
// After that it looks at the log once a day and shortly after a charge ends. The export link comes from the status key `dll`;
// the same ticket opens a JSON view of the log at /api/v1/direct_json.
//
// Samples polled live are never touched: a logged session or a meter gap that
// overlaps any of them is skipped. Everything written here is marked with its
// source and replaced on the next import, so running it again is safe.

import { gapsOf, inferredSamples, meterBreak, parseLog, sessionSamples, typicalKw, type Gap, type LogSession } from "./backfill";
import type { Config } from "./config";
import { GoeClient } from "./goe";
import { deyeReadings, rollupRange } from "./ingest";
import { getMetaJson, setMeta } from "./meta";
import { SRC, type DeyeReading, type Sample } from "./rollup";
import { addDays, localDay } from "./time";

export interface ImportResult {
  logged: number; // sessions of the charger's log handled in this pass
  imported: number; // rebuilt from the log
  live: number; // skipped, the Worker saw them itself
  inferred: number; // gaps placed with the inverter
  unlogged: number; // gaps that could not be placed
  unloggedKwh: number;
  samples: number;
  days: number;
  next: number | null; // start of the last session handled when more follow, null when the log is done
  last: number | null; // start of the last session handled
}

// Where the automatic import stands, kept in meta as `import_state`.
export interface ImportState {
  running: boolean; // a run over the log is under way
  after: number | null; // sessions that start after this are still to do
  checkedAt: number; // when the log was last read to its end
  due?: number; // read it again at this time, set when a charge ends
  sessions: number; // handled in the current or last run
  error?: string;
  retryAt?: number;
}

// D1 allows 100 bound parameters per statement: 9 rows of 11 columns.
const ROWS_PER_INSERT = 9;
const STATEMENTS_PER_BATCH = 40;
// Every day of inverter readings is one call over the service binding and a
// good 100 kB to parse. The Workers free plan allows 50 subrequests and 10 ms
// of CPU per invocation, so one pass takes sessions spanning about PASS_DAYS.
// A single session with a long gap in front of it may reach MAX_DAYS; beyond
// that only the last days of the gap are searched.
const PASS_DAYS = 10;
const MAX_DAYS = 35;
const DAY_S = 86400;
// The log is read again this long after a charge ended (the cloud needs a
// moment to have the session), once a day anyway, and after a failure.
const AFTER_SESSION_S = 600;
const CHECK_EVERY_S = DAY_S;
const RETRY_S = 600;

async function batched(db: D1Database, statements: D1PreparedStatement[]): Promise<D1Result[]> {
  const out: D1Result[] = [];
  for (let i = 0; i < statements.length; i += STATEMENTS_PER_BATCH) {
    out.push(...(await db.batch(statements.slice(i, i + STATEMENTS_PER_BATCH))));
  }
  return out;
}

async function fetchLog(env: Env, db: D1Database, cfg: Config): Promise<LogSession[]> {
  const link = await new GoeClient(env, db, cfg.serial).exportLink();
  const ticket = new URL(link).searchParams.get("e");
  if (!ticket) throw new Error("charger log: export link has no ticket");
  const url = new URL("/api/v1/direct_json", link);
  url.searchParams.set("e", ticket);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`charger log: HTTP ${res.status}`);
  return parseLog(await res.json());
}

// One pass over the log: the sessions that start after `after` (unix seconds,
// null for the beginning), as many as fit in a pass.
export async function importLog(env: Env, cfg: Config, after: number | null): Promise<ImportResult> {
  const db = env.DB;
  const result: ImportResult = { logged: 0, imported: 0, live: 0, inferred: 0, unlogged: 0, unloggedKwh: 0, samples: 0, days: 0, next: null, last: null };
  const log = await fetchLog(env, db, cfg);
  const typical = typicalKw(log);
  const gapBefore = new Map<number, Gap>(gapsOf(log).map((g) => [g.end, g]));
  const rest = log.filter((s) => after == null || s.start > after);
  if (!rest.length) return result;

  // Everything this pass may write lies in [spanStart, spanEnd]: the picked
  // sessions and the gaps in front of them.
  const first = rest[0];
  const spanStart = Math.max((gapBefore.get(first.start)?.start ?? first.start - 120) + 1, first.end - MAX_DAYS * DAY_S);
  let count = 1;
  while (count < rest.length && rest[count].end - spanStart <= PASS_DAYS * DAY_S) count++;
  const picked = rest.slice(0, count);
  const spanEnd = Math.max(...picked.map((s) => s.end));
  result.logged = picked.length;
  result.last = picked[picked.length - 1].start;
  result.next = picked.length < rest.length ? result.last : null;

  // The inverter's readings for the span, and the two days before for the
  // rollup (the day before a session, and a day more for the battery's charge).
  // Fetched first: without them the import would rebuild everything as grid
  // energy, so a failure here stops it before anything is written.
  const known = { from: addDays(localDay(spanStart, cfg.tz), -2), to: localDay(spanEnd, cfg.tz), rows: [] as DeyeReading[] };
  known.rows = await deyeReadings(env, known.from, known.to, true);
  const deye = known.rows;

  const days = new Set<string>();
  const old = await db.prepare("SELECT ts FROM samples WHERE src > 0 AND ts >= ? AND ts <= ?").bind(spanStart, spanEnd).all<{ ts: number }>();
  for (const r of old.results) days.add(localDay(r.ts, cfg.tz));
  await db.batch([
    db.prepare("DELETE FROM samples WHERE src > 0 AND ts >= ? AND ts <= ?").bind(spanStart, spanEnd),
    db.prepare("DELETE FROM sessions WHERE src > 0 AND start >= ? AND start <= ?").bind(spanStart, spanEnd),
    db.prepare("DELETE FROM unlogged WHERE end > ? AND end <= ?").bind(spanStart, spanEnd),
  ]);

  // What the Worker measured itself wins over the log.
  const hasLive = db.prepare("SELECT COUNT(*) AS n FROM (SELECT 1 FROM samples WHERE src = 0 AND ts >= ? AND ts <= ? LIMIT 1)");
  const checks = await batched(
    db,
    picked.flatMap((s) => {
      const g = gapBefore.get(s.start);
      return [hasLive.bind(s.start, s.end), hasLive.bind(g?.start ?? s.start, g?.end ?? s.start)];
    }),
  );
  const seenLive = (i: number) => ((checks[i].results[0] as { n: number } | undefined)?.n ?? 0) > 0;

  const samples: Sample[] = [];
  const unlogged: Gap[] = [];
  picked.forEach((s, i) => {
    if (seenLive(2 * i)) {
      result.live++;
      return;
    }
    samples.push(...sessionSamples(s, deye));
    result.imported++;
    const g = gapBefore.get(s.start);
    if (!g || seenLive(2 * i + 1)) return;
    const found = inferredSamples(g, deye, typical);
    if (found) {
      samples.push(...found);
      result.inferred++;
    } else {
      samples.push(meterBreak(g));
      unlogged.push(g);
      result.unlogged++;
      result.unloggedKwh += g.kwh;
    }
  });

  const inserts: D1PreparedStatement[] = [];
  for (let i = 0; i < samples.length; i += ROWS_PER_INSERT) {
    const rows = samples.slice(i, i + ROWS_PER_INSERT);
    inserts.push(
      db
        .prepare(
          "INSERT INTO samples (ts, car, kw, eto_kwh, wh_kwh, amp, acu, phases, lmo, err, src) VALUES " +
            rows.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ") +
            " ON CONFLICT(ts) DO NOTHING",
        )
        .bind(...rows.flatMap((r) => [r.ts, r.car, r.kw, r.eto_kwh, r.wh_kwh, r.amp, r.acu, r.phases, r.lmo, r.err, r.src ?? SRC.LOG])),
    );
  }
  for (const g of unlogged) {
    inserts.push(db.prepare("INSERT INTO unlogged (start, end, kwh) VALUES (?, ?, ?) ON CONFLICT(start) DO UPDATE SET end = excluded.end, kwh = excluded.kwh").bind(g.start, g.end, g.kwh));
  }
  await batched(db, inserts);
  result.samples = samples.length;

  // Roll up the touched days, one call per run of consecutive days.
  for (const r of samples) days.add(localDay(r.ts, cfg.tz));
  const sorted = [...days].sort();
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === addDays(sorted[j], 1)) j++;
    result.days += (await rollupRange(env, cfg, sorted[i], sorted[j], known)).length;
    i = j + 1;
  }

  // The chip that started a session, for every session the log knows about,
  // also the ones the Worker recorded live.
  await batched(
    db,
    picked.filter((s) => s.chip).map((s) => db.prepare("UPDATE sessions SET chip = ? WHERE start <= ? AND (end IS NULL OR end >= ?)").bind(s.chip, s.end, s.start)),
  );

  await setMeta(db, "last_import", { at: Math.floor(Date.now() / 1000), ...result });
  return result;
}

const nowS = () => Math.floor(Date.now() / 1000);

export async function importState(db: D1Database): Promise<ImportState | null> {
  return getMetaJson<ImportState>(db, "import_state");
}

// Starts the import over from the beginning of the log. The cron does the work.
export async function restartImport(db: D1Database): Promise<ImportState> {
  const state: ImportState = { running: true, after: null, checkedAt: 0, sessions: 0 };
  await setMeta(db, "import_state", state);
  return state;
}

// A charge just ended: look at the log soon, for its chip and for anything missed.
export async function noteSessionEnd(db: D1Database): Promise<void> {
  const state = await importState(db);
  if (state && !state.running) await setMeta(db, "import_state", { ...state, due: nowS() + AFTER_SESSION_S });
}

// Called by the cron every minute. Does one pass when a run is under way or
// due, nothing otherwise. A Worker that has never imported starts with the
// whole log.
export async function importTick(env: Env, cfg: Config): Promise<ImportState | null> {
  const db = env.DB;
  const now = nowS();
  const state = (await importState(db)) ?? { running: true, after: null, checkedAt: 0, sessions: 0 };
  if (!state.running) {
    if (!(state.due != null && now >= state.due) && now - state.checkedAt < CHECK_EVERY_S) return null;
    state.running = true;
    state.sessions = 0;
  }
  if (state.retryAt != null && now < state.retryAt) return null;
  try {
    const r = await importLog(env, cfg, state.after);
    state.sessions += r.logged;
    if (r.last != null) state.after = r.last;
    if (r.next == null) {
      state.running = false;
      state.checkedAt = now;
      delete state.due;
    }
    delete state.error;
    delete state.retryAt;
  } catch (e) {
    state.error = e instanceof Error ? e.message : String(e);
    state.retryAt = now + RETRY_S;
  }
  await setMeta(db, "import_state", state);
  return state;
}
