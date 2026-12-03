// One poll of the Cloud API, run by the cron every minute and by the Poll now
// button. The newest status is kept whole in meta for the Live page; a row goes
// into `samples` every minute while a car is connected and every 5 minutes
// otherwise. After storing, the touched days are rolled up.

import type { Config } from "./config";
import { GoeClient, GoeHttpError, GoeOfflineError, GoeStaleError, type GoeStatus } from "./goe";
import { deleteMeta, getMeta, getMetaJson, setMeta } from "./meta";
import { CAR, MAX_GAP_S, connected, rollupDay, sessionsFrom, type DeyeReading, type Sample, type Session } from "./rollup";
import { addDays, dayEnd, dayStart, localDay, localParts } from "./time";

const IDLE_EVERY_MIN = 5;
const BACKOFF_MIN_S = 60;
const BACKOFF_MAX_S = 30 * 60;

export interface Latest {
  fetchedAt: number; // when the Worker asked
  ts: number; // when the charger reported
  status: GoeStatus;
  sample: Sample;
}

export interface PollResult {
  reason: string;
  skipped?: string;
  stored: boolean;
  ts?: number;
  days?: string[];
  ended?: boolean; // the car was connected at the last sample and is gone now
  error?: string;
}

const nowS = () => Math.floor(Date.now() / 1000);

export async function runPoll(env: Env, cfg: Config, reason: string): Promise<PollResult> {
  const db = env.DB;
  const result: PollResult = { reason, stored: false };

  const backoffUntil = Number(await getMeta(db, "backoff_until"));
  if (backoffUntil && backoffUntil > nowS()) {
    result.skipped = `backoff until ${new Date(backoffUntil * 1000).toISOString()}`;
    return result;
  }

  try {
    const client = new GoeClient(env, db, cfg.serial);
    const { status, ts } = await client.status(cfg.statusAgeS);
    const sample = toSample(status, ts, cfg.powerUnit);
    const latest: Latest = { fetchedAt: nowS(), ts, status, sample };
    await setMeta(db, "latest", latest);
    await deleteMeta(db, "cloud_error");
    result.ts = ts;

    // The unplug moment is worth a row too, hence the look at the previous sample.
    const prev = await getMetaJson<Sample>(db, "last_sample");
    const quiet = sample.car === CAR.IDLE && (prev == null || prev.car === CAR.IDLE);
    if (prev != null && connected(prev) && sample.car === CAR.IDLE) result.ended = true;
    if (!quiet || localParts(nowS(), cfg.tz).minute % IDLE_EVERY_MIN === 0) {
      await upsertSample(db, sample);
      await setMeta(db, "last_sample", sample);
      result.stored = true;
      const today = localDay(ts, cfg.tz);
      // The first minutes of a day also close the previous day's last interval.
      const from = localParts(nowS(), cfg.tz).hour === 0 ? addDays(today, -1) : today;
      result.days = await rollupRange(env, cfg, from, today);
    }
    await deleteMeta(db, "backoff_until");
    await deleteMeta(db, "backoff_s");
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    if (e instanceof GoeOfflineError || e instanceof GoeStaleError) {
      await setMeta(db, "cloud_error", { at: nowS(), error: result.error });
    } else {
      if (e instanceof GoeHttpError) await scheduleBackoff(db, e.retryAfterS);
      console.error(JSON.stringify({ message: "poll failed", reason, error: result.error }));
    }
  } finally {
    await setMeta(db, "last_run", { at: nowS(), ...result });
  }
  return result;
}

async function scheduleBackoff(db: D1Database, retryAfterS: number | null): Promise<void> {
  const prev = Number(await getMeta(db, "backoff_s")) || 0;
  const next = retryAfterS ?? Math.min(prev ? prev * 2 : BACKOFF_MIN_S, BACKOFF_MAX_S);
  await setMeta(db, "backoff_s", String(next));
  await setMeta(db, "backoff_until", String(nowS() + next));
}

function num(v: unknown): number | null {
  if (v == null || v === "" || typeof v === "boolean") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// Maps a status object onto one sample. `nrg` is volts, amps, power per phase
// and total, power factors; the power unit is a setting because the firmware
// docs do not state it (see scripts/probe.mjs).
export function toSample(s: GoeStatus, ts: number, unit: "W" | "kW"): Sample {
  const k = unit === "kW" ? 1 : 1 / 1000;
  const nrg = s.nrg ?? [];
  const p = (i: number) => {
    const n = num(nrg[i]);
    return n == null ? null : n * k;
  };
  const phasePowers = [p(7), p(8), p(9)];
  const phases = phasePowers.some((v) => v != null) ? phasePowers.filter((v) => (v ?? 0) > 0.1).length : null;
  const toKwh = (wh: unknown) => {
    const n = num(wh);
    return n == null ? null : n / 1000;
  };
  return {
    ts,
    car: num(s.car),
    kw: p(11),
    eto_kwh: toKwh(s.eto),
    wh_kwh: toKwh(s.wh),
    amp: num(s.amp),
    acu: num(s.acu),
    phases,
    lmo: num(s.lmo),
    err: num(s.err),
  };
}

async function upsertSample(db: D1Database, r: Sample): Promise<void> {
  await db
    .prepare(
      "INSERT INTO samples (ts, car, kw, eto_kwh, wh_kwh, amp, acu, phases, lmo, err, src) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0) " +
        "ON CONFLICT(ts) DO UPDATE SET car = excluded.car, kw = excluded.kw, eto_kwh = excluded.eto_kwh, wh_kwh = excluded.wh_kwh, " +
        "amp = excluded.amp, acu = excluded.acu, phases = excluded.phases, lmo = excluded.lmo, err = excluded.err, src = 0",
    )
    .bind(r.ts, r.car, r.kw, r.eto_kwh, r.wh_kwh, r.amp, r.acu, r.phases, r.lmo, r.err)
    .run();
}

// Inverter readings for the solar split, over the service binding to
// deyecloud-browser, one call per day. Missing binding or a failed call means
// no split, not a failed poll; `strict` makes a failed call an error instead,
// for the log import, which would otherwise quietly rebuild without them.
export async function deyeReadings(env: Env, from: string, to: string, strict = false): Promise<DeyeReading[]> {
  if (!env.DEYE) return [];
  const out: DeyeReading[] = [];
  try {
    for (let day = from; day <= to; day = addDays(day, 1)) {
      const res = await env.DEYE.fetch(`https://deye/api/day?date=${day}`);
      if (!res.ok) throw new Error(`deye /api/day ${res.status}`);
      const { rows } = (await res.json()) as { rows: DeyeReading[] };
      out.push(...rows);
    }
  } catch (e) {
    console.error(JSON.stringify({ message: "deye readings failed", error: String(e) }));
    if (strict) throw new Error(`inverter readings failed: ${e instanceof Error ? e.message : String(e)}`);
    return [];
  }
  return out.sort((a, b) => a.ts - b.ts);
}

// Readings already fetched for the local days from..to, so a rollup inside that
// range does not ask for them again.
export interface KnownReadings {
  from: string;
  to: string;
  rows: DeyeReading[];
}

// Recomputes daily totals for the days from..to and every session that started
// in that window or is still open. The window starts a day early so a session
// that crossed midnight is seen whole, and at the open session's start when that
// is earlier still.
export async function rollupRange(env: Env, cfg: Config, from: string, to: string, known?: KnownReadings): Promise<string[]> {
  const db = env.DB;
  const open = await db.prepare("SELECT start FROM sessions WHERE end IS NULL ORDER BY start LIMIT 1").first<{ start: number }>();
  const winStart = Math.min(dayStart(addDays(from, -1), cfg.tz), open?.start ?? Infinity);
  const winEnd = dayEnd(to, cfg.tz) + MAX_GAP_S;
  const lead = await db.prepare("SELECT * FROM samples WHERE ts < ? ORDER BY ts DESC LIMIT 1").bind(winStart).first<Sample>();
  const { results } = await db.prepare("SELECT * FROM samples WHERE ts >= ? AND ts < ? ORDER BY ts").bind(winStart, winEnd).all<Sample>();
  const rows = lead ? [lead, ...results] : results;
  // One day more than the samples: what the battery holds was put in the day before.
  const first = addDays(localDay(winStart, cfg.tz), -1);
  const deye = known && known.from <= first && known.to >= to ? known.rows : await deyeReadings(env, first, to);

  const sessions = sessionsFrom(rows, deye, cfg).filter((s) => s.start >= winStart);
  for (const s of sessions) await upsertSession(db, s);

  const days: string[] = [];
  for (let day = from; day <= to; day = addDays(day, 1)) {
    const d = rollupDay(day, rows, deye, cfg);
    const count = await db
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE start >= ? AND start < ?")
      .bind(dayStart(day, cfg.tz), dayEnd(day, cfg.tz))
      .first<{ n: number }>();
    d.sessions = count?.n ?? 0;
    await db
      .prepare(
        "INSERT INTO daily (day, kwh, solar_kwh, grid_peak_kwh, grid_offpeak_kwh, charge_min, sessions, max_kw, samples, src, battery_kwh, battery_grid_peak_kwh, battery_grid_offpeak_kwh) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
          "ON CONFLICT(day) DO UPDATE SET kwh = excluded.kwh, solar_kwh = excluded.solar_kwh, grid_peak_kwh = excluded.grid_peak_kwh, " +
          "battery_kwh = excluded.battery_kwh, battery_grid_peak_kwh = excluded.battery_grid_peak_kwh, battery_grid_offpeak_kwh = excluded.battery_grid_offpeak_kwh, " +
          "grid_offpeak_kwh = excluded.grid_offpeak_kwh, charge_min = excluded.charge_min, sessions = excluded.sessions, max_kw = excluded.max_kw, samples = excluded.samples, src = excluded.src",
      )
      .bind(d.day, d.kwh, d.solar_kwh, d.grid_peak_kwh, d.grid_offpeak_kwh, d.charge_min, d.sessions, d.max_kw, d.samples, d.src, d.battery_kwh, d.battery_grid_peak_kwh, d.battery_grid_offpeak_kwh)
      .run();
    days.push(day);
  }
  return days;
}

// `chip` is not written here: the log import fills it and a rollup keeps it.
async function upsertSession(db: D1Database, s: Session): Promise<void> {
  await db
    .prepare(
      "INSERT INTO sessions (start, end, kwh, solar_kwh, grid_peak_kwh, grid_offpeak_kwh, charge_min, max_kw, lmo, samples, src, battery_kwh, battery_grid_peak_kwh, battery_grid_offpeak_kwh) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT(start) DO UPDATE SET end = excluded.end, kwh = excluded.kwh, solar_kwh = excluded.solar_kwh, grid_peak_kwh = excluded.grid_peak_kwh, " +
        "battery_kwh = excluded.battery_kwh, battery_grid_peak_kwh = excluded.battery_grid_peak_kwh, battery_grid_offpeak_kwh = excluded.battery_grid_offpeak_kwh, " +
        "grid_offpeak_kwh = excluded.grid_offpeak_kwh, charge_min = excluded.charge_min, max_kw = excluded.max_kw, lmo = excluded.lmo, samples = excluded.samples, src = excluded.src",
    )
    .bind(s.start, s.end, s.kwh, s.solar_kwh, s.grid_peak_kwh, s.grid_offpeak_kwh, s.charge_min, s.max_kw, s.lmo, s.samples, s.src, s.battery_kwh, s.battery_grid_peak_kwh, s.battery_grid_offpeak_kwh)
    .run();
}

export async function lastRun(db: D1Database): Promise<(PollResult & { at: number }) | null> {
  return getMetaJson<PollResult & { at: number }>(db, "last_run");
}
