import type { Context, MiddlewareHandler } from "hono";
import layout from "../../contract/r2-layout.json";

export type AppEnv = {
  Bindings: Env;
  Variables: {
    path: string;
    key: string;
  };
};

export type AppContext = Context<AppEnv>;

export const mirrorGuard: MiddlewareHandler<AppEnv> = async (c, next) => {
  if (c.req.method !== "GET" && c.req.method !== "HEAD") {
    c.header("Allow", "GET, HEAD");
    return c.text("Method Not Allowed\n", 405);
  }

  let path: string;
  try {
    path = decodeURIComponent(new URL(c.req.url).pathname).replace(/\/{2,}/g, "/");
  } catch {
    return c.text("Bad Request\n", 400);
  }
  if (path.includes("\0") || path.split("/").some((s) => s === "." || s === "..")) {
    return c.text("Bad Request\n", 400);
  }

  const key = path.slice(1);
  if (key === "_meta" || key.startsWith(layout.metaPrefix)) {
    return c.text("404 Not Found\n", 404);
  }

  c.set("path", path);
  c.set("key", key);
  return next();
};
