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
  src?: number | null;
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
  solar_kwh: number; // straight from the panels
  battery_kwh?: number; // from the house battery
  grid_peak_kwh: number;
  grid_offpeak_kwh: number;
  charge_min: number;
  max_kw: number;
  samples: number;
}

// What the grid part of a charge cost. Null without TARIFF or before its first period.
export interface Cost {
  grid_peak: number;
  grid_offpeak: number;
  battery: number; // what the grid energy cost that had been stored in the house battery
  total: number;
  solar_value: number | null; // what the solar part would have earned exported
}

export interface Daily extends Totals {
  cost?: Cost | null;
  day: string;
  sessions: number;
  src?: number; // 0 live, 1 charger log, 2 inferred
}

export interface Session extends Totals {
  cost?: Cost | null;
  start: number;
  end: number | null;
  lmo: number | null;
  src?: number;
  chip?: string | null;
}

// Sessions summed per month of their start.
export interface Monthly extends Totals {
  cost?: Cost | null;
  month: string; // YYYY-MM
  sessions: number;
  unlogged_kwh: number;
  src?: number;
}

// Meter movement the charger's log has no session for.
export interface Unlogged {
  start: number;
  end: number;
  kwh: number;
}

// Where the automatic import of the charger's log stands.
export interface ImportState {
  running: boolean;
  after: number | null; // the log is done up to this session start
  checkedAt: number;
  due?: number;
  sessions: number;
  error?: string;
  retryAt?: number;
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
  tariff: { currency: string; peak: number; offpeak: number; export: number | null } | null;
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

// Amount in the tariff's currency, written the way the visitor's locale does.
export function money(v: number | null | undefined, currency: string): string {
  return v == null ? "–" : new Intl.NumberFormat(undefined, { style: "currency", currency }).format(v);
}

// "solar worth 1,20 zł if exported" when the tariff values export, for the line under a cost.
export function solarWorth(c: Cost | null | undefined, currency: string): string {
  return c?.solar_value ? `${nw(`solar worth ${money(c.solar_value, currency)}`)} ${nw("if exported")}` : "";
}

// Share of a charge that came straight from the panels, as "68%". Needs the inverter.
export function solarPct(t: Totals | null | undefined): string {
  if (!t || t.kwh <= 0) return "–";
  return `${Math.round((100 * t.solar_kwh) / t.kwh)}%`;
}

// Tile for the part of a charge that came out of the house battery, with what
// the grid energy stored in it had cost when prices are known.
export function batteryTile(t: Totals & { cost?: Cost | null }, currency?: string): string {
  const paid = t.cost && currency ? `<span title="What the grid energy stored in the battery had cost">${nw(money(t.cost.battery, currency))} ${nw("of grid energy")}</span>` : "";
  return tile("From battery", kwh(t.battery_kwh ?? 0), "kWh", paid, "battery");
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

// Source of energy, in the order the bars stack: the colour token and the name.
export const SOURCES = {
  solar: ["--pv", "Solar"],
  battery: ["--battery", "Battery"],
  offpeak: ["--grid-2", "Grid off-peak"],
  peak: ["--grid", "Grid peak"],
  grid: ["--grid", "Grid"],
  ev: ["--ev", "Charged"],
} as const;
export type SourceKey = keyof typeof SOURCES;

// Small square in a source's colour, for labels, legends and table headers.
export function sw(key: SourceKey): string {
  return `<i class="sw" style="--c:var(${SOURCES[key][0]})"></i>`;
}

// Text that must stay on one line; a caption wraps only between these.
export function nw(text: string): string {
  return `<span class="nw">${text}</span>`;
}

// A number with its unit set smaller: 9.2 kWh.
export function val(value: string, unit = ""): string {
  return unit ? `${value}<small>${unit}</small>` : value;
}

// duration() with the units set smaller, for headline values.
export function durationHtml(min: number): string {
  return min >= 60 ? `${val(String(Math.floor(min / 60)), "h")} ${val(String(min % 60).padStart(2, "0"), "min")}` : val(String(min), "min");
}

// A tile: label, value, unit and a caption. With a source it carries that source's colour.
export function tile(label: string, value: string, unit = "kWh", sub = "", source?: SourceKey): string {
  return `<div class="tile${source ? " src" : ""}"${source ? ` style="--c:var(${SOURCES[source][0]})"` : ""}><div class="label">${label}</div>` +
    `<div class="value">${val(value, unit)}</div><div class="sub">${sub}</div></div>`;
}

// One fact as a quiet label over its value, for the cards of the Live page.
export function stat(label: string, value: string, sub = ""): string {
  return `<div class="stat"><div class="label">${label}</div><div class="value">${value}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`;
}

// The parts a charge is made of, in stacking order. Without the inverter it is grid only.
export function splitParts(t: Totals, deye: boolean): { key: SourceKey; kwh: number }[] {
  return [
    ...(deye ? [{ key: "solar" as const, kwh: t.solar_kwh }, { key: "battery" as const, kwh: t.battery_kwh ?? 0 }] : []),
    { key: "offpeak" as const, kwh: t.grid_offpeak_kwh },
    { key: "peak" as const, kwh: t.grid_peak_kwh },
  ];
}

// A charge as one stacked bar: panels, battery, grid off-peak, grid peak.
export function splitBar(t: Totals, deye: boolean, size: "sm" | "lg" = "sm"): string {
  const parts = splitParts(t, deye).filter((p) => p.kwh > 0.005);
  const sum = parts.reduce((a, p) => a + p.kwh, 0);
  const text = parts.map((p) => `${SOURCES[p.key][1]} ${kwh(p.kwh)} kWh (${Math.round((100 * p.kwh) / sum)}%)`).join(", ") || "No energy";
  return `<span class="split ${size}" role="img" aria-label="${text}" title="${text}">` +
    parts.map((p) => `<i style="flex-grow:${p.kwh.toFixed(3)};--c:var(${SOURCES[p.key][0]})"></i>`).join("") + `</span>`;
}

// The same parts as a legend with energy and share, for under a large bar.
export function splitLegend(t: Totals, deye: boolean): string {
  const parts = splitParts(t, deye);
  const sum = parts.reduce((a, p) => a + p.kwh, 0);
  return `<ul class="split-legend">${parts
    .map((p) => `<li${p.kwh > 0.005 ? "" : ` class="zero"`}>${sw(p.key)}<span>${SOURCES[p.key][1]}</span><b>${val(kwh(p.kwh), "kWh")}</b><em>${sum > 0 ? Math.round((100 * p.kwh) / sum) : 0}%</em></li>`)
    .join("")}</ul>`;
}

// Where a session or a day comes from: measured live by the Worker, rebuilt
// from the charger's own log, or inferred from the inverter's house load.
const SOURCE: Record<number, [string, string, string]> = {
  0: ["live", "Live", "Measured by this dashboard, minute by minute"],
  1: ["log", "Log", "Rebuilt from the charger's own session log: energy and times are the charger's, the power curve is an estimate"],
  2: ["inferred", "Inferred", "Missing from the charger's log: found as high house load at the inverter, energy from the charger's meter"],
};

export function sourceTag(src: number | null | undefined): string {
  const [cls, label, title] = SOURCE[src ?? 0] ?? SOURCE[0];
  return `<span class="tag ${cls}" title="${title}">${label}</span>`;
}

// A table cell with a number; zeros are set quieter so the rest stands out.
export function num(text: string): string {
  return `<td${/^(0(\.0+)?%?|–)$/.test(text) ? ` class="zero"` : ""}>${text}</td>`;
}

// Sessions as a table: start, end, charging time, energy, the split as a bar,
// solar share, battery, tariff split, peak power, mode, source and, when any
// session has one, the ID chip. Unlogged energy is listed between the sessions
// it fell between. With a currency (TARIFF is set) there is a cost column too.
export function sessionTable(rows: Session[], tz: string, deye: boolean, unlogged: Unlogged[] = [], currency?: string): string {
  const chips = rows.some((s) => s.chip);
  const head =
    `<thead><tr><th>Start</th><th>End</th><th>Charging</th><th>kWh</th><th class="l">Split</th>${deye ? `<th>${sw("solar")}Solar</th><th>${sw("battery")}Battery</th>` : ""}` +
    `<th>${sw("peak")}Peak</th><th>${sw("offpeak")}Off-peak</th>${currency ? "<th>Cost</th>" : ""}` +
    `<th>Max kW</th><th class="l">Mode</th><th class="l">Source</th>${chips ? `<th class="l">Chip</th>` : ""}</tr></thead>`;
  const session = (s: Session) => {
    const end = s.end == null ? `<span class="tag now">ongoing</span>` : dayOf(s.start, tz) === dayOf(s.end, tz) ? fmtTime(s.end, tz) : fmtDateTime(s.end, tz);
    return `<tr><td><a href="/session?start=${s.start}">${fmtDateTime(s.start, tz)}</a></td><td>${end}</td><td>${duration(s.charge_min)}</td>` +
      `<td class="strong">${kwh(s.kwh)}</td><td class="l">${splitBar(s, deye)}</td>${deye ? num(solarPct(s)) + num(kwh(s.battery_kwh ?? 0)) : ""}${num(kwh(s.grid_peak_kwh))}${num(kwh(s.grid_offpeak_kwh))}${currency ? num(money(s.cost?.total, currency)) : ""}` +
      `${num(kw(s.max_kw, 1))}<td class="l">${s.lmo == null ? "–" : MODE_LABEL[s.lmo] ?? s.lmo}</td><td class="l">${sourceTag(s.src)}</td>` +
      `${chips ? `<td class="l">${s.chip ? escapeHtml(s.chip) : "–"}</td>` : ""}</tr>`;
  };
  const gap = (u: Unlogged) =>
    `<tr class="unlogged"><td>${fmtDateTime(u.start, tz)}</td><td>${fmtDateTime(u.end, tz)}</td><td>–</td><td class="strong">${kwh(u.kwh)}</td>` +
    `<td class="l" colspan="${(deye ? 7 : 5) + (currency ? 1 : 0)}">charged some time between these two, when is not known</td>` +
    `<td class="l"><span class="tag unlogged" title="The charger's meter moved, but its log has no session for it">Unlogged</span></td>${chips ? "<td></td>" : ""}</tr>`;
  const all = [...rows.map((s) => ({ at: s.start, html: session(s) })), ...unlogged.map((u) => ({ at: u.start, html: gap(u) }))];
  all.sort((a, b) => b.at - a.at);
  return head + `<tbody>${all.map((r) => r.html).join("")}</tbody>`;
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
