// Imports the charger's own session log, for the time before this Worker ran
// and for charges it missed. The export link comes from the status key `dll`;
// the same ticket opens a JSON view of the log at /api/v1/direct_json.
//
// Samples polled live are never touched: a logged session or a meter gap that
// overlaps any of them is skipped. Everything written here is marked with its
// source and replaced on the next import, so running it again is safe.

import { gapsOf, inferredSamples, meterBreak, parseLog, sessionSamples, typicalKw, type Gap, type LogSession } from "./backfill";
import type { Config } from "./config";
import { GoeClient } from "./goe";
import { deyeReadings, rollupRange } from "./ingest";
import { setMeta } from "./meta";
import { SRC, type Sample } from "./rollup";
import { addDays, dayEnd, dayStart, localDay } from "./time";

export interface ImportResult {
  logged: number; // sessions in the charger's log, in range
  imported: number; // rebuilt from the log
  live: number; // skipped, the Worker saw them itself
  inferred: number; // gaps placed with the inverter
  unlogged: number; // gaps that could not be placed
  unloggedKwh: number;
  samples: number;
  days: number;
}

// D1 allows 100 bound parameters per statement: 9 rows of 11 columns.
const ROWS_PER_INSERT = 9;
const STATEMENTS_PER_BATCH = 40;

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

// `from` and `to` are local days and select sessions by their start; without
// them the whole log is imported.
export async function importLog(env: Env, cfg: Config, from: string | null, to: string | null): Promise<ImportResult> {
  const db = env.DB;
  const result: ImportResult = { logged: 0, imported: 0, live: 0, inferred: 0, unlogged: 0, unloggedKwh: 0, samples: 0, days: 0 };
  const log = await fetchLog(env, db, cfg);
  const typical = typicalKw(log);
  const gapBefore = new Map<number, Gap>(gapsOf(log).map((g) => [g.end, g]));
  const lo = from ? dayStart(from, cfg.tz) : -Infinity;
  const hi = to ? dayEnd(to, cfg.tz) : Infinity;
  const picked = log.filter((s) => s.start >= lo && s.start < hi);
  result.logged = picked.length;
  if (!picked.length) return result;

  // Everything this import may write lies in [spanStart, spanEnd]: the picked
  // sessions and the gaps in front of them.
  const first = picked[0];
  const spanStart = (gapBefore.get(first.start)?.start ?? first.start - 120) + 1;
  const spanEnd = Math.max(...picked.map((s) => s.end));

  const days = new Set<string>();
  const old = await db.prepare("SELECT ts FROM samples WHERE src > 0 AND ts >= ? AND ts <= ?").bind(spanStart, spanEnd).all<{ ts: number }>();
  for (const r of old.results) days.add(localDay(r.ts, cfg.tz));
  await db.batch([
    db.prepare("DELETE FROM samples WHERE src > 0 AND ts >= ? AND ts <= ?").bind(spanStart, spanEnd),
    db.prepare("DELETE FROM sessions WHERE src > 0 AND start >= ? AND start <= ?").bind(spanStart, spanEnd),
    db.prepare("DELETE FROM unlogged WHERE start >= ? AND start <= ?").bind(spanStart, spanEnd),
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

  const deye = await deyeReadings(env, localDay(spanStart, cfg.tz), localDay(spanEnd, cfg.tz));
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
    result.days += (await rollupRange(env, cfg, sorted[i], sorted[j])).length;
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
