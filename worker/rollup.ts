// Daily totals and charging sessions from the stored samples. Pure, no I/O.
//
// Energy comes from the charger's own meter (`eto`, total Wh): the difference
// between consecutive samples is exact however far apart they are. Power is
// only integrated when a counter value is missing. The solar share of each
// interval comes from the inverter reading nearest in time: whatever the house
// imports from the grid while the car charges is counted against the car
// first, then whatever the house battery is discharging, and only the rest
// came straight from the panels. The car is the load that would not otherwise
// be there, so it gets the source the inverter reaches for last.
//
// Battery energy is not free when the battery was filled from the grid. For
// every kWh the car took from the battery, the grid energy it cost to put
// there is recorded by tariff zone (battery_grid_*_kwh): the grid's share of
// what the battery charged in the 24 hours before, divided by the battery's
// efficiency. Energy the battery took from the panels costs nothing.

import type { Config } from "./config";
import { dayEnd, dayStart, zoneFor, type ZoneConfig } from "./time";

export type RollupConfig = ZoneConfig & Pick<Config, "batteryEfficiency">;

export const CAR = { UNKNOWN: 0, IDLE: 1, CHARGING: 2, WAIT: 3, COMPLETE: 4, ERROR: 5 } as const;

// Where a sample came from: polled live by the Worker, rebuilt from a session in
// the charger's own log, or inferred from the inverter's house load for a charge
// the log lost (see backfill.ts). Sessions and days carry the highest value of
// their samples, so anything not measured live stays marked.
export const SRC = { LIVE: 0, LOG: 1, INFERRED: 2 } as const;

export interface Sample {
  ts: number;
  car: number | null;
  kw: number | null;
  eto_kwh: number | null; // meter total
  wh_kwh: number | null; // since the car was connected
  amp: number | null;
  acu: number | null;
  phases: number | null;
  lmo: number | null;
  err: number | null;
  src?: number | null; // SRC, missing means live
}

// One inverter reading from deyecloud-browser. grid_kw positive = import.
export interface DeyeReading {
  ts: number;
  pv_kw: number | null;
  grid_kw: number | null;
  load_kw: number | null;
  battery_kw: number | null;
}

export interface Totals {
  kwh: number;
  solar_kwh: number; // straight from the panels
  battery_kwh: number; // from the house battery
  grid_peak_kwh: number; // straight from the grid
  grid_offpeak_kwh: number;
  battery_grid_peak_kwh: number; // grid energy it took to put battery_kwh into the battery
  battery_grid_offpeak_kwh: number;
  charge_min: number;
  max_kw: number;
  samples: number;
  src: number; // SRC
}

export interface Daily extends Totals {
  day: string;
  sessions: number;
}

export interface Session extends Totals {
  start: number;
  end: number | null; // null while the car is still connected
  lmo: number | null;
  chip?: string | null; // ID chip name, from the charger's log
}

// Power integration (when the meter value is missing) stops at this gap, so an
// outage does not stretch the last known power. Counter differences ignore it.
export const MAX_GAP_S = 900;
const NOMINAL_GAP_S = 60;
// A silence this long ends a session even without seeing the car leave.
const SESSION_GAP_S = 3600;
// Inverter readings further than this from a sample are not used for it.
const MATCH_S = 600;
// The battery's charge is taken to be what went into it over this long before.
const BATTERY_LOOKBACK_S = 86400;

export const connected = (s: Sample): boolean => s.car != null && s.car !== CAR.UNKNOWN && s.car !== CAR.IDLE;

function emptyTotals(): Totals {
  return { kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh: 0, charge_min: 0, max_kw: 0, samples: 0, src: SRC.LIVE };
}

// kWh delivered between two consecutive samples.
export function energyBetween(a: Sample, b: Sample): number {
  if (a.eto_kwh != null && b.eto_kwh != null && b.eto_kwh >= a.eto_kwh) return b.eto_kwh - a.eto_kwh;
  const h = Math.min(Math.max(b.ts - a.ts, 0), MAX_GAP_S) / 3600;
  return (a.kw ?? 0) * h;
}

// The reading nearest to ts, if one is within MATCH_S. `deye` sorted by ts.
export function nearest(deye: DeyeReading[], ts: number): DeyeReading | null {
  let lo = 0;
  let hi = deye.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (deye[mid].ts < ts) lo = mid + 1;
    else hi = mid;
  }
  const best = [deye[lo - 1], deye[lo]].filter((r): r is DeyeReading => r != null && Math.abs(r.ts - ts) <= MATCH_S);
  best.sort((x, y) => Math.abs(x.ts - ts) - Math.abs(y.ts - ts));
  return best[0] ?? null;
}

// Grid kWh, by zone, that one kWh taken out of the battery at `ts` cost.
export type BatteryOrigin = (ts: number) => { peak: number; offpeak: number };

// Where the battery's charge came from. A reading with the battery charging
// while the house imports counts the charging as grid energy up to the
// import, in that moment's zone; the rest came from the panels. `deye` sorted
// by ts, 5 minute readings; a gap longer than 10 minutes is not stretched.
export function batteryOrigin(deye: DeyeReading[], cfg: RollupConfig): BatteryOrigin {
  const n = deye.length;
  const charged = new Float64Array(n + 1);
  const peak = new Float64Array(n + 1);
  const offpeak = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    const r = deye[i];
    const h = Math.min(Math.max((deye[i + 1]?.ts ?? r.ts + 300) - r.ts, 0), 600) / 3600;
    const charge = Math.max(0, -(r.battery_kw ?? 0)) * h;
    const fromGrid = Math.min(charge, Math.max(0, r.grid_kw ?? 0) * h);
    const isPeak = fromGrid > 0 && zoneFor(r.ts, cfg) === "peak";
    charged[i + 1] = charged[i] + charge;
    peak[i + 1] = peak[i] + (isPeak ? fromGrid : 0);
    offpeak[i + 1] = offpeak[i] + (isPeak ? 0 : fromGrid);
  }
  const before = (ts: number) => {
    let lo = 0;
    let hi = n;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (deye[mid].ts < ts) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  return (ts) => {
    const from = before(ts - BATTERY_LOOKBACK_S);
    const to = before(ts);
    const kwh = charged[to] - charged[from];
    // Nothing seen going in: no way to tell, so it is not charged for.
    if (kwh < 0.05) return { peak: 0, offpeak: 0 };
    const per = 1 / (kwh * cfg.batteryEfficiency);
    return { peak: (peak[to] - peak[from]) * per, offpeak: (offpeak[to] - offpeak[from]) * per };
  };
}

// Adds the interval that starts at sample a and ends at sample b.
function addInterval(t: Totals, a: Sample, b: Sample, deye: DeyeReading[], cfg: RollupConfig, origin: BatteryOrigin): void {
  const e = energyBetween(a, b);
  const r = nearest(deye, a.ts);
  const kw = a.kw ?? 0;
  const gridFrac = r && kw > 0 ? Math.min(1, Math.max(0, r.grid_kw ?? 0) / kw) : r ? 0 : 1;
  const batteryFrac = r && kw > 0 ? Math.min(1 - gridFrac, Math.max(0, r.battery_kw ?? 0) / kw) : 0;
  const grid = e * gridFrac;
  const battery = e * batteryFrac;
  t.kwh += e;
  t.battery_kwh += battery;
  t.solar_kwh += Math.max(0, e - grid - battery);
  if (zoneFor(a.ts, cfg) === "peak") t.grid_peak_kwh += grid;
  else t.grid_offpeak_kwh += grid;
  if (battery > 0) {
    const cost = origin(a.ts);
    t.battery_grid_peak_kwh += battery * cost.peak;
    t.battery_grid_offpeak_kwh += battery * cost.offpeak;
  }
  if (a.car === CAR.CHARGING) t.charge_min += Math.min(b.ts - a.ts, MAX_GAP_S) / 60;
  t.max_kw = Math.max(t.max_kw, kw);
  t.src = Math.max(t.src, a.src ?? SRC.LIVE);
  t.samples++;
}

function finish<T extends Totals>(t: T): T {
  t.charge_min = Math.round(t.charge_min);
  return t;
}

// `rows` must be sorted by ts ascending and may include samples after the day
// ends; those only close the last interval of the day. The session count is
// filled in by the caller from the sessions table.
export function rollupDay(day: string, rows: Sample[], deye: DeyeReading[], cfg: RollupConfig): Daily {
  const origin = batteryOrigin(deye, cfg);
  const start = dayStart(day, cfg.tz);
  const end = dayEnd(day, cfg.tz);
  const d: Daily = { day, sessions: 0, ...emptyTotals() };
  for (let i = 0; i < rows.length; i++) {
    const a = rows[i];
    if (a.ts < start || a.ts >= end) continue;
    const b = rows[i + 1];
    if (b) addInterval(d, a, b, deye, cfg, origin);
    else {
      d.max_kw = Math.max(d.max_kw, a.kw ?? 0);
      d.src = Math.max(d.src, a.src ?? SRC.LIVE);
      d.samples++;
    }
  }
  return finish(d);
}

// A session runs from the first sample with a car connected to the first sample
// without one. A session already running at rows[0] is dropped: its start is
// unknown here and it was stored by an earlier run that saw it begin, so pass
// one sample from before the window to make that explicit. `wh` (the charger's
// own counter since the car was connected) wins over the summed intervals when
// it is larger, which happens when the first minute of charging fell before the
// first sample; the split is scaled up to match.
export function sessionsFrom(rows: Sample[], deye: DeyeReading[], cfg: RollupConfig): Session[] {
  const origin = batteryOrigin(deye, cfg);
  const out: Session[] = [];
  let open: Session | null = null;
  let truncated = false;
  let wh = 0;

  const close = (end: number | null) => {
    if (open && !truncated) {
      if (wh > open.kwh) {
        const f = open.kwh > 0 ? wh / open.kwh : 0;
        open.solar_kwh *= f;
        open.battery_kwh *= f;
        open.battery_grid_peak_kwh *= f;
        open.battery_grid_offpeak_kwh *= f;
        open.grid_peak_kwh *= f;
        open.grid_offpeak_kwh *= f;
        open.kwh = wh;
      }
      out.push(finish({ ...open, end }));
    }
    open = null;
  };

  for (let i = 0; i < rows.length; i++) {
    const s = rows[i];
    const prev = rows[i - 1];
    if (open && prev && s.ts - prev.ts > SESSION_GAP_S) close(prev.ts);
    if (!open && connected(s)) {
      open = { start: s.ts, end: null, lmo: null, ...emptyTotals() };
      truncated = i === 0;
      wh = 0;
    }
    if (!open) continue;
    if (prev && prev.ts >= open.start) addInterval(open, prev, s, deye, cfg, origin);
    if (s.lmo != null) open.lmo = s.lmo;
    open.src = Math.max(open.src, s.src ?? SRC.LIVE);
    if (s.wh_kwh != null) wh = Math.max(wh, s.wh_kwh);
    if (!connected(s)) close(s.ts);
  }
  if (open) {
    open.samples++;
    close(null);
  }
  return out;
}
