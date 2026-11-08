#!/usr/bin/env node
// Reads the charger's status from the go-e cloud once and prints it raw, so you
// can confirm the power unit and the key layout before trusting any totals.
// Read-only. One API call.
//
//   GOE_SERIAL=123456 npm run probe        (token from .dev.vars or GOE_TOKEN)

import { readFileSync } from "node:fs";

const vars = {};
try {
  for (const line of readFileSync(".dev.vars", "utf8").split("\n")) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*"?(.*?)"?\s*$/);
    if (m) vars[m[1]] = m[2];
  }
} catch {}
const env = { ...vars, ...process.env };
for (const k of ["GOE_SERIAL", "GOE_TOKEN"]) {
  if (!env[k]) {
    console.error(`Missing ${k}: put GOE_TOKEN in .dev.vars and pass GOE_SERIAL in the environment or wrangler.local.jsonc.`);
    process.exit(1);
  }
}

const url = `https://${env.GOE_SERIAL}.api.v3.go-e.io/api/status?age=3600&filter=car,nrg,wh,eto,amp,acu,alw,frc,lmo,err,fsp,cdi,modelStatus,tma,fwv,fna,psm,ama,dwo,cus,cbl`;
const res = await fetch(url, { headers: { authorization: `Bearer ${env.GOE_TOKEN}` } });
console.log(`HTTP ${res.status}, last-modified: ${res.headers.get("last-modified")}`);
if (res.status === 403) console.log("403: the charger is offline, or the Cloud API is off (go-e app > Internet > Advanced settings).");
if (res.status === 404) console.log("404: the key works but the charger sent nothing in the last hour.");
if (!res.ok) process.exit(1);
const data = await res.json();
console.log(JSON.stringify(data, null, 2));

const nrg = data.nrg ?? [];
console.log(`
Check:
  1. nrg[11] is the total charging power: ${nrg[11]}. While charging at 11 A on three phases it should read
     about 7600 (watts, GOE_POWER_UNIT=W) or 7.6 (GOE_POWER_UNIT=kW). nrg[7..9] are the phase powers.
  2. nrg[0..2] are phase voltages, about 230: ${nrg.slice(0, 3).join(", ")}. nrg[4..6] are the currents in A.
  3. eto is the meter in Wh (${data.eto}), wh the energy since the car was connected (${data.wh}).
  4. car: ${data.car} (1 no car, 2 charging, 3 waiting for car, 4 complete, 5 error). lmo: ${data.lmo} (3 default, 4 eco, 5 next trip).`);
