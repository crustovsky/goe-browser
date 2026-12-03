#!/usr/bin/env node
// Serves the built site (dist/) with generated demo data instead of a charger,
// for working on the pages and for the README screenshots. No Worker, no D1,
// nothing leaves the machine.
//
//   npm run demo                     http://localhost:8788
//   npm run demo -- --at 14:30       pretend it is 14:30 today
//
// The charger's state is switched in the browser:
//   /demo/charging  /demo/nocar  /demo/waiting  /demo/complete  /demo/error  /demo/offline
// and /demo/deye/off (or /on) hides or shows the inverter's part.

import { createServer } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize } from "node:path";

const PORT = Number(process.env.PORT ?? 8788);
const TZ = "Europe/Warsaw";
const OFFPEAK = [{ start: 22, end: 6 }, { start: 13, end: 15 }];
const PRICE = { currency: "EUR", peak: 0.31, offpeak: 0.18, export: 0.07 };
const MAX_KW = 11;
const STATES = ["charging", "nocar", "waiting", "complete", "error", "offline"];
const TYPES = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png" };

const clock = new Intl.DateTimeFormat("en-CA", { timeZone: TZ, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const at = process.argv.indexOf("--at");
const fixed = at > 0 ? fixedNow(process.argv[at + 1]) : null;
const now = () => fixed ?? Math.floor(Date.now() / 1000);
let state = "charging";
let deye = true;
const set = { frc: 0, amp: 16, lmo: 3 }; // what the control card wrote

// Today at HH:MM in TZ, as unix seconds.
function fixedNow(hhmm) {
  const [h, m] = String(hhmm).split(":").map(Number);
  const t = Math.floor(Date.now() / 1000);
  return dayStart(t) + h * 3600 + (m || 0) * 60;
}
function local(ts) {
  const p = Object.fromEntries(clock.formatToParts(new Date(ts * 1000)).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) + Number(p.minute) / 60, month: Number(p.month) };
}
function dayStart(ts) {
  const l = local(ts);
  return Math.round(ts - l.hour * 3600 - (ts % 60));
}
const offpeak = (ts) => {
  const h = Math.floor(local(ts).hour);
  return OFFPEAK.some((r) => (r.start < r.end ? h >= r.start && h < r.end : h >= r.start || h < r.end));
};

// Deterministic randomness, so the same day gives the same pictures.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// The house at one moment: panels, base load and what the battery would give.
function house(ts) {
  const l = local(ts);
  const season = 0.7 + 0.3 * Math.cos(((l.month - 6.5) / 12) * 2 * Math.PI);
  const cloud = 0.75 + 0.25 * Math.sin(ts / 1700) * Math.sin(ts / 610);
  const pv = Math.max(0, 8.5 * season * cloud * Math.sin(((l.hour - 7) / 9.5) * Math.PI)) * (l.hour > 7 && l.hour < 16.5 ? 1 : 0);
  const base = 0.35 + 0.25 * (1 + Math.sin(ts / 900)) * (l.hour > 17 && l.hour < 22 ? 2 : 1);
  const battery = l.hour >= 16.5 && l.hour < 21 ? 2.2 : 0; // discharges through the evening
  return { pv, base, battery };
}

// One charge, minute by minute: the samples, the inverter readings and the totals.
// An open session stops at `until`, which is now.
function simulate(start, chargeMin, kwMax, tailMin, until = null) {
  const rows = [];
  const readings = [];
  const t = { kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, battery_grid_peak_kwh: 0, battery_grid_offpeak_kwh: 0, charge_min: 0, max_kw: 0, samples: 0 };
  const end = until ?? start + (chargeMin + tailMin) * 60;
  for (let ts = start - 20 * 60; ts <= (until ?? end + 20 * 60); ts += 60) {
    const i = (ts - start) / 60;
    const on = i >= 1 && i <= chargeMin;
    const kw = on ? kwMax * Math.min(1, i / 3, Math.max(0.25, (chargeMin - i) / 12)) * (0.985 + 0.015 * Math.sin(i / 7)) : 0;
    const h = house(ts);
    const spare = Math.max(0, h.pv - h.base);
    const solar = deye ? Math.min(kw, spare) : 0;
    const battery = deye ? Math.min(kw - solar, h.battery) : 0;
    const grid = kw - solar - battery;
    if (ts >= start && ts <= end) {
      const e = kw / 60;
      t.kwh += e;
      t.solar_kwh += solar / 60;
      t.battery_kwh += battery / 60;
      t[offpeak(ts) ? "grid_offpeak_kwh" : "grid_peak_kwh"] += grid / 60;
      t.battery_grid_offpeak_kwh += (battery / 60) * 0.35;
      if (kw > 0.05) t.charge_min++;
      t.max_kw = Math.max(t.max_kw, kw);
      t.samples++;
      rows.push({ ts, car: on ? 2 : i > chargeMin ? 4 : 3, kw: Number(kw.toFixed(3)), eto_kwh: null, wh_kwh: Number(t.kwh.toFixed(3)), amp: 16, acu: on ? 16 : null, phases: on ? (kwMax > 7.5 ? 3 : kwMax > 3.8 ? 2 : 1) : 0, lmo: 3, err: 0, src: 0 });
    } else {
      rows.push({ ts, car: 1, kw: 0, eto_kwh: null, wh_kwh: 0, amp: 16, acu: null, phases: 0, lmo: 3, err: 0, src: 0 });
    }
    if (ts % 300 < 60) readings.push({ ts, pv_kw: Number(h.pv.toFixed(2)), load_kw: Number((h.base + kw).toFixed(2)), grid_kw: Number((h.base + kw - h.pv - battery).toFixed(2)), battery_kw: Number(battery.toFixed(2)) });
  }
  const cost = {
    grid_peak: t.grid_peak_kwh * PRICE.peak,
    grid_offpeak: t.grid_offpeak_kwh * PRICE.offpeak,
    battery: t.battery_grid_offpeak_kwh * PRICE.offpeak,
    solar_value: t.solar_kwh * PRICE.export,
  };
  cost.total = cost.grid_peak + cost.grid_offpeak + cost.battery;
  return { session: { start, end: until == null ? end : null, ...t, lmo: 3, src: 0, chip: null, cost }, rows, readings };
}

// History: about four months of charges, older ones from the charger's log,
// then today's, which depend on the state being shown.
// Built once a minute and whenever the state changes.
let built = null;
function build() {
  const t = now();
  const key = `${state} ${deye} ${Math.floor(t / 60)}`;
  if (built?.key === key) return { ...built, t };
  const today = dayStart(t);
  const r = rng(Math.floor(today / 86400));
  const plans = [];
  for (let d = 125; d >= 1; d--) {
    if (r() > 0.42) continue;
    const midday = r() < 0.55;
    const start = today - d * 86400 + Math.round(((midday ? 10 + r() * 3 : 17.5 + r() * 5) * 3600) / 60) * 60;
    plans.push({ start, chargeMin: 40 + Math.floor(r() * 200), kwMax: [3.7, 7.4, 7.4, 11][Math.floor(r() * 4)], tailMin: 10 + Math.floor(r() * 240), src: d > 60 ? 1 : d === 47 ? 2 : 0 });
  }
  const sims = plans.map((p) => {
    const s = simulate(p.start, p.chargeMin, p.kwMax, p.tailMin);
    s.session.src = p.src;
    if (p.src === 1) s.session.chip = r() < 0.5 ? "Card 1" : null;
    return s;
  });
  // Today: a midday charge when that is in the past, and what the state calls for.
  if (t - today > 15 * 3600) sims.push(simulate(today + 11 * 3600 + 1200, 95, 7.4, 30));
  const open = { charging: [t - 96 * 60, 600, 7.4], waiting: [t - 4 * 60, 0, 7.4], complete: [t - 190 * 60, 150, 11], error: [t - 30 * 60, 22, 7.4] }[state];
  if (open) sims.push(simulate(open[0], open[1], open[2], 0, t));
  const unlogged = [{ start: today - 83 * 86400 + 40000, end: today - 81 * 86400 + 30000, kwh: 6.4 }];
  return (built = { key, t, today, sims, sessions: sims.map((s) => s.session), unlogged });
}

function latest(d) {
  const open = d.sessions.find((s) => s.end == null);
  const row = open ? d.sims[d.sims.length - 1].rows.filter((x) => x.ts <= d.t).pop() : null;
  const kw = state === "charging" ? (row?.kw ?? 7.3) : 0;
  const car = { charging: 2, nocar: 1, waiting: 3, complete: 4, error: 5, offline: 1 }[state];
  const phases = kw > 7.5 ? 3 : kw > 3.8 ? 2 : kw > 0 ? 1 : 0;
  const per = phases ? (kw * 1000) / phases : 0;
  const ts = d.t - (state === "offline" ? 47 * 60 : 38);
  const frc = state === "waiting" && set.frc === 0 ? 1 : set.frc;
  const status = {
    car, frc, amp: set.amp, acu: car === 2 ? set.amp : null, lmo: set.lmo, err: state === "error" ? 4 : 0, fsp: false, ama: 16, cbl: 20,
    nrg: [231, 233, 229, 0, 0, 0, 0, ...[0, 1, 2].map((i) => (i < phases ? Math.round(per) : 0)), 0, Math.round(kw * 1000)],
    tma: [24, 31], fwv: "59.4", fna: "go-eCharger", eto: 2309000,
  };
  return { fetchedAt: ts, ts, status, sample: { ts, car, kw, eto_kwh: 2309.4, wh_kwh: open?.kwh ?? 0, amp: set.amp, acu: status.acu, phases, lmo: set.lmo, err: status.err, src: 0 } };
}

const sum = (list, extra) => {
  const out = { kwh: 0, solar_kwh: 0, battery_kwh: 0, grid_peak_kwh: 0, grid_offpeak_kwh: 0, charge_min: 0, max_kw: 0, samples: 0, sessions: list.length, src: 0, cost: { grid_peak: 0, grid_offpeak: 0, battery: 0, total: 0, solar_value: 0 }, ...extra };
  for (const s of list) {
    for (const k of ["kwh", "solar_kwh", "battery_kwh", "grid_peak_kwh", "grid_offpeak_kwh", "charge_min", "samples"]) out[k] += s[k];
    for (const k of Object.keys(out.cost)) out.cost[k] += s.cost[k];
    out.max_kw = Math.max(out.max_kw, s.max_kw);
    out.src = Math.max(out.src, s.src);
  }
  return out;
};

function api(path, q, method, body) {
  const d = build();
  const { t, sessions } = d;
  if (path === "/api/config") return { title: "go-eCharger", timezone: TZ, offpeak: OFFPEAK, tariff: PRICE, maxKw: MAX_KW, powerUnit: "W", deye, firmware: "59.4" };
  if (path === "/api/status") return { now: t, lastRun: { ts: latest(d).ts, at: t - 20 }, cloudError: state === "offline" ? { error: "charger offline or Cloud API off (403)" } : null, import: { running: false, after: t - 3600, checkedAt: t - 2400, sessions: sessions.length }, backoffUntil: null, apiCalls: { [local(t).day]: Math.floor(local(t).hour * 60) } };
  if (path === "/api/latest") {
    const day = sessions.filter((s) => s.start >= d.today);
    return { now: t, latest: latest(d), session: sessions.find((s) => s.end == null) ?? null, lastSession: [...sessions].reverse().find((s) => s.end != null) ?? null, today: day.length ? sum(day, { day: local(t).day }) : null };
  }
  if (path === "/api/session") {
    const startAt = q.get("start") == null ? t : Number(q.get("start"));
    const i = Math.max(0, sessions.findLastIndex((s) => s.start <= startAt));
    const sim = d.sims[i];
    const s = sim.session;
    const end = s.end ?? t;
    const pad = Math.max(900, Math.round((end - s.start) * 0.08));
    const from = s.start - pad;
    const to = end + pad;
    const zones = [];
    for (let z = from - (from % 300); z < to; z += 300) {
      const zone = offpeak(z) ? "offpeak" : "peak";
      const lastZone = zones[zones.length - 1];
      if (lastZone?.zone === zone) lastZone.end = z + 300;
      else zones.push({ start: z, end: z + 300, zone });
    }
    const near = sessions.filter((n) => n !== s && ((n.start < to && (n.end ?? t) >= from) || local(n.start).day === local(s.start).day));
    return { session: s, from, to, prev: sessions[i - 1]?.start ?? null, next: sessions[i + 1]?.start ?? null, rows: sim.rows.filter((x) => x.ts >= from && x.ts <= to), deye: deye ? sim.readings.filter((x) => x.ts >= from && x.ts <= to) : [], near, zones };
  }
  if (path === "/api/sessions") {
    const to = q.get("to") ?? local(t).day;
    const from = q.get("from") ?? local(t - 29 * 86400).day;
    const inRange = (ts) => local(ts).day >= from && local(ts).day <= to;
    return { from, to, rows: sessions.filter((s) => inRange(s.start)).reverse(), unlogged: d.unlogged.filter((u) => inRange(u.end) || inRange(u.start)) };
  }
  if (path === "/api/monthly") {
    const months = new Map();
    for (const s of sessions) {
      const m = local(s.start).day.slice(0, 7);
      months.set(m, [...(months.get(m) ?? []), s]);
    }
    return { rows: [...months].sort().map(([month, list]) => sum(list, { month, unlogged_kwh: d.unlogged.filter((u) => local(u.end).day.startsWith(month)).reduce((a, u) => a + u.kwh, 0) })) };
  }
  if (method === "POST" && path === "/api/poll") return { ts: t - 3 };
  if (method === "POST" && path === "/api/import") return { running: true };
  if (method === "POST" && path === "/api/set") {
    Object.assign(set, body);
    if (body.frc === 2) state = "charging";
    if (body.frc === 1 && state === "charging") state = "waiting";
    return { sent: body, http: 202 };
  }
  return null;
}

createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const send = (status, type, data, headers = {}) => res.writeHead(status, { "content-type": type, "cache-control": "no-store", ...headers }).end(data);
  const demo = url.pathname.match(/^\/demo\/(\w+)(?:\/(\w+))?$/);
  if (demo) {
    if (STATES.includes(demo[1])) state = demo[1];
    else if (demo[1] === "deye") deye = demo[2] !== "off";
    else return send(404, "text/plain", `states: ${STATES.join(", ")}; deye/on, deye/off`);
    if (demo[1] !== "deye") set.frc = 0;
    return send(302, "text/plain", "", { location: url.searchParams.get("to") ?? "/" });
  }
  if (url.pathname.startsWith("/api/")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    const out = api(url.pathname, url.searchParams, req.method, body ? JSON.parse(body) : {});
    return send(out ? 200 : 404, "application/json; charset=utf-8", JSON.stringify(out ?? { error: "not found" }));
  }
  const p = normalize(url.pathname).replace(/\/+$/, "") || "/index";
  const file = [join("dist", p), join("dist", `${p}.html`)].find((f) => f.startsWith("dist") && existsSync(f) && extname(f));
  if (!file) return send(404, "text/html; charset=utf-8", readFileSync("dist/404.html"));
  send(200, TYPES[extname(file)] ?? "application/octet-stream", readFileSync(file));
}).listen(PORT, () => console.log(`demo data on http://localhost:${PORT}  (states: ${STATES.map((s) => `/demo/${s}`).join(" ")})`));
