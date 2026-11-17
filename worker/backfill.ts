// Rebuilds samples for charges the Worker did not see, from the charger's own
// session log. Pure, no I/O; import.ts does the fetching and storing.
//
// The log has one row per session: start, end, energy, the meter before and
// after, the time current was flowing and the peak power. That is turned into
// one sample a minute, so the normal rollup produces the session, the daily
// totals and the tariff split from it. When the energy flowed inside the
// session is not in the log: with an inverter it is read off the house load,
// without one the charge is assumed to start at plug-in.
//
// The meter can also move between two logged sessions, when the charger lost a
// session (a restart in the middle of a charge does that). With an inverter the
// charge is found as a stretch of high house load in that window and rebuilt as
// an inferred session; otherwise the energy is reported as unlogged.

import { CAR, SRC, nearest, type DeyeReading, type Sample } from "./rollup";

// One session of the charger's log. Times in unix seconds, energy in kWh.
export interface LogSession {
  start: number;
  end: number;
  kwh: number;
  etoStart: number | null; // meter before
  etoEnd: number | null; // meter after
  chargeS: number | null; // seconds with current flowing
  maxKw: number | null;
  chip: string | null; // name of the ID chip that started it
}

// Meter movement between two consecutive logged sessions.
export interface Gap {
  start: number; // end of the session before
  end: number; // start of the session after
  kwh: number;
  eto: number; // meter at `start`
}

const STEP_S = 60;
// Spacing of the inverter readings.
const READING_S = 300;
// Readings this far apart still belong to one charge.
const RUN_GAP_S = 900;
// Meter movement below this is rounding, not a lost session.
const MIN_GAP_KWH = 0.05;
// Below this a car is not charging: 6 A on one phase is 1.4 kW.
const MIN_CHARGE_KW = 1;
// A sample this long before and after a rebuilt session shows the car as gone.
const EDGE_S = 60;

const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

// "02:09:42" -> 7782
function seconds(v: unknown): number | null {
  const m = typeof v === "string" ? v.match(/^(\d+):(\d{2}):(\d{2})$/) : null;
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
}

// Rows of the export, as `direct_json` returns them, oldest first. Running and
// broken rows are left out.
export function parseLog(data: unknown): LogSession[] {
  const rows = (data as { data?: unknown } | null)?.data;
  if (!Array.isArray(rows)) throw new Error("charger log: no data array");
  const out: LogSession[] = [];
  for (const r of rows as Record<string, unknown>[]) {
    const start = num(r.startUnix);
    const end = num(r.endUnix);
    const kwh = num(r.energy);
    if (start == null || end == null || kwh == null || r.still_running === true) continue;
    if (end <= start || kwh < 0) continue;
    const chip = typeof r.id_chip_name === "string" && r.id_chip_name.trim() ? r.id_chip_name.trim() : null;
    out.push({
      start: Math.floor(start / 1000),
      end: Math.floor(end / 1000),
      kwh,
      etoStart: num(r.eto_start),
      etoEnd: num(r.eto_end),
      chargeS: seconds(r.seconds_charged),
      maxKw: num(r.max_power),
      chip,
    });
  }
  return out.sort((a, b) => a.start - b.start);
}

// The usual charging power of this charger: the median peak of the real charges.
export function typicalKw(log: LogSession[]): number | null {
  const peaks = log.filter((s) => s.kwh >= 1 && s.maxKw != null && s.maxKw > 0).map((s) => s.maxKw as number);
  if (!peaks.length) return null;
  peaks.sort((a, b) => a - b);
  return peaks[peaks.length >> 1];
}

// `log` sorted by start.
export function gapsOf(log: LogSession[]): Gap[] {
  const out: Gap[] = [];
  for (let i = 1; i < log.length; i++) {
    const a = log[i - 1];
    const b = log[i];
    if (a.etoEnd == null || b.etoStart == null || b.start <= a.end) continue;
    const kwh = b.etoStart - a.etoEnd;
    if (kwh >= MIN_GAP_KWH) out.push({ start: a.end, end: b.start, kwh, eto: a.etoEnd });
  }
  return out;
}

function sample(ts: number, car: number, kw: number, eto: number | null, wh: number, src: number): Sample {
  return { ts, car, kw, eto_kwh: eto, wh_kwh: wh, amp: null, acu: null, phases: null, lmo: null, err: null, src };
}

// The car's share of the house load at each reading: the load minus a constant
// base load, capped at the charger's power, with the base chosen so the total
// matches `kwh`. `hours` is how long one reading stands for. null when the load
// cannot hold that much energy even with no base load at all.
export function carShare(loads: (number | null)[], hours: number, kwh: number, cap: number): number[] | null {
  const share = (l: number | null, base: number) => Math.min(Math.max((l ?? 0) - base, 0), cap);
  const total = (base: number) => loads.reduce((sum: number, l) => sum + share(l, base), 0) * hours;
  if (kwh <= 0 || total(0) < kwh) return null;
  let lo = 0;
  let hi = loads.reduce((m: number, l) => Math.max(m, l ?? 0), 0);
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (total(mid) >= kwh) lo = mid;
    else hi = mid;
  }
  return loads.map((l) => (share(l, lo) < MIN_CHARGE_KW ? 0 : share(l, lo)));
}

// Relative charging power for each minute of a session. With inverter readings
// over the session the house load decides; otherwise the charge is placed at
// the start of the session, for as long as the log says current was flowing.
function minuteWeights(s: LogSession, n: number, deye: DeyeReading[]): number[] {
  if (deye.length) {
    const loads = Array.from({ length: n }, (_, i) => nearest(deye, s.start + i * STEP_S + STEP_S / 2)?.load_kw ?? null);
    if (loads.filter((l) => l != null).length >= n * 0.8) {
      const share = carShare(loads, STEP_S / 3600, s.kwh, s.maxKw != null && s.maxKw > 0 ? s.maxKw : Infinity);
      if (share?.some((c) => c > 0)) return share;
    }
  }
  const m = Math.ceil((s.chargeS != null && s.chargeS > 0 ? s.chargeS : s.end - s.start) / STEP_S);
  return Array.from({ length: n }, (_, i) => (i < m ? 1 : 0));
}

// One sample a minute for a logged session, an idle one just before it and one
// at its end. The meter runs from etoStart to etoEnd, so the rollup gets the
// logged energy exactly.
export function sessionSamples(s: LogSession, deye: DeyeReading[]): Sample[] {
  const n = Math.max(1, Math.ceil((s.end - s.start) / STEP_S));
  const len = (i: number) => Math.min(s.start + (i + 1) * STEP_S, s.end) - (s.start + i * STEP_S);
  const weights = minuteWeights(s, n, deye).map((w, i) => w * len(i));
  const sum = weights.reduce((a, w) => a + w, 0);
  const eto = (done: number) => (s.etoStart == null ? null : s.etoStart + done);

  const out: Sample[] = [sample(s.start - EDGE_S, CAR.IDLE, 0, eto(0), 0, SRC.LOG)];
  let done = 0;
  for (let i = 0; i < n; i++) {
    const e = sum > 0 ? (s.kwh * weights[i]) / sum : 0;
    const car = e > 0 ? CAR.CHARGING : done < s.kwh - 1e-9 ? CAR.WAIT : CAR.COMPLETE;
    out.push(sample(s.start + i * STEP_S, car, e / (len(i) / 3600), eto(done), done, SRC.LOG));
    done += e;
  }
  out.push(sample(s.end, CAR.IDLE, 0, s.etoEnd ?? eto(s.kwh), 0, SRC.LOG));
  return out;
}

// Looks for the charge behind a meter gap in the inverter's house load: readings
// at or above half the usual charging power, grouped into runs. Each run becomes
// a session. The gap's energy follows the load where the load can hold it and is
// spread evenly otherwise. Returns null when the readings do not explain the
// energy, which leaves it unlogged.
export function inferredSamples(g: Gap, deye: DeyeReading[], typical: number | null): Sample[] | null {
  if (typical == null) return null;
  const hits = deye.filter((r) => r.ts - EDGE_S > g.start && r.ts + READING_S + EDGE_S < g.end && (r.load_kw ?? 0) >= typical / 2);
  if (!hits.length) return null;
  const hours = READING_S / 3600;
  const mean = g.kwh / (hits.length * hours);
  if (mean < typical * 0.5 || mean > typical * 1.5) return null;
  const share = carShare(hits.map((r) => r.load_kw), hours, g.kwh, Infinity) ?? hits.map(() => 1);
  const sum = share.reduce((a, c) => a + c, 0);
  if (sum <= 0) return null;

  const out: Sample[] = [];
  let done = 0;
  let runStart = 0;
  hits.forEach((r, i) => {
    const prev = hits[i - 1];
    if (!prev || r.ts - prev.ts > RUN_GAP_S) {
      if (prev) out.push(sample(prev.ts + READING_S, CAR.IDLE, 0, g.eto + done, 0, SRC.INFERRED));
      out.push(sample(r.ts - EDGE_S, CAR.IDLE, 0, g.eto + done, 0, SRC.INFERRED));
      runStart = done;
    }
    const e = (g.kwh * share[i]) / sum;
    out.push(sample(r.ts, CAR.CHARGING, e / hours, g.eto + done, done - runStart, SRC.INFERRED));
    done += e;
  });
  out.push(sample(hits[hits.length - 1].ts + READING_S, CAR.IDLE, 0, g.eto + g.kwh, 0, SRC.INFERRED));
  return out;
}

// For a gap that could not be placed: an idle sample without a meter value
// right after the session before it. The rollup takes energy from meter
// differences, and a missing value on either side makes it fall back to the
// power, which is zero here. So the jump stays out of the daily totals instead
// of landing on the day of the last session.
export function meterBreak(g: Gap): Sample {
  return sample(g.start + EDGE_S, CAR.IDLE, 0, null, 0, SRC.LOG);
}
