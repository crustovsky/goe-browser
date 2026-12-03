// Small JSON API read by the static pages. All paths start with /api/.

import type { Config } from "./config";
import { addCost, chargeCost, type Cost } from "./cost";
import { GoeClient } from "./goe";
import { restartImport } from "./import";
import { deyeReadings, lastRun, rollupRange, runPoll, type Latest } from "./ingest";
import { allMeta, getMetaJson } from "./meta";
import type { Daily, Sample, Session } from "./rollup";
import { periodFor } from "./tariff";
import { addDays, dayEnd, dayStart, isDay, localDay, zoneFor, type Zone } from "./time";

const MANUAL_MIN_GAP_S = 10;
// The session chart shows at least this much before plug-in and after unplugging.
const SESSION_PAD_S = 900;

interface Monthly {
  month: string; // YYYY-MM
  sessions: number;
  kwh: number;
  solar_kwh: number;
  battery_kwh: number;
  grid_peak_kwh: number;
  grid_offpeak_kwh: number;
  charge_min: number;
  max_kw: number;
  unlogged_kwh: number;
  src: number;
  cost: Cost | null;
}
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
  // Sessions are priced by the local day they started on, days by their own.
  const priced = <T extends Session>(x: T) => ({ ...x, cost: chargeCost(x, localDay(x.start, cfg.tz), cfg.tariff) });
  const pricedDay = (d: Daily) => ({ ...d, cost: chargeCost(d, d.day, cfg.tariff) });

  if (request.method === "GET" && path === "/api/config") {
    const latest = await getMetaJson<Latest>(db, "latest");
    return json({
      title: cfg.title || latest?.status.fna || "Charger",
      timezone: cfg.tz,
      offpeak: cfg.offpeak,
      offpeakWeekdays: cfg.offpeakWeekdays,
      offpeakDates: cfg.offpeakDates,
      tariff: tariffToday(cfg, localDay(now, cfg.tz)),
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
      import: parse("import_state"),
      resplit: parse("resplit"),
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
    return json({ now, latest, session: session && priced(session), lastSession: last && priced(last), today: today && pricedDay(today) });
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
    return json({ day, start, end, rows, deye, sessions: sessions.map(priced), daily: daily && pricedDay(daily), zones: zoneSegments(start, end, cfg) });
  }

  // One charging session with what the chart of it needs: the samples and the
  // inverter readings from a little before plug-in to a little after unplugging,
  // the sessions before and after it, and the others of the same local day.
  // Without `start` it is the latest session; a `start` between two sessions
  // gives the one that began before it.
  if (request.method === "GET" && path === "/api/session") {
    const at = url.searchParams.get("start");
    if (at != null && !/^\d+$/.test(at)) return json({ error: "start must be unix seconds" }, 400);
    const session =
      (await db.prepare("SELECT * FROM sessions WHERE start <= ? ORDER BY start DESC LIMIT 1").bind(at == null ? now : Number(at)).first<Session>()) ??
      (await db.prepare("SELECT * FROM sessions ORDER BY start LIMIT 1").first<Session>());
    if (!session) return json({ session: null });
    const end = session.end ?? now;
    const pad = Math.max(SESSION_PAD_S, Math.round((end - session.start) * 0.08));
    const from = session.start - pad;
    const to = end + pad;
    const prev = await db.prepare("SELECT start FROM sessions WHERE start < ? ORDER BY start DESC LIMIT 1").bind(session.start).first<{ start: number }>();
    const next = await db.prepare("SELECT start FROM sessions WHERE start > ? ORDER BY start LIMIT 1").bind(session.start).first<{ start: number }>();
    const { results: rows } = await db.prepare("SELECT * FROM samples WHERE ts >= ? AND ts <= ? ORDER BY ts").bind(from, to).all<Sample>();
    const day = localDay(session.start, cfg.tz);
    // Neighbours: sessions inside the chart window or on the same local day.
    const { results: near } = await db
      .prepare("SELECT * FROM sessions WHERE start != ? AND ((start < ? AND (end IS NULL OR end >= ?)) OR (start >= ? AND start < ?)) ORDER BY start")
      .bind(session.start, to, from, dayStart(day, cfg.tz), dayEnd(day, cfg.tz))
      .all<Session>();
    const deye = (await deyeReadings(env, localDay(from, cfg.tz), localDay(to, cfg.tz))).filter((r) => r.ts >= from && r.ts <= to);
    return json({ session: priced(session), from, to, prev: prev?.start ?? null, next: next?.start ?? null, rows, deye, near: near.map(priced), zones: zoneSegments(from - (from % 300), to, cfg) });
  }

  // Sessions summed per local month of their start, oldest first. Unlogged
  // energy goes to the month its gap ended in.
  if (request.method === "GET" && path === "/api/monthly") {
    const { results: sessions } = await db.prepare("SELECT * FROM sessions ORDER BY start").all<Session>();
    const { results: unlogged } = await db.prepare("SELECT * FROM unlogged ORDER BY start").all<{ start: number; end: number; kwh: number }>();
    const months = new Map<string, Monthly>();
    const month = (ts: number) => {
      const key = localDay(ts, cfg.tz).slice(0, 7);
      let m = months.get(key);
      if (!m) months.set(key, (m = { month: key, sessions: 0, kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, charge_min: 0, max_kw: 0, unlogged_kwh: 0, src: 0, cost: null }));
      return m;
    };
    for (const s of sessions) {
      const m = month(s.start);
      m.sessions++;
      m.kwh += s.kwh;
      m.solar_kwh += s.solar_kwh;
      m.battery_kwh += s.battery_kwh;
      m.grid_peak_kwh += s.grid_peak_kwh;
      m.grid_offpeak_kwh += s.grid_offpeak_kwh;
      m.charge_min += s.charge_min;
      m.max_kw = Math.max(m.max_kw, s.max_kw);
      m.src = Math.max(m.src, s.src);
      m.cost = addCost(m.cost, priced(s).cost);
    }
    for (const u of unlogged) month(u.end).unlogged_kwh += u.kwh;
    return json({ rows: [...months.values()].sort((x, y) => (x.month < y.month ? -1 : 1)) });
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
      return json({ from, to, rows: results.map(priced), unlogged });
    }
    const { results } = await db.prepare("SELECT * FROM daily WHERE day >= ? AND day <= ? ORDER BY day").bind(from, to).all<Daily>();
    // One row per day, days without a sample included.
    const byDay = new Map(results.map((d) => [d.day, d]));
    const rows = [];
    for (let day = from; day <= to; day = addDays(day, 1)) rows.push(pricedDay(byDay.get(day) ?? emptyDaily(day)));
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
  // The import runs by itself from the cron; this starts it over from the
  // beginning of the log. Progress is in /api/status.
  if (request.method === "POST" && path === "/api/import") {
    return json(await restartImport(db));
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
  return { day, kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh: 0, charge_min: 0, sessions: 0, max_kw: 0, samples: 0, src: 0 };
}

// Currency and the prices in force on the given day, or null without TARIFF.
function tariffToday(cfg: Config, day: string) {
  const period = periodFor(cfg.tariff, day);
  return cfg.tariff && period ? { currency: cfg.tariff.currency, ...period } : null;
}

// Consecutive tariff zone segments covering [start, end), for shading the day chart.
function zoneSegments(start: number, end: number, cfg: Config): { start: number; end: number; zone: Zone }[] {
  const out: { start: number; end: number; zone: Zone }[] = [];
  for (let t = start; t < end; t += 300) {
    const zone = zoneFor(t, cfg);
    const last = out[out.length - 1];
    if (last && last.zone === zone) last.end = t + 300;
    else out.push({ start: t, end: t + 300, zone });
  }
  return out;
}
