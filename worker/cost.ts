// What a charge cost, from its energy split and the tariff period covering it.
// Worked out when served and never stored, so editing TARIFF needs no rollup.

import type { Totals } from "./rollup";
import { money, periodFor, type Tariff } from "./tariff";

export interface Cost {
  grid_peak: number;
  grid_offpeak: number;
  total: number; // grid energy only: solar counts as free
  // What the solar part would have earned exported instead; null when the
  // tariff does not value export.
  solar_value: number | null;
}

type Energy = Pick<Totals, "solar_kwh" | "grid_peak_kwh" | "grid_offpeak_kwh">;

// `day` picks the prices. A session is priced as a whole by the day it started
// on: one that runs past midnight into a new tariff period is rare enough to
// ignore. The monthly standing charge is the house's, not the car's.
export function chargeCost(e: Energy, day: string, tariff: Tariff | null): Cost | null {
  const p = periodFor(tariff, day);
  if (!p) return null;
  const grid_peak = e.grid_peak_kwh * p.peak;
  const grid_offpeak = e.grid_offpeak_kwh * p.offpeak;
  return {
    grid_peak: money(grid_peak),
    grid_offpeak: money(grid_offpeak),
    total: money(grid_peak + grid_offpeak),
    solar_value: p.export == null ? null : money(e.solar_kwh * p.export),
  };
}

// Sum of costs for a month's sessions. Null when none of them has a price.
export function addCost(sum: Cost | null, c: Cost | null): Cost | null {
  if (!c) return sum;
  if (!sum) return { ...c };
  return {
    grid_peak: money(sum.grid_peak + c.grid_peak),
    grid_offpeak: money(sum.grid_offpeak + c.grid_offpeak),
    total: money(sum.total + c.total),
    solar_value: sum.solar_value == null && c.solar_value == null ? null : money((sum.solar_value ?? 0) + (c.solar_value ?? 0)),
  };
}
