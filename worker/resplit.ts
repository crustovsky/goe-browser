// Recomputes stored days after a change to how a charge is split (schema
// version 3 took the battery out of the solar share). The migration leaves a
// cursor in meta; every cron run rolls up a few days from it and moves it on,
// which fits the free plan's limits. Nothing to do once the cursor is gone.

import type { Config } from "./config";
import { rollupRange } from "./ingest";
import { deleteMeta, getMetaJson, setMeta } from "./meta";
import { addDays, dayStart, localDay } from "./time";

const DAYS_PER_RUN = 3;

export async function resplitTick(env: Env, cfg: Config): Promise<{ from: string; to: string; done: boolean } | null> {
  const cursor = await getMetaJson<{ ts: number }>(env.DB, "resplit");
  if (!cursor) return null;
  const today = localDay(Math.floor(Date.now() / 1000), cfg.tz);
  const from = localDay(cursor.ts, cfg.tz);
  const to = [addDays(from, DAYS_PER_RUN - 1), today].sort()[0];
  await rollupRange(env, cfg, from, to);
  const done = to >= today;
  if (done) await deleteMeta(env.DB, "resplit");
  else await setMeta(env.DB, "resplit", { ts: dayStart(addDays(to, 1), cfg.tz) });
  return { from, to, done };
}
