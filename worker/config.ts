// Turns the string vars from wrangler.jsonc into typed config with defaults.

import { parseTariff, type Tariff } from "./tariff";

export interface HourRange {
  start: number; // inclusive, 0-23
  end: number; // exclusive, 1-24; a range may wrap past midnight (22-6)
}

export interface Config {
  title: string;
  tz: string;
  offpeak: HourRange[];
  offpeakWeekdays: number[]; // 0 = Sunday; off-peak all day
  offpeakDates: string[]; // YYYY-MM-DD local dates that are off-peak all day
  tariff: Tariff | null;
  serial: string;
  powerUnit: "W" | "kW";
  statusAgeS: number; // oldest status the cloud may answer with
  maxKw: number; // full scale of the power bar
  batteryEfficiency: number; // kWh out of the house battery per kWh put in, 0 to 1
  allowPublic: boolean;
}

// "22-6,13-15" -> [{22,6},{13,15}]
export function parseHourRanges(text: string): HourRange[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^(\d{1,2})\s*-\s*(\d{1,2})$/);
      if (!m) throw new Error(`bad hour range: ${s}`);
      const start = Number(m[1]);
      const end = Number(m[2]);
      if (start > 23 || end > 24 || start === end) throw new Error(`bad hour range: ${s}`);
      return { start, end };
    });
}

export function inRanges(hour: number, ranges: HourRange[]): boolean {
  return ranges.some((r) => (r.start < r.end ? hour >= r.start && hour < r.end : hour >= r.start || hour < r.end));
}

const WEEKDAYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

const words = (text: string) => text.toLowerCase().split(/[\s,]+/).filter(Boolean);

// "sat,sun" -> [6, 0]
export function parseWeekdays(text: string): number[] {
  return words(text).map((s) => {
    const n = WEEKDAYS.indexOf(s.slice(0, 3));
    if (n < 0) throw new Error(`bad weekday: ${s}`);
    return n;
  });
}

// "2026-12-25, 2026-12-26" -> ["2026-12-25", "2026-12-26"]
export function parseDates(text: string): string[] {
  return words(text).map((s) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new Error(`bad date: ${s}`);
    return s;
  });
}

function positive(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export function loadConfig(env: Env): Config {
  return {
    title: String(env.SITE_TITLE ?? ""),
    tz: String(env.TIMEZONE || "UTC"),
    offpeak: parseHourRanges(String(env.OFFPEAK_HOURS ?? "")),
    offpeakWeekdays: parseWeekdays(String(env.OFFPEAK_WEEKDAYS ?? "")),
    offpeakDates: parseDates(String(env.OFFPEAK_DATES ?? "")),
    tariff: parseTariff(env.TARIFF),
    serial: String(env.GOE_SERIAL ?? "").trim(),
    powerUnit: String(env.GOE_POWER_UNIT) === "kW" ? "kW" : "W",
    statusAgeS: positive(env.GOE_STATUS_AGE_S, 120),
    maxKw: positive(env.MAX_KW, 11),
    batteryEfficiency: Math.min(1, positive(env.BATTERY_EFFICIENCY, 0.9)),
    allowPublic: String(env.ALLOW_PUBLIC) === "true",
  };
}
