# go-e browser

A small, self-hosted history for a go-e Charger. A Cloudflare Worker polls the go-e Cloud API every minute, keeps the samples in a D1 database and serves a few static pages: the live state with charge control, a day chart, the list of charging sessions and daily totals split by tariff zone. With [deyecloud-browser](https://github.com/crustovsky/deyecloud-browser) next to it, every charge is also split into what came from the sun and what came from the grid.

Built as a sibling of deyecloud-browser: same layout, same build, same Access gate, same D1 and cron pattern.

- **Live**: car state, charging power against the charger's limit, allowed and requested current, phase powers and voltages, meter, mode, temperatures, the running or last session, today's totals. Start, stop, current and mode controls write to the charger through the cloud.
- **Day**: charging power through the day with solar, grid import and house load from the inverter, peak tariff hours shaded, the day's sessions underneath
- **Sessions**: every plug-in to unplug with energy, charging time, solar share, peak and off-peak grid energy, peak power and the charging mode
- **Totals**: energy per day stacked by source, and a table with every number
- Private by default: only visitors authenticated by [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) see anything
- Light and dark mode, works on a phone
- Fits in the free tiers of Workers and D1: 1,440 cloud calls and at most 1,440 D1 rows a day

## Before you deploy

1. In the go-e app open **Internet → Advanced settings**, switch the **Cloud API** on and copy the **API key**. Firmware 052 or later.
2. Note the charger's **serial number** (six digits, on the label and in the app). The cloud host is `https://<serial>.api.v3.go-e.io`.
3. Optional: a deployed deyecloud-browser in the same Cloudflare account, for the solar split.

## Deploy

```sh
git clone https://github.com/crustovsky/goe-browser && cd goe-browser
npm install
npx wrangler login
cp wrangler.jsonc wrangler.local.jsonc       # your copy, ignored by git: serial, database id, domain
npx wrangler d1 create goe-browser           # paste the database_id into wrangler.local.jsonc
npm run wrangler secret put GOE_TOKEN
npm run deploy
```

Then turn Access on: **Workers & Pages → goe-browser → Access → Protect this Worker behind Access → All traffic**, choose who may sign in, **Apply Access**. Until you do, the Worker only shows a "This dashboard is private" page. The cron starts polling right away; the Live page fills in within a minute.

`wrangler.local.jsonc` is where your own settings go. Every npm script uses it when it exists and falls back to the committed `wrangler.jsonc` otherwise. Without deyecloud-browser, delete the `services` block there.

## Configuration

| Variable           | Default         | Meaning |
| ------------------ | --------------- | ------- |
| `ALLOW_PUBLIC`     | `false`         | `true` serves visitors without Cloudflare Access. |
| `SITE_TITLE`       | (empty)         | Name in the top bar. Empty uses the charger's friendly name. |
| `GOE_SERIAL`       | (empty)         | The charger's serial number. Required. |
| `GOE_POWER_UNIT`   | `W`             | Unit of the `nrg` power values, `W` or `kW`. Run the probe once to check. |
| `GOE_STATUS_AGE_S` | `120`           | Oldest status the cloud may answer with, seconds. Older means 404 and no sample. |
| `TIMEZONE`         | `Europe/Warsaw` | IANA timezone. Day boundaries and tariff zones follow it. |
| `OFFPEAK_HOURS`    | `22-6,13-15`    | Cheap tariff hours in local time, `start-end` ranges separated by commas. Empty means a flat tariff. |
| `MAX_KW`           | `11`            | Full scale of the power bar on the Live page. |

Secret: `GOE_TOKEN`, the Cloud API key. It lives on the deployed Worker (`wrangler secret put` or the dashboard). The same name in a local `.dev.vars` file serves only `npm run dev` and `npm run probe`.

### Checking the unit

The go-e key list does not state the unit of the `nrg` array. Before trusting the totals:

```sh
cp .dev.vars.example .dev.vars    # fill in GOE_TOKEN
GOE_SERIAL=123456 npm run probe
```

It makes one read-only call and prints the status with notes on what to look for. After changing `GOE_POWER_UNIT`, `OFFPEAK_HOURS` or `TIMEZONE`, recompute the stored totals and sessions:

```sh
curl -X POST "https://<your worker>/api/rollup?from=2026-01-01&to=2026-12-31"
```

(Through Access you need a [service token](https://developers.cloudflare.com/cloudflare-one/identity/service-tokens/) or the browser's developer console on the dashboard.) Energy comes from the charger's own meter, so a wrong unit only ever affected the power column.

## How it works

```
go-e Cloud API  <--  Worker (cron every minute)  -->  D1 (samples, sessions, daily, meta)
                              |                           ^
                              |                           |  solar split, over a service binding
                              |                    deyecloud-browser
                   static Astro pages + /api/* on one hostname, behind Access
```

**Polling.** Each minute the Worker asks the cloud for the status keys it uses (`filter=`) with `age=120`. The whole response is kept in `meta` for the Live page. A row goes into `samples` every minute while a car is connected and every 5 minutes otherwise, plus the first idle minute after an unplug. 403 means the charger is offline or the Cloud API is off; 404 means nothing new within `age`: both are shown in the footer and are not retried early. On 429 or 5xx the Worker backs off, honouring `Retry-After`, up to 30 minutes.

**Energy.** The charger has a meter (`eto`, total Wh). The energy between two samples is the difference, which is exact whatever the gap, so a missed poll loses nothing. Power is only integrated, capped at 15 minutes per gap, when a meter value is missing.

**Solar split.** For each interval the Worker takes the inverter reading nearest in time (within 10 minutes) from deyecloud-browser's `/api/day`. Whatever the house imported from the grid at that moment is counted against the car first, up to the charging power; the rest of the charge came from PV or the battery and is called solar. Without the binding everything counts as grid and the solar columns are hidden.

**Sessions.** A session runs from the first sample with a car connected (charging, waiting or complete) to the first sample without one. A silence of an hour or more also ends it. The charger's own counter since the car was connected (`wh`) wins over the summed intervals when it is larger, which catches the first minute of a charge that fell before the first sample; the split is scaled to match. Totals and sessions are recomputed for the touched days after every stored sample.

**Control.** `POST /api/set` with `{ "amp": 10 }`, `{ "frc": 2 }` (0 neutral, 1 off, 2 on), `{ "lmo": 4 }` (3 default, 4 eco, 5 next trip) or `{ "psm": 2 }` (phases: 0 auto, 1 one, 2 three) forwards the keys to the cloud. The cloud answers 202 when it took the keys; whether the charger applied them only shows in the next status, so the Live page polls again after sending.

**API** (same origin, behind Access): `GET /api/config`, `GET /api/status`, `GET /api/latest`, `GET /api/day?date=YYYY-MM-DD`, `GET /api/daily?from=&to=`, `GET /api/sessions?from=&to=`, `POST /api/poll` (at most every 10 s), `POST /api/rollup?from=&to=`, `POST /api/set`.

Other Workers in the account reach the read-only part over a service binding with `entrypoint = "Internal"`, which serves `GET /api/*` without the Access gate. The home dashboard uses it for its charger tile.

**Storage.** Four D1 tables: `samples` (ts, car state, kW, meter kWh, session kWh, requested and allowed current, live phases, mode, error), `sessions` (start, end, energy, solar and grid split, charging minutes, peak power, mode), `daily` (per local day: energy, split, charging minutes, session count, peak power, sample count), `meta` (latest status, last run, counters). A year is under half a million rows.

**go-e Cloud API notes**, from [cloudapi-en.md](https://github.com/goecharger/go-eCharger-API-v2/blob/main/cloudapi-en.md):

- One host per charger, `https://<serial>.api.v3.go-e.io`, two endpoints: `GET /api/status` and `GET /api/set`. The key goes in `Authorization: Bearer`.
- `status` takes `filter=` (comma separated keys) and `age=` (seconds, default 30). The `last-modified` header is the data timestamp. No rate limit, but the charger does not report more often than once a second.
- `set` takes the keys as query parameters and answers 202, 422 (all rejected), 403 (offline) or 404 (not online in the last 30 s).
- There is no history endpoint; the cloud only holds the latest status. Hence this project.
- The key list ([apikeys-en.md](https://github.com/goecharger/go-eCharger-API-v2/blob/main/API_KEYS_FIRMWARE/apikeys-en.md)) describes `nrg` as voltages L1 to L3 and N, currents L1 to L3, powers L1 to L3, N and total, then power factors, without units. The Worker reads index 11 as the total power and 7 to 9 as the phase powers.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars    # GOE_TOKEN
npm run dev                       # builds the site, then wrangler dev with a local D1
```

The dashboard is then at `http://localhost:8787` and the Poll now button fills the local database. `GOE_SERIAL` must be set in `wrangler.local.jsonc` or the poll fails with "GOE_SERIAL is not set". The service binding to deyecloud-browser needs that Worker running locally too, or `remote: true` on the binding; without it the solar columns stay empty.

`npm test` runs unit tests for the energy and session logic, tariff zones and day boundaries. `npm run check` type-checks the site and the Worker.

### Project layout

```
worker/      Cloudflare Worker: Access gate, cron, go-e client, poll, rollups, JSON API
site/        Astro pages, components and client-side chart code (uPlot and a small SVG bar chart)
test/        vitest unit tests
scripts/     probe.mjs, the one-off raw status dump
```

## Limits

- The cloud holds only the newest status, so an outage of the Worker or the charger's internet is a hole in the chart. The meter difference across the hole still lands in the totals.
- Sessions start at the first sample that saw the car, so the start time is accurate to the poll interval. Energy is not affected.
- The solar split is only as good as the match between the charger's clock and the inverter's 5 minute readings, which lag by 5 to 10 minutes at the cloud. Expect a few percent of a session to land on the wrong side.

## License

[MIT](LICENSE)
