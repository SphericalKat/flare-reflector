import type { Context, MiddlewareHandler } from "hono";
import layout from "../../contract/r2-layout.json";

export type AppEnv = { Bindings: Env };
export type AppContext = Context<AppEnv>;

// Keep the mirror fast for India and nearby South/Southeast Asian neighbors; add a small delay
// for other regions so global `reflector --sort rate` users naturally prefer their own local mirrors.
const FAST_COUNTRIES = new Set(["IN", "NP", "BD", "LK", "BT", "MV", "PK", "SG"]);
const OUT_OF_REGION_DELAY_MS = 500;

export const recordTraffic: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();

  // Analytics Engine is optional so unit tests and local Miniflare runs work without it.
  if (!c.env.TRAFFIC) return;

  const cf = c.req.raw.cf as IncomingRequestCfProperties | undefined;
  const country = typeof cf?.country === "string" ? cf.country : "XX";
  const colo = typeof cf?.colo === "string" ? cf.colo : "UNK";
  const asn = typeof cf?.asn === "number" ? cf.asn : 0;
  const asOrg = typeof cf?.asOrganization === "string" ? cf.asOrganization.slice(0, 128) : "";
  const city = typeof cf?.city === "string" ? cf.city.slice(0, 64) : "";
  const httpProtocol = typeof cf?.httpProtocol === "string" ? cf.httpProtocol : "";
  const clientIp = c.req.header("CF-Connecting-IP") ?? "";
  const ipVersion = clientIp.includes(":") ? "IPv6" : clientIp ? "IPv4" : "";
  // Round coordinates to 0.1 deg (~11 km) for privacy and compact city-level heat map aggregation.
  const rawLat = Number(cf?.latitude);
  const rawLon = Number(cf?.longitude);
  const lat = Number.isFinite(rawLat) ? Math.round(rawLat * 10) / 10 : 0;
  const lon = Number.isFinite(rawLon) ? Math.round(rawLon * 10) / 10 : 0;

  // HEAD and 304 Not Modified responses report Content-Length even though zero body bytes are sent.
  const bytesServed =
    c.req.method === "HEAD" || c.res.status === 304
      ? 0
      : Number(c.res.headers.get("Content-Length") ?? "0") || 0;

  // Group requests by top-level mirror section (e.g. "core", "extra", "iso", "pool").
  const pathParts = c.req.path.split("/").filter(Boolean);
  const section = pathParts[1] ?? pathParts[0] ?? "root";
  const userAgent = (c.req.header("User-Agent") ?? "").slice(0, 128);

  // Workers Analytics Engine stores positional columns:
  //   blob1=country, blob2=colo, blob3=asOrg, blob4=method, blob5=section, blob6=path,
  //   blob7=userAgent, blob8=city, blob9=httpProtocol, blob10=ipVersion
  //   double1=status, double2=bytesServed, double3=asn, double4=lat, double5=lon
  //   index1=country
  c.env.TRAFFIC.writeDataPoint({
    blobs: [country, colo, asOrg, c.req.method, section, c.req.path, userAgent, city, httpProtocol, ipVersion],
    doubles: [c.res.status, bytesServed, asn, lat, lon],
    indexes: [country],
  });
};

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

  const cf = c.req.raw.cf as IncomingRequestCfProperties | undefined;
  const country = typeof cf?.country === "string" ? cf.country : "";
  if (country && !FAST_COUNTRIES.has(country)) {
    // Wall-clock sleep does not consume billable Workers CPU time.
    await new Promise((resolve) => setTimeout(resolve, OUT_OF_REGION_DELAY_MS));
  }

  return next();
};
