import { Hono } from "hono";
import { serveDirectory } from "./autoindex.ts";
import { mirrorGuard, type AppEnv } from "./middleware.ts";
import { serveObject } from "./objects.ts";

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

app.use("*", mirrorGuard);

app.get("/robots.txt", (c) => {
  c.header("Cache-Control", "public, max-age=3600");
  return c.text("User-agent: *\nDisallow: /\n");
});

app.get("/archlinux", (c) => c.redirect("/archlinux/", 301));

app.get("*", (c) => (c.get("path").endsWith("/") ? serveDirectory(c) : serveObject(c)));

export default app;
