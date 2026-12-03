import { describe, expect, it } from "vitest";
import { carShare, gapsOf, inferredSamples, meterBreak, parseLog, sessionSamples, typicalKw, type LogSession } from "../worker/backfill";
import { parseHourRanges } from "../worker/config";
import { CAR, SRC, rollupDay, sessionsFrom, type DeyeReading, type Sample } from "../worker/rollup";

const cfg = { tz: "Europe/Warsaw", offpeak: parseHourRanges("22-6,13-15"), offpeakWeekdays: [] as number[], offpeakDates: [] as string[], batteryEfficiency: 0.9 };
const T0 = Date.UTC(2026, 5, 10, 8, 0) / 1000; // 10:00 local, peak hours

const logged = (o: Partial<LogSession> = {}): LogSession => ({
  start: T0,
  end: T0 + 3600,
  kwh: 11,
  etoStart: 100,
  etoEnd: 111,
  chargeS: 3600,
  maxKw: 11,
  chip: null,
  ...o,
});

const reading = (ts: number, load_kw: number | null): DeyeReading => ({ ts, pv_kw: 0, grid_kw: load_kw, load_kw, battery_kw: 0 });
// Inverter readings every 5 minutes from `from`, with the given house loads.
const readings = (from: number, loads: (number | null)[]) => loads.map((l, i) => reading(from + i * 300, l));

const sorted = (rows: Sample[]) => [...rows].sort((a, b) => a.ts - b.ts);

describe("parseLog", () => {
  it("reads the export rows and drops running and broken ones", () => {
    const row = { startUnix: T0 * 1000, endUnix: (T0 + 7782) * 1000, energy: 22.898, eto_start: 61.994, eto_end: 84.892, seconds_charged: "02:09:42", max_power: 10.763, id_chip_name: "", still_running: false };
    const log = parseLog({
      data: [
        { ...row, startUnix: (T0 + 90000) * 1000, endUnix: (T0 + 93600) * 1000, id_chip_name: "Tesla" },
        row,
        { ...row, still_running: true },
        { ...row, endUnix: row.startUnix },
        { ...row, energy: "" },
      ],
    });
    expect(log).toHaveLength(2);
    expect(log[0]).toEqual({ start: T0, end: T0 + 7782, kwh: 22.898, etoStart: 61.994, etoEnd: 84.892, chargeS: 7782, maxKw: 10.763, chip: null });
    expect(log[1].chip).toBe("Tesla");
  });

  it("rejects something that is not the export", () => {
    expect(() => parseLog({ error: "ticket expired" })).toThrow();
  });
});

describe("sessionSamples", () => {
  it("gives the rollup the logged energy, times and source", () => {
    const rows = sessionSamples(logged(), []);
    expect(rows.every((r) => r.src === SRC.LOG)).toBe(true);
    const [s] = sessionsFrom(rows, [], cfg);
    expect(s.start).toBe(T0);
    expect(s.end).toBe(T0 + 3600);
    expect(s.kwh).toBeCloseTo(11, 6);
    expect(s.charge_min).toBe(60);
    expect(s.max_kw).toBeCloseTo(11, 6);
    expect(s.src).toBe(SRC.LOG);
    expect(rollupDay("2026-06-10", rows, [], cfg).kwh).toBeCloseTo(11, 6);
  });

  it("is seen whole even as the first rows in the database", () => {
    // sessionsFrom drops a session that is already running at the first row.
    expect(sessionSamples(logged(), [])[0].car).toBe(CAR.IDLE);
  });

  it("without an inverter charges from plug-in for the logged charging time", () => {
    const rows = sessionSamples(logged({ end: T0 + 7200, chargeS: 1800, kwh: 5.5, etoEnd: 105.5 }), []);
    const charging = rows.filter((r) => r.car === CAR.CHARGING);
    expect(charging).toHaveLength(30);
    expect(charging[charging.length - 1].ts).toBe(T0 + 29 * 60);
    expect(rows.filter((r) => r.car === CAR.COMPLETE)).toHaveLength(90);
    expect(sessionsFrom(rows, [], cfg)[0].kwh).toBeCloseTo(5.5, 6);
  });

  it("with an inverter puts the energy where the house load was", () => {
    // Plugged in for two hours, charging only in the second one.
    const deye = readings(T0, [...Array(12).fill(0.5), ...Array(12).fill(11.5), 0.5]);
    const rows = sessionSamples(logged({ end: T0 + 7200, chargeS: 3600, etoEnd: 111 }), deye);
    const charging = rows.filter((r) => r.car === CAR.CHARGING);
    expect(charging.length).toBeGreaterThanOrEqual(58);
    expect(charging.length).toBeLessThanOrEqual(62);
    expect(charging[0].ts).toBeGreaterThanOrEqual(T0 + 3400);
    expect(rows.find((r) => r.ts === T0)?.car).toBe(CAR.WAIT);
    expect(sessionsFrom(rows, deye, cfg)[0].kwh).toBeCloseTo(11, 6);
  });

  it("handles a session shorter than a minute", () => {
    const rows = sessionSamples(logged({ end: T0 + 32, kwh: 0.004, chargeS: 11, etoEnd: 100.004 }), []);
    expect(rows.map((r) => r.ts)).toEqual([T0 - 60, T0, T0 + 32]);
    expect(sessionsFrom(rows, [], cfg)[0].kwh).toBeCloseTo(0.004, 6);
  });
});

describe("carShare", () => {
  it("takes a constant base load off so the energy matches", () => {
    const share = carShare([1, 12, 12, 6, 1], 1, 26, Infinity)!;
    // base load 1.33: 10.67 + 10.67 + 4.67
    expect(share[0]).toBe(0);
    expect(share[1] + share[2] + share[3]).toBeCloseTo(26, 3);
    expect(share[1]).toBeCloseTo(share[2], 6);
    expect(share[3]).toBeLessThan(share[1]);
  });

  it("gives up when the load is too small for the energy", () => {
    expect(carShare([1, 2, 1], 1, 26, Infinity)).toBeNull();
  });
});

describe("gaps", () => {
  const a = logged();
  const b = logged({ start: T0 + 86400, end: T0 + 90000, etoStart: 133, etoEnd: 144 });

  it("finds the meter moving between two logged sessions", () => {
    expect(gapsOf([a, b])).toEqual([{ start: a.end, end: b.start, kwh: 22, eto: 111 }]);
    expect(gapsOf([a, { ...b, etoStart: 111.01 }])).toEqual([]);
  });

  it("uses the median peak as the usual charging power", () => {
    expect(typicalKw([logged({ maxKw: 3 }), logged({ maxKw: 11 }), logged({ maxKw: 11.5 }), logged({ kwh: 0.01, maxKw: 1 })])).toBe(11);
    expect(typicalKw([])).toBeNull();
  });

  it("rebuilds a lost charge from the house load", () => {
    const [g] = gapsOf([a, b]);
    // Two hours at about 11.5 kW, three hours after the logged session.
    const deye = readings(a.end + 3 * 3600, [0.4, ...Array(24).fill(11.5), 0.4]);
    const rows = inferredSamples(g, deye, 11)!;
    expect(rows.every((r) => r.src === SRC.INFERRED)).toBe(true);
    const all = sorted([...sessionSamples(a, deye), ...rows, ...sessionSamples(b, deye)]);
    const sessions = sessionsFrom(all, deye, cfg);
    expect(sessions.map((s) => s.src)).toEqual([SRC.LOG, SRC.INFERRED, SRC.LOG]);
    expect(sessions[1].start).toBe(a.end + 3 * 3600 + 300);
    expect(sessions[1].kwh).toBeCloseTo(22, 6);
    expect(sessions[1].charge_min).toBe(120);
    expect(sessions.reduce((sum, s) => sum + s.kwh, 0)).toBeCloseTo(44, 6);
  });

  it("splits readings an hour apart into two sessions", () => {
    const [g] = gapsOf([a, b]);
    const from = a.end + 3600;
    const deye = [...readings(from, Array(12).fill(11.5)), ...readings(from + 2 * 3600, Array(12).fill(11.5))];
    const sessions = sessionsFrom(inferredSamples(g, deye, 11)!, deye, cfg);
    expect(sessions).toHaveLength(2);
    expect(sessions[0].kwh + sessions[1].kwh).toBeCloseTo(22, 6);
  });

  it("leaves the energy unlogged when the load does not explain it", () => {
    const [g] = gapsOf([a, b]);
    expect(inferredSamples(g, [], 11)).toBeNull();
    expect(inferredSamples(g, readings(a.end + 3600, Array(3).fill(11.5)), 11)).toBeNull(); // 15 minutes for 22 kWh
    expect(inferredSamples(g, readings(a.end + 3600, Array(24).fill(11.5)), null)).toBeNull();
  });

  it("keeps an unplaced gap out of the totals", () => {
    const [g] = gapsOf([a, b]);
    const all = sorted([...sessionSamples(a, []), meterBreak(g), ...sessionSamples(b, [])]);
    const sessions = sessionsFrom(all, [], cfg);
    expect(sessions.map((s) => s.kwh).map((k) => Math.round(k))).toEqual([11, 11]);
    const days = ["2026-06-10", "2026-06-11"].map((d) => rollupDay(d, all, [], cfg).kwh);
    expect(days[0] + days[1]).toBeCloseTo(22, 6);
    // Without the break the 22 kWh jump would land on the first day.
    const without = sorted([...sessionSamples(a, []), ...sessionSamples(b, [])]);
    expect(rollupDay("2026-06-10", without, [], cfg).kwh).toBeCloseTo(33, 6);
  });
});
