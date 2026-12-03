import { describe, expect, it } from "vitest";
import { parseHourRanges } from "../worker/config";
import { toSample } from "../worker/ingest";
import { batteryOrigin, energyBetween, nearest, rollupDay, sessionsFrom, type DeyeReading, type Sample } from "../worker/rollup";
import { dayStart } from "../worker/time";

const cfg = { tz: "Europe/Warsaw", offpeak: parseHourRanges("22-6,13-15"), offpeakWeekdays: [] as number[], offpeakDates: [] as string[], batteryEfficiency: 0.9 };
const day = "2026-07-10";
const start = dayStart(day, cfg.tz);

function row(offsetMin: number, p: Partial<Sample>): Sample {
  return { ts: start + offsetMin * 60, car: 1, kw: 0, eto_kwh: null, wh_kwh: null, amp: null, acu: null, phases: null, lmo: null, err: null, ...p };
}

// A charge: plugged in at 08:00 local (peak), 7 kW for 30 minutes, unplugged at 08:35.
// The meter runs from 100 kWh; the car counter resets on connect.
function charge(): Sample[] {
  const rows: Sample[] = [row(7 * 60 + 55, { car: 1, eto_kwh: 100 })];
  for (let m = 0; m <= 30; m++) rows.push(row(8 * 60 + m, { car: 2, kw: 7, eto_kwh: 100 + (7 * m) / 60, wh_kwh: (7 * m) / 60, lmo: 4 }));
  rows.push(row(8 * 60 + 35, { car: 1, eto_kwh: 103.5, wh_kwh: 0 }));
  return rows;
}

function deyeAt(offsetMin: number, grid_kw: number, pv_kw = 5): DeyeReading {
  return { ts: start + offsetMin * 60, pv_kw, grid_kw, load_kw: null, battery_kw: null };
}

describe("energyBetween", () => {
  it("uses the meter difference whatever the gap", () => {
    expect(energyBetween(row(0, { eto_kwh: 10, kw: 7 }), row(120, { eto_kwh: 12.5 }))).toBe(2.5);
  });
  it("integrates power when the meter is missing, capped at the gap limit", () => {
    expect(energyBetween(row(0, { kw: 6 }), row(5, {}))).toBeCloseTo(0.5, 6);
    expect(energyBetween(row(0, { kw: 6 }), row(120, {}))).toBeCloseTo(1.5, 6); // 15 min cap
  });
  it("falls back to power when the meter went backwards", () => {
    expect(energyBetween(row(0, { kw: 6, eto_kwh: 50 }), row(5, { eto_kwh: 1 }))).toBeCloseTo(0.5, 6);
  });
});

describe("nearest", () => {
  const deye = [deyeAt(0, 1), deyeAt(5, 2), deyeAt(10, 3)];
  it("picks the closest reading within the window", () => {
    expect(nearest(deye, start + 6 * 60)?.grid_kw).toBe(2);
    expect(nearest(deye, start + 8 * 60)?.grid_kw).toBe(3);
    expect(nearest(deye, start - 60)?.grid_kw).toBe(1);
  });
  it("returns null when nothing is close", () => {
    expect(nearest(deye, start + 60 * 60)).toBeNull();
    expect(nearest([], start)).toBeNull();
  });
});

describe("rollupDay", () => {
  it("sums the meter over the day and splits it by zone", () => {
    const rows = [row(0, { eto_kwh: 10, car: 2, kw: 7 }), row(1, { eto_kwh: 10.5, car: 2, kw: 7 }), row(8 * 60, { eto_kwh: 12, car: 1 }), row(8 * 60 + 5, { eto_kwh: 12.5, car: 1 })];
    const d = rollupDay(day, rows, [], cfg);
    expect(d.kwh).toBeCloseTo(2.5, 6);
    expect(d.grid_offpeak_kwh).toBeCloseTo(2, 6); // 00:00 and 00:01 intervals, no inverter data: all grid
    expect(d.grid_peak_kwh).toBeCloseTo(0.5, 6);
    expect(d.solar_kwh).toBe(0);
    expect(d.charge_min).toBe(1 + 15); // 1 min, then the 8 h silence capped at 15
    expect(d.max_kw).toBe(7);
    expect(d.samples).toBe(4);
  });

  it("credits charging not covered by grid import to solar", () => {
    const rows = charge();
    // Inverter: 2 kW import while the car takes 7 kW, so 5 kW of the 7 came from PV or battery.
    const deye = [deyeAt(7 * 60 + 55, 0.3), deyeAt(8 * 60, 2), deyeAt(8 * 60 + 5, 2), deyeAt(8 * 60 + 10, 2), deyeAt(8 * 60 + 15, 2), deyeAt(8 * 60 + 20, 2), deyeAt(8 * 60 + 25, 2), deyeAt(8 * 60 + 30, 2), deyeAt(8 * 60 + 35, 0.3)];
    const d = rollupDay(day, rows, deye, cfg);
    expect(d.kwh).toBeCloseTo(3.5, 6);
    expect(d.grid_peak_kwh).toBeCloseTo(3.5 * (2 / 7), 6);
    expect(d.solar_kwh).toBeCloseTo(3.5 * (5 / 7), 6);
    expect(d.charge_min).toBe(35); // 30 one minute intervals plus the 5 min to the unplug sample
  });

  it("takes the grid first, then the battery, and only the rest from the panels", () => {
    const rows = charge();
    // While the car takes 7 kW the house imports 2 kW and the battery gives 3 kW: 2 kW are left for the panels.
    // The night before (01:00 to 03:00, off-peak) the battery took 4 kW, all of it from the grid.
    const reading = (min: number, grid_kw: number, battery_kw: number): DeyeReading => ({ ts: start + min * 60, pv_kw: 0, grid_kw, load_kw: null, battery_kw });
    const deye: DeyeReading[] = [];
    for (let m = 60; m < 180; m += 5) deye.push(reading(m, 4.5, -4));
    deye.push(reading(180, 0.3, 0));
    for (let m = 8 * 60; m <= 8 * 60 + 30; m += 5) deye.push(reading(m, 2, 3));
    const d = rollupDay(day, rows, deye, cfg);
    expect(d.kwh).toBeCloseTo(3.5, 6);
    expect(d.grid_peak_kwh).toBeCloseTo(3.5 * (2 / 7), 6);
    expect(d.battery_kwh).toBeCloseTo(3.5 * (3 / 7), 6);
    expect(d.solar_kwh).toBeCloseTo(3.5 * (2 / 7), 6);
    // Every kWh out of the battery cost 1 / 0.9 kWh of off-peak grid energy.
    expect(d.battery_grid_offpeak_kwh).toBeCloseTo((3.5 * (3 / 7)) / 0.9, 6);
    expect(d.battery_grid_peak_kwh).toBe(0);
    const [s] = sessionsFrom(rows, deye, cfg);
    expect(s.battery_kwh).toBeCloseTo(d.battery_kwh, 6);
    expect(s.battery_grid_offpeak_kwh).toBeCloseTo(d.battery_grid_offpeak_kwh, 6);
  });

  it("ignores samples outside the day but lets the next day's first sample close the last interval", () => {
    const rows = [row(24 * 60 - 1, { eto_kwh: 5, car: 2, kw: 6 }), row(24 * 60, { eto_kwh: 5.1, car: 2 }), row(24 * 60 + 1, { eto_kwh: 5.2, car: 2 })];
    const d = rollupDay(day, rows, [], cfg);
    expect(d.samples).toBe(1);
    expect(d.kwh).toBeCloseTo(0.1, 6);
  });
});

describe("sessionsFrom", () => {
  it("finds a session from plug-in to unplug with the charger's own counter", () => {
    const s = sessionsFrom(charge(), [], cfg);
    expect(s).toHaveLength(1);
    expect(s[0].start).toBe(start + 8 * 60 * 60);
    expect(s[0].end).toBe(start + (8 * 60 + 35) * 60);
    expect(s[0].kwh).toBeCloseTo(3.5, 6);
    expect(s[0].charge_min).toBe(35);
    expect(s[0].max_kw).toBe(7);
    expect(s[0].lmo).toBe(4);
  });

  it("scales the split up when the car counter saw energy before the first sample", () => {
    const rows = charge();
    // First connected sample already shows 0.4 kWh on the car counter.
    for (const r of rows) if (r.wh_kwh != null && r.car === 2) r.wh_kwh += 0.4;
    const deye = rows.map((r) => deyeAt((r.ts - start) / 60, 2));
    const [s] = sessionsFrom(rows, deye, cfg);
    expect(s.kwh).toBeCloseTo(3.9, 6);
    expect(s.solar_kwh + s.grid_peak_kwh + s.grid_offpeak_kwh).toBeCloseTo(3.9, 6);
    expect(s.grid_peak_kwh / s.kwh).toBeCloseTo(2 / 7, 6);
  });

  it("leaves the session open while the car is still connected", () => {
    const rows = charge().slice(0, -1);
    const [s] = sessionsFrom(rows, [], cfg);
    expect(s.end).toBeNull();
    expect(s.kwh).toBeCloseTo(3.5, 6);
  });

  it("drops a session already running at the first sample", () => {
    const rows = charge().slice(5); // starts mid-charge
    expect(sessionsFrom(rows, [], cfg)).toEqual([]);
  });

  it("ends a session at a long silence and starts a new one after it", () => {
    const rows = [row(0, { car: 1 }), row(1, { car: 2, kw: 7, eto_kwh: 1 }), row(2, { car: 2, kw: 7, eto_kwh: 1.1 }), row(200, { car: 2, kw: 7, eto_kwh: 5 }), row(201, { car: 1, eto_kwh: 5.1 })];
    const s = sessionsFrom(rows, [], cfg);
    expect(s).toHaveLength(2);
    expect(s[0].end).toBe(start + 2 * 60);
    expect(s[0].kwh).toBeCloseTo(0.1, 6);
    expect(s[1].start).toBe(start + 200 * 60);
    expect(s[1].kwh).toBeCloseTo(0.1, 6);
  });

  it("treats waiting and complete as connected", () => {
    const rows = [row(0, { car: 1 }), row(1, { car: 3 }), row(2, { car: 2, kw: 7 }), row(3, { car: 4 }), row(4, { car: 1 })];
    const [s] = sessionsFrom(rows, [], cfg);
    expect(s.start).toBe(start + 60);
    expect(s.end).toBe(start + 4 * 60);
    expect(s.charge_min).toBe(1);
  });
});

describe("toSample", () => {
  const nrg = [230, 231, 229, 0, 10, 10, 10, 2300, 2310, 2290, 0, 6900, 0.99, 0.99, 0.99, 0];
  it("scales watts to kW and counts live phases", () => {
    const s = toSample({ car: 2, nrg, wh: 1234, eto: 4812000, amp: 10, acu: 10, lmo: 4, err: 0 }, 1700000000, "W");
    expect(s).toEqual({ ts: 1700000000, car: 2, kw: 6.9, eto_kwh: 4812, wh_kwh: 1.234, amp: 10, acu: 10, phases: 3, lmo: 4, err: 0 });
  });
  it("accepts kW and missing keys", () => {
    const s = toSample({ car: 1, nrg: [230, 231, 229, 0, 0, 0, 0, 0, 0, 0, 0, 0] }, 1, "kW");
    expect(s.kw).toBe(0);
    expect(s.phases).toBe(0);
    expect(s.eto_kwh).toBeNull();
    expect(toSample({}, 1, "W").phases).toBeNull();
  });
});

describe("batteryOrigin", () => {
  const reading = (min: number, grid_kw: number, battery_kw: number): DeyeReading => ({ ts: start + min * 60, pv_kw: 0, grid_kw, load_kw: null, battery_kw });
  it("a battery filled by the panels costs nothing", () => {
    const deye = [];
    for (let m = 10 * 60; m < 12 * 60; m += 5) deye.push(reading(m, -1, -3)); // charging while exporting
    expect(batteryOrigin(deye, cfg)(start + 18 * 3600)).toEqual({ peak: 0, offpeak: 0 });
  });
  it("counts charging as grid energy only up to the import, in the zone of that moment", () => {
    const deye = [];
    for (let m = 60; m < 120; m += 5) deye.push(reading(m, 5, -4)); // 4 kWh at night, all from the grid
    deye.push(reading(120, 0.3, 0)); // a reading counts until the next one
    for (let m = 9 * 60; m < 10 * 60; m += 5) deye.push(reading(m, 1, -4)); // 4 kWh in the morning peak, 1 of it from the grid
    deye.push(reading(10 * 60, 0.3, 0));
    const cost = batteryOrigin(deye, cfg)(start + 18 * 3600);
    expect(cost.offpeak).toBeCloseTo(4 / 8 / 0.9, 6);
    expect(cost.peak).toBeCloseTo(1 / 8 / 0.9, 6);
  });
  it("looks back one day and is silent when nothing went in", () => {
    const deye = [];
    for (let m = 60; m < 120; m += 5) deye.push(reading(m, 5, -4));
    const origin = batteryOrigin(deye, cfg);
    expect(origin(start + 20 * 3600).offpeak).toBeGreaterThan(1);
    expect(origin(start + 30 * 3600)).toEqual({ peak: 0, offpeak: 0 });
    expect(batteryOrigin([], cfg)(start)).toEqual({ peak: 0, offpeak: 0 });
  });
});
