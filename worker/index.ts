import { WorkerEntrypoint } from "cloudflare:workers";
import { handleApi } from "./api";
import { loadConfig } from "./config";
import { importTick, noteSessionEnd } from "./import";
import { runPoll } from "./ingest";
import { resplitTick } from "./resplit";
import { ensureSchema } from "./schema";
import { serveSite } from "./site";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const cfg = loadConfig(env);

    // Private by default: only serve requests that Cloudflare Access authenticated.
    if (!ctx.access && !cfg.allowPublic) return accessRequired();

    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/")) {
      try {
        await ensureSchema(env.DB);
        return await handleApi(request, env, cfg);
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        console.error(JSON.stringify({ message: "api error", path: url.pathname, error }));
        return new Response(JSON.stringify({ error }), {
          status: 500,
          headers: { "content-type": "application/json; charset=utf-8" },
        });
      }
    }
    return serveSite(request);
  },

  async scheduled(_controller, env): Promise<void> {
    const cfg = loadConfig(env);
    await ensureSchema(env.DB);
    const result = await runPoll(env, cfg, "cron");
    console.log(JSON.stringify({ message: "poll", ...result }));
    // The charger's log fills in what the polls did not see, a little per run.
    try {
      if (result.ended) await noteSessionEnd(env.DB);
      const state = await importTick(env, cfg);
      if (state) console.log(JSON.stringify({ message: "import", ...state }));
    } catch (e) {
      console.error(JSON.stringify({ message: "import failed", error: e instanceof Error ? e.message : String(e) }));
    }
    try {
      const step = await resplitTick(env, cfg);
      if (step) console.log(JSON.stringify({ message: "resplit", ...step }));
    } catch (e) {
      console.error(JSON.stringify({ message: "resplit failed", error: e instanceof Error ? e.message : String(e) }));
    }
  },
} satisfies ExportedHandler<Env>;

// Read-only JSON API for other Workers in this account (the home dashboard),
// reached over a service binding with `entrypoint = "Internal"`. Named
// entrypoints are never exposed on a route, so the Access gate above does not
// apply here. GET /api/* only; poll, rollup and set stay behind the default export.
export class Internal extends WorkerEntrypoint<Env> {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "GET" || !url.pathname.startsWith("/api/")) {
      return new Response("Not found", { status: 404 });
    }
    const cfg = loadConfig(this.env);
    await ensureSchema(this.env.DB);
    return handleApi(request, this.env, cfg);
  }
}

function accessRequired(): Response {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Private</title>
<style>body{font-family:system-ui,sans-serif;max-width:40rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#222}code{background:#eee;padding:.1em .3em;border-radius:3px}.muted{color:#666}</style>
</head><body>
<h1>This dashboard is private</h1>
<p>Cloudflare Access is not protecting this address yet, so nothing is shown.</p>
<h2>If you deployed this Worker, turn Access on</h2>
<p>Workers &amp; Pages → <em>this Worker</em> → <strong>Access</strong> tab → <strong>Protect this Worker behind Access</strong> → <strong>All traffic</strong> (the default, Previews only, is not enough), choose who may sign in, then <strong>Apply Access</strong>.</p>
<p class="muted">To make the dashboard public on purpose, set the <code>ALLOW_PUBLIC</code> variable to <code>true</code>.</p>
</body></html>`;
  return new Response(html, { status: 403, headers: { "content-type": "text/html; charset=utf-8" } });
}
