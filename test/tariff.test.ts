import { describe, expect, it } from "vitest";
import { addCost, chargeCost } from "../worker/cost";
import { parseTariff, periodFor } from "../worker/tariff";

const G12 = parseTariff({
  currency: "PLN",
  periods: [
    { from: "2027-01-01", peak: 1.2, offpeak: 0.7, fixed_per_month: 31, export: 0.25 },
    { from: "2026-01-01", peak: 1.0, offpeak: 0.6, fixed_per_month: 30 },
  ],
})!;

const charge = (solar: number, peak: number, offpeak: number, batteryPeak = 0, batteryOffpeak = 0) => ({ solar_kwh: solar, grid_peak_kwh: peak, grid_offpeak_kwh: offpeak, battery_grid_peak_kwh: batteryPeak, battery_grid_offpeak_kwh: batteryOffpeak });

describe("parseTariff", () => {
  it("is null when unset", () => {
    expect(parseTariff(undefined)).toBeNull();
    expect(parseTariff("")).toBeNull();
    expect(chargeCost(charge(1, 2, 3), "2026-06-01", null)).toBeNull();
  });
  it("reads JSON text, sorts periods and fills defaults", () => {
    const t = parseTariff('{"currency":"gbp","periods":[{"from":"2026-04-01","peak":0.3}]}')!;
    expect(t).toEqual({ currency: "GBP", periods: [{ from: "2026-04-01", peak: 0.3, offpeak: 0.3, fixed_per_month: 0, export: null }] });
    expect(G12.periods.map((p) => p.from)).toEqual(["2026-01-01", "2027-01-01"]);
  });
  it("rejects bad input", () => {
    expect(() => parseTariff({ currency: "zł", periods: [{ from: "2026-01-01", peak: 1 }] })).toThrow();
    expect(() => parseTariff({ currency: "PLN", periods: [] })).toThrow();
    expect(() => parseTariff({ currency: "PLN", periods: [{ from: "2026-01-01" }] })).toThrow();
  });
});

describe("periodFor", () => {
  it("uses the last period starting on or before the day", () => {
    expect(periodFor(G12, "2025-12-31")).toBeNull();
    expect(periodFor(G12, "2026-12-31")?.peak).toBe(1.0);
    expect(periodFor(G12, "2027-01-01")?.peak).toBe(1.2);
  });
});

describe("chargeCost", () => {
  it("prices the grid part by zone; solar is free and the standing charge is not the car's", () => {
    expect(chargeCost(charge(4, 2, 10), "2026-06-10", G12)).toEqual({ grid_peak: 2, grid_offpeak: 6, battery: 0, total: 8, solar_value: null });
  });
  it("charges for battery energy at what the grid energy stored in it cost", () => {
    // 5 kWh of grid energy went into what the car took from the battery, 1 at peak and 4 off-peak.
    expect(chargeCost(charge(2, 0, 0, 1, 4), "2026-06-10", G12)).toEqual({ grid_peak: 0, grid_offpeak: 0, battery: 3.4, total: 3.4, solar_value: null });
  });
  it("without the inverter everything is grid", () => {
    expect(chargeCost(charge(0, 0, 20), "2026-06-10", G12)!.total).toBe(12);
  });
  it("shows what the solar part would have earned when export has a price", () => {
    expect(chargeCost(charge(4, 1, 0), "2027-01-10", G12)).toEqual({ grid_peak: 1.2, grid_offpeak: 0, battery: 0, total: 1.2, solar_value: 1 });
  });
  it("uses the prices of the day given, on either side of a price change", () => {
    expect(chargeCost(charge(0, 10, 0), "2026-12-31", G12)!.total).toBe(10);
    expect(chargeCost(charge(0, 10, 0), "2027-01-01", G12)!.total).toBe(12);
  });
  it("is null before the first period", () => {
    expect(chargeCost(charge(0, 10, 0), "2025-06-01", G12)).toBeNull();
  });
});

describe("addCost", () => {
  it("sums sessions and skips unpriced ones", () => {
    const a = chargeCost(charge(0, 10, 0), "2026-12-31", G12);
    const b = chargeCost(charge(4, 1, 0), "2027-01-01", G12);
    expect(addCost(addCost(addCost(null, null), a), b)).toEqual({ grid_peak: 11.2, grid_offpeak: 0, battery: 0, total: 11.2, solar_value: 1 });
    expect(addCost(null, null)).toBeNull();
  });
});
