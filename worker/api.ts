// Small JSON API read by the static pages. All paths start with /api/.

import type { Config } from "./config";
import { GoeClient } from "./goe";
import { importLog } from "./import";
import { deyeReadings, lastRun, rollupRange, runPoll, type Latest } from "./ingest";
import { allMeta, getMetaJson } from "./meta";
import type { Daily, Sample, Session } from "./rollup";
import { addDays, dayEnd, dayStart, isDay, localDay, zoneFor, type Zone } from "./time";

const MANUAL_MIN_GAP_S = 10;
const MAX_RANGE_DAYS = 400;

// Config keys the Set card may write, with the values the charger accepts.
const SETTABLE: Record<string, (v: number) => boolean> = {
  amp: (v) => Number.isInteger(v) && v >= 6 && v <= 32, // requested current, A
  frc: (v) => [0, 1, 2].includes(v), // neutral, off, on
  lmo: (v) => [3, 4, 5].includes(v), // default, eco, next trip
  psm: (v) => [0, 1, 2].includes(v), // phases: auto, one, three
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function handleApi(request: Request, env: Env, cfg: Config): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "");
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);

  if (request.method === "GET" && path === "/api/config") {
    const latest = await getMetaJson<Latest>(db, "latest");
    return json({
      title: cfg.title || latest?.status.fna || "Charger",
      timezone: cfg.tz,
      offpeak: cfg.offpeak,
      maxKw: cfg.maxKw,
      powerUnit: cfg.powerUnit,
      deye: Boolean(env.DEYE),
      firmware: latest?.status.fwv ?? null,
    });
  }

  if (request.method === "GET" && path === "/api/status") {
    const meta = await allMeta(db);
    const calls = Object.fromEntries(
      Object.entries(meta)
        .filter(([k]) => k.startsWith("api_calls:"))
        .map(([k, v]) => [k.slice("api_calls:".length), Number(v)]),
    );
    const parse = (k: string) => (meta[k] ? JSON.parse(meta[k]) : null);
    return json({
      now,
      lastRun: parse("last_run"),
      cloudError: parse("cloud_error"),
      backoffUntil: Number(meta.backoff_until) || null,
      apiCalls: calls,
      rateLimitHeaders: parse("ratelimit_headers"),
      config: { timezone: cfg.tz, offpeak: cfg.offpeak, powerUnit: cfg.powerUnit, statusAgeS: cfg.statusAgeS },
    });
  }

  if (request.method === "GET" && path === "/api/latest") {
    const latest = await getMetaJson<Latest>(db, "latest");
    const session = await db.prepare("SELECT * FROM sessions WHERE end IS NULL ORDER BY start DESC LIMIT 1").first<Session>();
    const last = await db.prepare("SELECT * FROM sessions WHERE end IS NOT NULL ORDER BY start DESC LIMIT 1").first<Session>();
    const today = await db.prepare("SELECT * FROM daily WHERE day = ?").bind(localDay(now, cfg.tz)).first<Daily>();
    return json({ now, latest, session, lastSession: last, today });
  }

  if (request.method === "GET" && path === "/api/day") {
    const day = url.searchParams.get("date") ?? localDay(now, cfg.tz);
    if (!isDay(day)) return json({ error: "date must be YYYY-MM-DD" }, 400);
    const start = dayStart(day, cfg.tz);
    const end = dayEnd(day, cfg.tz);
    const { results: rows } = await db.prepare("SELECT * FROM samples WHERE ts >= ? AND ts < ? ORDER BY ts").bind(start, end).all<Sample>();
    const { results: sessions } = await db
      .prepare("SELECT * FROM sessions WHERE start < ? AND (end IS NULL OR end >= ?) ORDER BY start")
      .bind(end, start)
      .all<Session>();
    const daily = await db.prepare("SELECT * FROM daily WHERE day = ?").bind(day).first<Daily>();
    const deye = await deyeReadings(env, day, day);
    return json({ day, start, end, rows, deye, sessions, daily, zones: zoneSegments(start, end, cfg) });
  }

  // Days with a car connected or energy delivered, oldest first. The Day page
  // steps through these and skips the rest.
  if (request.method === "GET" && path === "/api/days") {
    const { results } = await db.prepare("SELECT day FROM daily WHERE kwh > 0 OR sessions > 0 ORDER BY day").all<{ day: string }>();
    return json({ days: results.map((r) => r.day) });
  }

  if (request.method === "GET" && (path === "/api/daily" || path === "/api/sessions")) {
    const to = url.searchParams.get("to") ?? localDay(now, cfg.tz);
    const from = url.searchParams.get("from") ?? addDays(to, -29);
    if (!isDay(from) || !isDay(to) || from > to) return json({ error: "from/to must be YYYY-MM-DD, from <= to" }, 400);
    if (addDays(from, MAX_RANGE_DAYS) < to) return json({ error: `range over ${MAX_RANGE_DAYS} days` }, 400);
    if (path === "/api/sessions") {
      const { results } = await db
        .prepare("SELECT * FROM sessions WHERE start >= ? AND start < ? ORDER BY start DESC")
        .bind(dayStart(from, cfg.tz), dayEnd(to, cfg.tz))
        .all<Session>();
      // Meter movement the charger's log has no session for, see import.ts.
      const { results: unlogged } = await db
        .prepare("SELECT * FROM unlogged WHERE start < ? AND end >= ? ORDER BY start DESC")
        .bind(dayEnd(to, cfg.tz), dayStart(from, cfg.tz))
        .all<{ start: number; end: number; kwh: number }>();
      return json({ from, to, rows: results, unlogged });
    }
    const { results } = await db.prepare("SELECT * FROM daily WHERE day >= ? AND day <= ? ORDER BY day").bind(from, to).all<Daily>();
    // One row per day, days without a sample included.
    const byDay = new Map(results.map((d) => [d.day, d]));
    const rows: Daily[] = [];
    for (let day = from; day <= to; day = addDays(day, 1)) rows.push(byDay.get(day) ?? emptyDaily(day));
    return json({ from, to, rows });
  }

  if (request.method === "POST" && path === "/api/poll") {
    const last = await lastRun(db);
    if (last && now - last.at < MANUAL_MIN_GAP_S) return json({ skipped: `last poll ${now - last.at}s ago`, lastRun: last }, 429);
    return json(await runPoll(env, cfg, "manual"));
  }

  // Recompute totals and sessions from stored samples, e.g. after changing OFFPEAK_HOURS.
  if (request.method === "POST" && path === "/api/rollup") {
    const to = url.searchParams.get("to") ?? localDay(now, cfg.tz);
    const from = url.searchParams.get("from") ?? addDays(to, -29);
    if (!isDay(from) || !isDay(to) || from > to) return json({ error: "from/to must be YYYY-MM-DD, from <= to" }, 400);
    if (addDays(from, MAX_RANGE_DAYS) < to) return json({ error: `range over ${MAX_RANGE_DAYS} days` }, 400);
    let days = 0;
    for (let d = from; d <= to; d = addDays(d, 1)) days += (await rollupRange(env, cfg, d, d)).length;
    return json({ from, to, days });
  }

  // Rebuilds what the Worker did not see from the charger's own session log.
  // `from` and `to` narrow it to sessions that started on those days.
  if (request.method === "POST" && path === "/api/import") {
    const from = url.searchParams.get("from");
    const to = url.searchParams.get("to");
    if ((from != null && !isDay(from)) || (to != null && !isDay(to)) || (from != null && to != null && from > to)) {
      return json({ error: "from/to must be YYYY-MM-DD, from <= to" }, 400);
    }
    return json(await importLog(env, cfg, from, to));
  }

  // Writes config keys to the charger: { "amp": 10, "frc": 2, ... }.
  if (request.method === "POST" && path === "/api/set") {
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") return json({ error: "JSON object expected" }, 400);
    const params: Record<string, string> = {};
    for (const [k, v] of Object.entries(body)) {
      const ok = SETTABLE[k];
      if (!ok || typeof v !== "number" || !ok(v)) return json({ error: `cannot set ${k} to ${String(v)}` }, 400);
      params[k] = String(v);
    }
    if (!Object.keys(params).length) return json({ error: "nothing to set" }, 400);
    const http = await new GoeClient(env, db, cfg.serial).set(params);
    return json({ sent: params, http }, http === 202 ? 200 : 502);
  }

  return json({ error: "not found" }, 404);
}

function emptyDaily(day: string): Daily {
  return { day, kwh: 0, solar_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, charge_min: 0, sessions: 0, max_kw: 0, samples: 0, src: 0 };
}

// Consecutive tariff zone segments covering [start, end), for shading the day chart.
function zoneSegments(start: number, end: number, cfg: Config): { start: number; end: number; zone: Zone }[] {
  const out: { start: number; end: number; zone: Zone }[] = [];
  for (let t = start; t < end; t += 300) {
    const zone = zoneFor(t, cfg.tz, cfg.offpeak);
    const last = out[out.length - 1];
    if (last && last.zone === zone) last.end = t + 300;
    else out.push({ start: t, end: t + 300, zone });
  }
  return out;
}
