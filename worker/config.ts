// Turns the string vars from wrangler.jsonc into typed config with defaults.

export interface HourRange {
  start: number; // inclusive, 0-23
  end: number; // exclusive, 1-24; a range may wrap past midnight (22-6)
}

export interface Config {
  title: string;
  tz: string;
  offpeak: HourRange[];
  serial: string;
  powerUnit: "W" | "kW";
  statusAgeS: number; // oldest status the cloud may answer with
  maxKw: number; // full scale of the power bar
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

function positive(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

export function loadConfig(env: Env): Config {
  return {
    title: String(env.SITE_TITLE ?? ""),
    tz: String(env.TIMEZONE || "UTC"),
    offpeak: parseHourRanges(String(env.OFFPEAK_HOURS ?? "")),
    serial: String(env.GOE_SERIAL ?? "").trim(),
    powerUnit: String(env.GOE_POWER_UNIT) === "kW" ? "kW" : "W",
    statusAgeS: positive(env.GOE_STATUS_AGE_S, 120),
    maxKw: positive(env.MAX_KW, 11),
    allowPublic: String(env.ALLOW_PUBLIC) === "true",
  };
}
