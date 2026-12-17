import { Hono } from "hono";
import layout from "../../contract/r2-layout.json";
import { serveDirectoryListing } from "./autoindex.tsx";
import { recordTraffic, validateMirrorRequest, type AppEnv } from "./middleware.ts";
import { serveMirrorFile } from "./objects.ts";
import { serveStats } from "./stats.tsx";

export { SyncerContainer } from "./syncer.ts";

const MIRROR_ROOT = `/${layout.mirrorPrefix.replace(/\/$/, "")}`;

const app = new Hono<AppEnv>();

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      level: "error",
      msg: "unhandled mirror request error",
      url: c.req.url,
      error: err instanceof Error ? err.message : String(err),
    }),
  );
  return c.text("Internal Server Error\n", 500);
});

// Authenticated manual trigger for debugging or on-demand syncs outside the hourly cron.
app.post("/_sync", async (c) => {
  const token = c.env.SYNC_TOKEN;
  if (!token || c.req.header("Authorization") !== `Bearer ${token}`) {
    return c.text("Unauthorized\n", 401);
  }
  const stub = c.executionCtx.exports.SyncerContainer.getByName("archlinux");
  if (c.req.query("async") === "1") {
    c.executionCtx.waitUntil(stub.runSync());
    return c.json({ status: "started" }, 202);
  }
  const result = await stub.runSync();
  return c.json(result, result.ok ? 200 : 500);
});

app.get("/stats", serveStats);
app.get("/stats/", (c) => c.redirect("/stats", 301));

app.use("*", recordTraffic);
app.use("*", validateMirrorRequest);

app.get("/robots.txt", (c) => {
  c.header("Cache-Control", "public, max-age=3600");
  return c.text("User-agent: *\nDisallow: /\n");
});

// Redirect /<mirror> -> /<mirror>/ so relative links in the directory listing resolve under /<mirror>/.
app.get(MIRROR_ROOT, (c) => c.redirect(`${MIRROR_ROOT}/`, 301));

app.get("*", (c) => (c.req.path.endsWith("/") ? serveDirectoryListing(c) : serveMirrorFile(c)));

export default {
  fetch: app.fetch,
  async scheduled(_controller: ScheduledController, _env: Env, ctx: ExecutionContext): Promise<void> {
    const stub = ctx.exports.SyncerContainer.getByName("archlinux");
    ctx.waitUntil(stub.runSync());
  },
} satisfies ExportedHandler<Env>;
