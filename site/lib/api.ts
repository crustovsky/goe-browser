export interface Sample {
  ts: number;
  car: number | null;
  kw: number | null;
  eto_kwh: number | null;
  wh_kwh: number | null;
  amp: number | null;
  acu: number | null;
  phases: number | null;
  lmo: number | null;
  err: number | null;
}

export interface DeyeReading {
  ts: number;
  pv_kw: number | null;
  grid_kw: number | null;
  load_kw: number | null;
  battery_kw: number | null;
}

export interface Totals {
  kwh: number;
  solar_kwh: number;
  grid_peak_kwh: number;
  grid_offpeak_kwh: number;
  charge_min: number;
  max_kw: number;
  samples: number;
}

export interface Daily extends Totals {
  day: string;
  sessions: number;
}

export interface Session extends Totals {
  start: number;
  end: number | null;
  lmo: number | null;
}

export interface Status {
  car?: number | null;
  nrg?: (number | null)[];
  wh?: number | null;
  eto?: number | null;
  amp?: number | null;
  acu?: number | null;
  alw?: boolean | null;
  frc?: number | null;
  lmo?: number | null;
  err?: number | null;
  fsp?: boolean | null;
  cdi?: { type?: number; value?: number } | null;
  modelStatus?: number | null;
  tma?: (number | null)[];
  fwv?: string | null;
  fna?: string | null;
  psm?: number | null;
  ama?: number | null;
  dwo?: number | null;
  cbl?: number | null;
}

export interface Latest {
  fetchedAt: number;
  ts: number;
  status: Status;
  sample: Sample;
}

export interface AppConfig {
  title: string;
  timezone: string;
  offpeak: { start: number; end: number }[];
  maxKw: number;
  powerUnit: "W" | "kW";
  deye: boolean;
  firmware: string | null;
}

export const CAR_LABEL: Record<number, string> = { 0: "Unknown", 1: "No car", 2: "Charging", 3: "Waiting for car", 4: "Complete", 5: "Error" };
export const MODE_LABEL: Record<number, string> = { 3: "Default", 4: "Eco", 5: "Next trip" };
export const ERROR_LABEL: Record<number, string> = {
  0: "none", 1: "FI AC", 2: "FI DC", 3: "phase", 4: "overvoltage", 5: "overcurrent", 6: "diode", 7: "PP invalid",
  8: "ground invalid", 9: "contactor stuck", 10: "contactor missing", 11: "FI unknown", 12: "unknown", 13: "overtemperature",
  14: "no communication", 15: "lock stuck open", 16: "lock stuck locked",
};

export async function api<T = unknown>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  if (!res.ok) {
    let msg = `${res.status}`;
    try {
      msg = (await res.json()).error ?? msg;
    } catch {}
    throw new Error(msg);
  }
  return res.json();
}

export function kw(v: number | null | undefined, digits = 2): string {
  return v == null ? "–" : v.toFixed(digits);
}

export function kwh(v: number | null | undefined): string {
  return v == null ? "–" : v.toFixed(1);
}

// Share of a charge that did not come from the grid, as "68%". Needs the inverter.
export function solarPct(t: Totals | null | undefined): string {
  if (!t || t.kwh <= 0) return "–";
  return `${Math.round((100 * t.solar_kwh) / t.kwh)}%`;
}

// 75 -> "1 h 15 min", 20 -> "20 min"
export function duration(min: number): string {
  return min >= 60 ? `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, "0")} min` : `${min} min`;
}

export function timeAgo(ts: number, now = Math.floor(Date.now() / 1000)): string {
  const s = Math.max(0, now - ts);
  if (s < 90) return `${s} s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function fmtTime(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, hour: "2-digit", minute: "2-digit" }).format(new Date(ts * 1000));
}

export function fmtDateTime(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-GB", { timeZone: tz, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(new Date(ts * 1000));
}

// Day of a timestamp in a given IANA timezone, YYYY-MM-DD.
export function dayOf(ts: number, tz: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(new Date(ts * 1000));
}

export function todayIn(tz: string): string {
  return dayOf(Math.floor(Date.now() / 1000), tz);
}

export function addDays(day: string, n: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
}

export function qs(name: string): string | null {
  return new URLSearchParams(location.search).get(name);
}

export function setQs(params: Record<string, string>): void {
  const u = new URL(location.href);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  history.replaceState(null, "", u);
}

export function cssVar(name: string): string {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export function tile(label: string, value: string, unit = "kWh", sub = ""): string {
  return `<div class="tile"><div class="label">${label}</div><div class="value">${value}<small>${unit}</small></div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
}

// Session rows as a table body: start, end, duration, energy, solar share, tariff split, peak power, mode.
export function sessionRows(rows: Session[], tz: string, deye: boolean): string {
  return rows
    .map((s) => {
      const end = s.end == null ? "ongoing" : dayOf(s.start, tz) === dayOf(s.end, tz) ? fmtTime(s.end, tz) : fmtDateTime(s.end, tz);
      return `<tr><td><a href="/day?date=${dayOf(s.start, tz)}">${fmtDateTime(s.start, tz)}</a></td><td>${end}</td><td>${duration(s.charge_min)}</td>` +
        `<td>${kwh(s.kwh)}</td>${deye ? `<td>${solarPct(s)}</td>` : ""}<td>${kwh(s.grid_peak_kwh)}</td><td>${kwh(s.grid_offpeak_kwh)}</td>` +
        `<td>${kw(s.max_kw, 1)}</td><td>${s.lmo == null ? "–" : MODE_LABEL[s.lmo] ?? s.lmo}</td></tr>`;
    })
    .join("");
}

export function sessionHead(deye: boolean): string {
  return `<thead><tr><th>Start</th><th>End</th><th>Charging</th><th>kWh</th>${deye ? "<th>Solar</th>" : ""}<th>Peak</th><th>Off-peak</th><th>Max kW</th><th>Mode</th></tr></thead>`;
}
