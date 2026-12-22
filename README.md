# go-e browser

A small, self-hosted history for a go-e Charger. A Cloudflare Worker polls the go-e Cloud API every minute, keeps the samples in a D1 database and serves a few static pages: the live state with charge control, the list of charging sessions, a chart of each one and monthly totals split by tariff zone. With [deyecloud-browser](https://github.com/crustovsky/deyecloud-browser) next to it, every charge is also split into what came from the sun and what came from the grid.

![Live: charging power, the running session and today's totals](docs/live.png)

<details>
<summary>More screenshots</summary>

![One charging session](docs/session.png)

![Sessions](docs/sessions.png)

![Monthly totals](docs/totals.png)

![Live in dark mode](docs/live-dark.png)

</details>

## Why, and what it needs

The charger alone knows how much energy went into the car, not where it came from. go-e's answer to that is the go-e Controller, a separate meter for the house. This project exists because a Deye hybrid inverter already measures the same things (solar, house load, grid, battery), so the Controller was never bought: [deyecloud-browser](https://github.com/crustovsky/deyecloud-browser) collects the inverter's readings and this Worker reads them over a service binding.

So it is one half of a pair, built as a sibling of deyecloud-browser: same layout, same build, same Access gate, same D1 and cron pattern. A third sibling, comfortcloud-browser, does the same for a Panasonic Aquarea heat pump. It runs without the other half, but that is not what it was made for:

| | Charger only | With deyecloud-browser |
| --- | --- | --- |
| Live state, charge control, chart of each session's charging power | yes | yes |
| Sessions and monthly totals, split by tariff zone | yes | yes |
| Panel, battery and grid share of every charge | no, everything counts as grid | yes |
| Solar, grid import and house load on the session chart | no | yes |
| Charger log import: sessions | yes, with the charge assumed to start at plug-in | yes, timed by the house load |
| Charger log import: charges the log lost | listed as unlogged energy | found and rebuilt as sessions |

Any other source of inverter readings would do as well: the Worker asks the binding for `GET /api/day?date=YYYY-MM-DD` and expects `rows` of `{ ts, pv_kw, load_kw, grid_kw, battery_kw }`, power in kW, grid positive on import, battery positive when discharging.

## What you get

- **Live**: car state, charging power against the charger's limit, allowed and requested current, phase powers and voltages, meter, mode, temperatures, the running or last session, today's totals. Start, stop, current and mode controls write to the charger through the cloud.
- **Sessions**: every plug-in to unplug with energy, charging time, the share straight from the panels, what came out of the house battery, peak and off-peak grid energy, peak power and the charging mode. The time before the Worker ran is filled in from the charger's own session log, automatically, and every session says where it came from
- **Cost**, if you enter your prices: what each charge cost, per session and per month, and the average price per charged kWh
- **Session**: one charge from plug-in to unplugging, zoomed to its own duration: charging power with solar, grid import and house load from the inverter, peak tariff hours shaded, the other charges of that day underneath. The arrows step from one session to the next. The charge is the unit here, not the day; the house as a whole is deyecloud-browser's subject
- **Totals**: energy per month stacked by source, and a table with every number
- Private by default: only visitors authenticated by [Cloudflare Access](https://developers.cloudflare.com/workers/configuration/cloudflare-access/) see anything
- Light and dark mode, works on a phone
- Fits in the free tiers of Workers and D1: 1,440 cloud calls and at most 1,440 D1 rows a day

## Before you deploy

1. In the go-e app open **Internet → Advanced settings**, switch the **Cloud API** on and copy the **API key**. Firmware 052 or later.
2. Note the charger's **serial number** (six digits, on the label and in the app). The cloud host is `https://<serial>.api.v3.go-e.io`.
3. For the solar split and everything else in the right column above: a deployed deyecloud-browser in the same Cloudflare account. Without it, remove the `services` block from your wrangler config.

## Deploy

Needs Node.js 22.23 or newer (`.nvmrc` names a version that works).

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
| `OFFPEAK_WEEKDAYS` | (empty)         | Days that are off-peak all day, e.g. `sat,sun` for a weekend tariff (Polish G12w). |
| `OFFPEAK_DATES`    | (empty)         | Dates that are off-peak all day, `YYYY-MM-DD` separated by commas. Public holidays differ by country, so list your own. |
| `TARIFF`           | (empty)         | Prices as JSON, see [Prices and cost](#prices-and-cost). Empty shows no cost anywhere. |
| `MAX_KW`           | `11`            | Full scale of the power bar on the Live page. |
| `BATTERY_EFFICIENCY` | `0.9`         | kWh the house battery gives back per kWh put in, for the cost of charging the car from it. |

Secret: `GOE_TOKEN`, the Cloud API key. It lives on the deployed Worker (`wrangler secret put` or the dashboard). The same name in a local `.dev.vars` file serves only `npm run dev` and `npm run probe`.

### Prices and cost

Set `TARIFF` to see what each charge cost: on the Live page, as a column on Sessions and Totals, on the Session page and as a `cost` object on every session, day and month the API returns. It is JSON, as text in a variable, with the same names and meaning as in deyecloud-browser, so one block serves both:

```jsonc
// Polish G12: two zones, export not valued
"TARIFF": "{\"currency\":\"PLN\",\"periods\":[{\"from\":\"2026-01-01\",\"peak\":1.077,\"offpeak\":0.636}]}"

// UK Economy 7 with a price change in April and a flat export rate
// (with OFFPEAK_HOURS set to your seven night hours, e.g. "0-7")
"TARIFF": "{\"currency\":\"GBP\",\"periods\":[{\"from\":\"2026-01-01\",\"peak\":0.31,\"offpeak\":0.14,\"export\":0.15},{\"from\":\"2026-04-01\",\"peak\":0.29,\"offpeak\":0.13,\"export\":0.15}]}"
```

In `wrangler.local.jsonc` it can also be a plain JSON object instead of text.

| Field | Meaning |
| ----- | ------- |
| `currency` | ISO 4217 code (`PLN`, `EUR`, `GBP`). Amounts are formatted for the visitor's locale. |
| `periods[].from` | First day the prices apply, `YYYY-MM-DD` in `TIMEZONE`. A charge uses the last period that starts on or before the day it began, so a price change never re-prices history. Charges before the first period have no cost. |
| `peak`, `offpeak` | Price per kWh as you pay it: every per kWh component of the bill added up, tax included. A flat tariff needs only `peak`. |
| `export` | Credit per exported kWh (a flat feed-in rate). Optional. |
| `fixed_per_month` | Accepted so the block can be copied from deyecloud-browser, and ignored: the standing charge is the house's, not the car's. |

The cost of a charge is its grid energy at the zone prices, plus what the grid energy stored in the house battery had cost for the part that came out of the battery (see [Where a charge came from](#how-it-works)). Energy straight from the panels counts as free; when `export` is set, the pages also say what the solar part would have earned exported instead, so a sunny charge is not passed off as costing nothing. Without the inverter everything is grid energy. Totals shows the average price per charged kWh, solar included, which is the number to hold against petrol. Cost is worked out when a page asks for it and never stored, so editing `TARIFF` takes effect at once. Not supported: three or more zones, prices that change by the hour and tiered prices.

### Checking the unit

The go-e key list does not state the unit of the `nrg` array. Before trusting the totals:

```sh
cp .dev.vars.example .dev.vars    # fill in GOE_TOKEN
GOE_SERIAL=123456 npm run probe
```

It makes one read-only call and prints the status with notes on what to look for. After changing `GOE_POWER_UNIT`, `OFFPEAK_HOURS`, `OFFPEAK_WEEKDAYS`, `OFFPEAK_DATES`, `BATTERY_EFFICIENCY` or `TIMEZONE`, recompute the stored totals and sessions:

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

**Where a charge came from.** For each interval the Worker takes the inverter reading nearest in time (within 10 minutes) from deyecloud-browser's `/api/day` and splits the charging power three ways, in this order: whatever the house imported from the grid at that moment counts against the car first, then whatever the house battery was discharging, and only the rest came straight from the panels. The car is the load that would not otherwise be there, so it gets the source the inverter reaches for last. "Solar" on the pages means the panel part only. Without the binding everything counts as grid and the solar and battery columns are hidden.

**What battery energy cost.** A battery filled from the grid overnight is not free energy, and calling it solar would make a winter charge look free. For every kWh the car takes from the battery the Worker records the grid energy it took to put there, by tariff zone: of everything the battery charged in the 24 hours before, the part taken while the house was importing counts as grid energy in the zone of that moment and the rest as panel energy, and the result is divided by `BATTERY_EFFICIENCY`. A battery filled by the panels therefore costs nothing, one filled at the night rate costs the night rate plus its losses. It is an average over the day before, not a trace of individual kWh.

**Sessions.** A session runs from the first sample with a car connected (charging, waiting or complete) to the first sample without one. A silence of an hour or more also ends it. The charger's own counter since the car was connected (`wh`) wins over the summed intervals when it is larger, which catches the first minute of a charge that fell before the first sample; the split is scaled to match. Totals and sessions are recomputed for the touched days after every stored sample.

**Charger log.** The charger keeps a log of its sessions: start, end, energy, the meter before and after, the time current was flowing, peak power and the ID chip. The Worker reads it and writes one sample a minute for every session the Worker did not see itself, so the usual rollup produces sessions, daily totals and the tariff split for them. The log does not say when inside a session the energy flowed. With the inverter the car's power is taken as the house load minus a constant base load, chosen so the energy matches the log; without it the charge is assumed to start at plug-in and last as long as the log says current was flowing.

The meter can also move between two logged sessions, when the charger lost one (a restart in the middle of a charge does that). With the inverter such a charge is found as a stretch of house load at or above half the usual charging power and rebuilt as its own session. Without it, or when the load does not explain the energy, the amount is listed as unlogged between the two sessions and stays out of the daily totals, because the day is unknown.

Every sample, session and day carries its source, shown as a tag:

| Source   | Meaning |
| -------- | ------- |
| Live     | Polled by the Worker, minute by minute. |
| Log      | Rebuilt from the charger's log. Energy and times are the charger's, the power curve is an estimate. |
| Inferred | Missing from the log. Energy from the charger's meter, timing from the inverter's house load. |
| Unlogged | Meter movement that could not be placed in time. |

Live samples always win: a logged session that overlaps any of them is skipped, and so is a gap. A rebuild replaces only what the import wrote before, so it is safe to repeat. The import also copies the ID chip name onto every session the log knows, live ones included. The import needs no button: the cron runs it. A Worker that has never imported starts with the whole log and works through it a few days of log per minute, so a long history is spread over some minutes and every step stays inside the Workers free plan (50 subrequests and 10 ms of CPU per invocation; each day of inverter readings is one call to the other Worker). After that the log is read again ten minutes after a charge ends and once a day. If the charger or the inverter Worker cannot be reached, nothing is written and it tries again ten minutes later, rather than rebuilding everything as grid energy. The Sessions page shows where the import stands, and Rebuild from charger log (`POST /api/import`) starts it over from the beginning.

**Control.** `POST /api/set` with `{ "amp": 10 }`, `{ "frc": 2 }` (0 neutral, 1 off, 2 on), `{ "lmo": 4 }` (3 default, 4 eco, 5 next trip) or `{ "psm": 2 }` (phases: 0 auto, 1 one, 2 three) forwards the keys to the cloud. The cloud answers 202 when it took the keys; whether the charger applied them only shows in the next status, so the Live page polls again after sending.

**API** (same origin, behind Access): `GET /api/config`, `GET /api/status`, `GET /api/latest`, `GET /api/session?start=` (one session with its samples and inverter readings, the latest without `start`), `GET /api/monthly`, `GET /api/day?date=YYYY-MM-DD`, `GET /api/daily?from=&to=`, `GET /api/sessions?from=&to=`, `POST /api/poll` (at most every 10 s), `POST /api/rollup?from=&to=`, `POST /api/import`, `POST /api/set`.

Other Workers in the account reach the read-only part over a service binding with `entrypoint = "Internal"`, which serves `GET /api/*` without the Access gate. The home dashboard uses it for its charger tile.

**Storage.** Five D1 tables: `samples` (ts, car state, kW, meter kWh, session kWh, requested and allowed current, live phases, mode, error, source), `sessions` (start, end, energy, solar and grid split, charging minutes, peak power, mode, source, ID chip), `daily` (per local day: energy, split, charging minutes, session count, peak power, sample count, source), `unlogged` (meter movement between two logged sessions that could not be placed), `meta` (latest status, last run, counters). A year is under half a million rows.

**go-e Cloud API notes**, from [cloudapi-en.md](https://github.com/goecharger/go-eCharger-API-v2/blob/main/cloudapi-en.md):

- One host per charger, `https://<serial>.api.v3.go-e.io`, two endpoints: `GET /api/status` and `GET /api/set`. The key goes in `Authorization: Bearer`.
- `status` takes `filter=` (comma separated keys) and `age=` (seconds, default 30). The `last-modified` header is the data timestamp. No rate limit, but the charger does not report more often than once a second.
- `set` takes the keys as query parameters and answers 202, 422 (all rejected), 403 (offline) or 404 (not online in the last 30 s).
- There is no history endpoint for the status; the cloud only holds the latest one. Hence this project.
- The status key `dll` is the link the app uses for its CSV export of the session log, `https://data.v3.go-e.io/export?e=<ticket>`. The same ticket opens the log as JSON at `/api/v1/direct_json?e=<ticket>`: `columns` and `data`, one row per session. That endpoint is not in the API docs. Times are in `startUnix` and `endUnix` (milliseconds); the `start` and `end` strings are UTC whatever `timezone=` says. The log holds sessions only, no power curve.
- The key list ([apikeys-en.md](https://github.com/goecharger/go-eCharger-API-v2/blob/main/API_KEYS_FIRMWARE/apikeys-en.md)) describes `nrg` as voltages L1 to L3 and N, currents L1 to L3, powers L1 to L3, N and total, then power factors, without units. The Worker reads index 11 as the total power and 7 to 9 as the phase powers.

## Local development

```sh
npm install
cp .dev.vars.example .dev.vars    # GOE_TOKEN
npm run dev                       # builds the site, then wrangler dev with a local D1
```

The dashboard is then at `http://localhost:8787` and the Poll now button fills the local database. `GOE_SERIAL` must be set in `wrangler.local.jsonc` or the poll fails with "GOE_SERIAL is not set". The service binding to deyecloud-browser needs that Worker running locally too, or `remote: true` on the binding; without it the solar columns stay empty.

`npm run demo` builds the site and serves it at `http://localhost:8788` with generated data, without a charger, a Worker or a database: about four months of sessions and a charge in progress. `/demo/nocar`, `/demo/waiting`, `/demo/charging`, `/demo/complete`, `/demo/error` and `/demo/offline` switch the charger's state, `/demo/deye/off` hides the inverter's part, and `npm run demo -- --at 14:30` pretends it is that time today. The screenshots above come from it.

`npm test` runs unit tests for the energy and session logic, tariff zones, cost and day boundaries. `npm run check` type-checks the site and the Worker.

### Project layout

```
worker/      Cloudflare Worker: Access gate, cron, go-e client, poll, rollups, charger log import, JSON API
site/        Astro pages, components and client-side chart code (uPlot and a small SVG bar chart)
test/        vitest unit tests
scripts/     probe.mjs, the one-off raw status dump; demo.mjs, the site on generated data
```

## Limits

- The cloud holds only the newest status, so an outage of the Worker or the charger's internet is a hole in the chart. The meter difference across the hole still lands in the totals, and the import of the charger's log rebuilds the sessions that fell into it.
- Sessions rebuilt from the charger's log have an estimated power curve. Their energy and times are exact, their tariff, battery and solar split are as good as the estimate. An inferred session can be a different large load that happened to run in the right window; the energy check only rules out the gross cases.
- Sessions start at the first sample that saw the car, so the start time is accurate to the poll interval. Energy is not affected.
- The solar split is only as good as the match between the charger's clock and the inverter's 5 minute readings, which lag by 5 to 10 minutes at the cloud. Expect a few percent of a session to land on the wrong side.

## License

[MIT](LICENSE)
