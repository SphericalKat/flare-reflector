import { Hono } from "hono";
import { serveDirectoryListing } from "./autoindex.ts";
import { validateMirrorRequest, type AppEnv } from "./middleware.ts";
import { serveMirrorFile } from "./objects.ts";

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

app.use("*", validateMirrorRequest);

app.get("/robots.txt", (c) => {
  c.header("Cache-Control", "public, max-age=3600");
  return c.text("User-agent: *\nDisallow: /\n");
});

// Redirect /archlinux -> /archlinux/ so relative links in the directory listing resolve under /archlinux/.
app.get("/archlinux", (c) => c.redirect("/archlinux/", 301));

app.get("*", (c) => (c.req.path.endsWith("/") ? serveDirectoryListing(c) : serveMirrorFile(c)));

export default app;
