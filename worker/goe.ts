// go-e Cloud API v2 client.
// Docs: https://github.com/goecharger/go-eCharger-API-v2/blob/main/cloudapi-en.md
// Two endpoints, one host per charger: GET /api/status and GET /api/set, both
// with the Cloud API key as a Bearer token. The charger pushes its state to the
// cloud; `age` is the oldest status the cloud may answer with.
//   200  status object, `last-modified` header is the data timestamp
//   403  charger offline, or the Cloud API is switched off in the app
//   404  authenticated, but no status within `age` seconds
//   422  (set) every key rejected

import { setMeta } from "./meta";

// Keys the Worker reads. Anything else the charger knows stays out of the response.
const FILTER = ["car", "nrg", "wh", "eto", "amp", "acu", "alw", "frc", "lmo", "err", "fsp", "cdi", "modelStatus", "tma", "fwv", "fna", "psm", "ama", "dwo", "cus", "cbl"];

export class GoeHttpError extends Error {
  constructor(
    public status: number,
    public retryAfterS: number | null,
  ) {
    super(`go-e HTTP ${status}`);
  }
}

// 403: the charger is offline or the Cloud API is off. Not a fault of ours, and
// nothing to back off from; the next poll just tries again.
export class GoeOfflineError extends Error {
  constructor() {
    super("charger offline or Cloud API not enabled");
  }
}

// 404: no status newer than `age` seconds.
export class GoeStaleError extends Error {
  constructor() {
    super("no recent status from the charger");
  }
}

// Status keys as the charger sends them; see apikeys-en.md in the go-e repo.
export interface GoeStatus {
  car?: number | null; // 0 unknown, 1 idle, 2 charging, 3 wait for car, 4 complete, 5 error
  nrg?: (number | null)[]; // U L1-3,N  I L1-3  P L1-3,N,total  pf L1-3,N
  wh?: number | null; // Wh since the car was connected
  eto?: number | null; // Wh total
  amp?: number | null; // requested current, A
  acu?: number | null; // allowed current now, A
  alw?: boolean | null;
  frc?: number | null; // 0 neutral, 1 off, 2 on
  lmo?: number | null; // 3 default, 4 eco, 5 next trip
  err?: number | null;
  fsp?: boolean | null; // single phase forced by the logic
  cdi?: { type?: number; value?: number } | null; // charging duration, value in ms
  modelStatus?: number | null;
  tma?: (number | null)[]; // temperature sensors
  fwv?: string | null;
  fna?: string | null;
  psm?: number | null; // phase switch mode: 0 auto, 1 one phase, 2 three phases
  ama?: number | null; // max current, A
  dwo?: number | null; // energy limit, Wh
  cus?: number | null;
  cbl?: number | null; // cable current limit, A
}

export class GoeClient {
  constructor(
    private env: Env,
    private db: D1Database,
    private serial: string,
  ) {
    if (!serial) throw new Error("GOE_SERIAL is not set");
    if (!env.GOE_TOKEN) throw new Error("GOE_TOKEN secret is not set");
  }

  private url(path: string, params: Record<string, string>): string {
    const u = new URL(`https://${this.serial}.api.v3.go-e.io${path}`);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    return u.toString();
  }

  private async get(path: string, params: Record<string, string>): Promise<Response> {
    const res = await fetch(this.url(path, params), { headers: { authorization: `Bearer ${this.env.GOE_TOKEN}` } });
    await this.recordUsage(res);
    if (res.status === 429 || res.status >= 500) {
      const ra = res.headers.get("retry-after");
      throw new GoeHttpError(res.status, ra && /^\d+$/.test(ra) ? Number(ra) : null);
    }
    return res;
  }

  // Counts calls per day and keeps the last rate-limit headers seen, so usage is visible in /api/status.
  private async recordUsage(res: Response): Promise<void> {
    const key = `api_calls:${new Date().toISOString().slice(0, 10)}`;
    await this.db
      .prepare("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)")
      .bind(key)
      .run();
    const limits: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      if (/ratelimit|rate-limit|retry-after/i.test(k)) limits[k] = v;
    });
    if (Object.keys(limits).length) await setMeta(this.db, "ratelimit_headers", limits);
  }

  // The newest status, and the unix second it was reported at.
  async status(maxAgeS: number): Promise<{ status: GoeStatus; ts: number }> {
    const res = await this.get("/api/status", { filter: FILTER.join(","), age: String(maxAgeS) });
    if (res.status === 403) throw new GoeOfflineError();
    if (res.status === 404) throw new GoeStaleError();
    if (!res.ok) throw new GoeHttpError(res.status, null);
    const status = (await res.json()) as GoeStatus;
    const modified = Date.parse(res.headers.get("last-modified") ?? "");
    const ts = Number.isNaN(modified) ? Math.floor(Date.now() / 1000) : Math.floor(modified / 1000);
    return { status, ts };
  }

  // Link to the charger's session log, as the app's CSV export uses it. It
  // carries a ticket that also opens the JSON view of the same log.
  async exportLink(): Promise<string> {
    const res = await this.get("/api/status", { filter: "dll", age: "86400" });
    if (res.status === 403) throw new GoeOfflineError();
    if (res.status === 404) throw new GoeStaleError();
    if (!res.ok) throw new GoeHttpError(res.status, null);
    const { dll } = (await res.json()) as { dll?: string | null };
    if (!dll) throw new Error("charger log: the status has no export link (dll)");
    return dll;
  }

  // Sends config keys to the charger. 202 means the cloud took at least one key;
  // whether the charger applied it only shows in the next status.
  async set(params: Record<string, string>): Promise<number> {
    const res = await this.get("/api/set", params);
    if (res.status === 403) throw new GoeOfflineError();
    if (res.status === 404) throw new GoeStaleError();
    return res.status;
  }
}
