import type { Context, MiddlewareHandler } from "hono";
import layout from "../../contract/r2-layout.json";

export type AppEnv = { Bindings: Env };
export type AppContext = Context<AppEnv>;

export const validateMirrorRequest: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    c.header("Allow", "GET, HEAD");
    return c.text("Method Not Allowed\n", 405);
  }

  let decoded: string;
  try {
    decoded = decodeURIComponent(new URL(c.req.url).pathname).replace(/\/{2,}/g, "/");
  } catch {
    return c.text("Bad Request\n", 400);
  }

  if (decoded.includes("\0") || decoded.split("/").some((seg) => seg === "." || seg === "..")) {
    return c.text("Bad Request\n", 400);
  }

  // The Go syncer stores internal symlink maps and directory indexes under _meta/; never expose them.
  const r2Path = decoded.slice(1);
  if (r2Path === "_meta" || r2Path.startsWith(layout.metaPrefix)) {
    return c.text("404 Not Found\n", 404);
  }

  return next();
};
