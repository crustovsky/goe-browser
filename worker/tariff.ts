// Optional electricity prices (the TARIFF var), in dated periods so a price
// change does not re-price history. Pure, no I/O.

export interface TariffPeriod {
  from: string; // first local day the prices apply, YYYY-MM-DD
  peak: number; // per kWh, as paid
  offpeak: number; // per kWh; equals peak when not given (flat tariff)
  fixed_per_month: number; // standing charges
  export: number | null; // credit per exported kWh; null = export is not valued
}

export interface Tariff {
  currency: string; // ISO 4217
  periods: TariffPeriod[]; // sorted by `from`
}

// TARIFF arrives as an object (wrangler.jsonc) or as JSON text (dashboard).
// Empty or missing means no tariff, and then no cost appears anywhere.
export function parseTariff(raw: unknown): Tariff | null {
  if (raw == null || raw === "") return null;
  const t = typeof raw === "string" ? JSON.parse(raw) : raw;
  const currency = String(t.currency ?? "").toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("TARIFF: currency must be a three letter ISO 4217 code");
  if (!Array.isArray(t.periods) || t.periods.length === 0) throw new Error("TARIFF: periods must be a non-empty list");
  const price = (v: unknown, name: string): number => {
    const n = Number(v);
    if (v == null || v === "" || !Number.isFinite(n) || n < 0) throw new Error(`TARIFF: bad ${name}`);
    return n;
  };
  const periods = t.periods.map((p: Record<string, unknown>): TariffPeriod => {
    const from = String(p.from ?? "");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || Number.isNaN(Date.parse(from))) throw new Error("TARIFF: period from must be YYYY-MM-DD");
    const peak = price(p.peak, "peak");
    return {
      from,
      peak,
      offpeak: p.offpeak == null ? peak : price(p.offpeak, "offpeak"),
      fixed_per_month: p.fixed_per_month == null ? 0 : price(p.fixed_per_month, "fixed_per_month"),
      export: p.export == null ? null : price(p.export, "export"),
    };
  });
  periods.sort((a: TariffPeriod, b: TariffPeriod) => (a.from < b.from ? -1 : 1));
  return { currency, periods };
}

// The last period that starts on or before the day; null before the first one.
export function periodFor(tariff: Tariff | null, day: string): TariffPeriod | null {
  let found: TariffPeriod | null = null;
  for (const p of tariff?.periods ?? []) {
    if (p.from <= day) found = p;
  }
  return found;
}

export function daysInMonth(day: string): number {
  const [y, m] = day.split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

// Money is served with four decimals so that sums of days stay exact enough.
export function money(v: number): number {
  return Math.round(v * 10000) / 10000;
}
