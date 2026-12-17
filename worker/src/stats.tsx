// Renders a public traffic statistics page at /stats backed by Cloudflare Analytics SQL.
// Results are cached at the edge for 5 minutes so public page views do not spam SQL queries.

import type { FC } from "hono/jsx";
import type { AppContext } from "./middleware.ts";

const DATASET = "events.analyticsEngine.flare_reflector_traffic";
const STATS_CACHE_TTL_SECONDS = 300;

type WindowKey = "24h" | "7d" | "30d" | "90d";

const WINDOWS: Record<WindowKey, { label: string; interval: string; bucketFn: string }> = {
  "24h": { label: "Last 24 hours", interval: "INTERVAL 1 DAY", bucketFn: "toStartOfHour(timestamp)" },
  "7d": { label: "Last 7 days", interval: "INTERVAL 7 DAY", bucketFn: "toStartOfDay(timestamp)" },
  "30d": { label: "Last 30 days", interval: "INTERVAL 30 DAY", bucketFn: "toStartOfDay(timestamp)" },
  "90d": { label: "Last 90 days", interval: "INTERVAL 90 DAY", bucketFn: "toStartOfDay(timestamp)" },
};

type SummaryRow = {
  requests: number;
  bytes: number;
  countries: number;
  colos: number;
  errors: number;
};

type TimelineRow = { bucket: string; requests: number; bytes: number };
type RegionRow = { country: string; colo: string; requests: number; bytes: number };
type NetworkRow = { isp: string; asn: number; requests: number; bytes: number };
type SectionRow = { section: string; requests: number; bytes: number };
type FileRow = { path: string; requests: number; bytes: number };

export async function serveStats(c: AppContext): Promise<Response> {
  if (!c.env.ANALYTICS_SQL) {
    return c.text("Analytics SQL binding is not configured.\n", 503);
  }

  const rawWindow = c.req.query("window") ?? "24h";
  const windowKey: WindowKey = rawWindow in WINDOWS ? (rawWindow as WindowKey) : "24h";
  const win = WINDOWS[windowKey];

  const cacheUrl = new URL(c.req.url);
  cacheUrl.search = `?window=${windowKey}`;
  const cacheKey = new Request(cacheUrl.toString(), { method: "GET" });

  const cached = await caches.default.match(cacheKey);
  if (cached) {
    return cached;
  }

  const where = `timestamp >= now() - ${win.interval}`;
  // Exclude 304 Not Modified from byte totals (covers rows recorded before middleware zeroed 304 bytes).
  // Use 0.0 (Float64) to match double2's column type in Analytics SQL.
  const billedBytes = "if(double1 = 304, 0.0, double2)";
  const sql = c.env.ANALYTICS_SQL;

  const [summaryRes, timelineRes, regionsRes, networksRes, sectionsRes, filesRes] =
    await Promise.all([
      sql.query<SummaryRow>({
        query: `SELECT
          sum(sampleInterval) AS requests,
          sum(${billedBytes} * sampleInterval) AS bytes,
          count(DISTINCT blob1) AS countries,
          count(DISTINCT blob2) AS colos,
          sum(if(double1 >= 400, sampleInterval, 0)) AS errors
        FROM ${DATASET}
        WHERE ${where}`,
      }),
      sql.query<TimelineRow>({
        query: `SELECT
          ${win.bucketFn} AS bucket,
          sum(sampleInterval) AS requests,
          sum(${billedBytes} * sampleInterval) AS bytes
        FROM ${DATASET}
        WHERE ${where}
        GROUP BY bucket
        ORDER BY bucket ASC`,
      }),
      sql.query<RegionRow>({
        query: `SELECT
          blob1 AS country,
          blob2 AS colo,
          sum(sampleInterval) AS requests,
          sum(${billedBytes} * sampleInterval) AS bytes
        FROM ${DATASET}
        WHERE ${where}
        GROUP BY country, colo
        ORDER BY bytes DESC, requests DESC
        LIMIT 15`,
      }),
      sql.query<NetworkRow>({
        query: `SELECT
          blob3 AS isp,
          double3 AS asn,
          sum(sampleInterval) AS requests,
          sum(${billedBytes} * sampleInterval) AS bytes
        FROM ${DATASET}
        WHERE ${where}
        GROUP BY isp, asn
        ORDER BY bytes DESC, requests DESC
        LIMIT 15`,
      }),
      sql.query<SectionRow>({
        query: `SELECT
          blob5 AS section,
          sum(sampleInterval) AS requests,
          sum(${billedBytes} * sampleInterval) AS bytes
        FROM ${DATASET}
        WHERE ${where}
        GROUP BY section
        ORDER BY bytes DESC, requests DESC
        LIMIT 15`,
      }),
      // Use unmultiplied count()/sum(double2) per file so ABR burst sampling does not inflate single-file totals.
      sql.query<FileRow>({
        query: `SELECT
          blob6 AS path,
          count() AS requests,
          sum(double2) AS bytes
        FROM ${DATASET}
        WHERE ${where} AND double1 = 200 AND double2 > 0
        GROUP BY path
        ORDER BY bytes DESC, requests DESC
        LIMIT 15`,
      }),
    ]);

  const summary: SummaryRow = summaryRes.data[0] ?? {
    requests: 0,
    bytes: 0,
    countries: 0,
    colos: 0,
    errors: 0,
  };

  const html = (
    <StatsPage
      host={new URL(c.req.url).host}
      windowKey={windowKey}
      windowLabel={win.label}
      generatedAt={new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC"}
      summary={summary}
      timeline={timelineRes.data}
      regions={regionsRes.data}
      networks={networksRes.data}
      sections={sectionsRes.data}
      files={filesRes.data}
    />
  ).toString();

  const response = new Response(`<!DOCTYPE html>\n${html}`, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": `public, max-age=${STATS_CACHE_TTL_SECONDS}`,
    },
  });

  c.executionCtx.waitUntil(caches.default.put(cacheKey, response.clone()));
  return response;
}

const StatsPage: FC<{
  host: string;
  windowKey: WindowKey;
  windowLabel: string;
  generatedAt: string;
  summary: SummaryRow;
  timeline: TimelineRow[];
  regions: RegionRow[];
  networks: NetworkRow[];
  sections: SectionRow[];
  files: FileRow[];
}> = ({
  host,
  windowKey,
  windowLabel,
  generatedAt,
  summary,
  timeline,
  regions,
  networks,
  sections,
  files,
}) => {
  const maxBytes = Math.max(...timeline.map((t) => Number(t.bytes) || 0), 1);
  const errorRate =
    summary.requests > 0 ? ((summary.errors / summary.requests) * 100).toFixed(2) : "0.00";

  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Mirror Stats - {host}</title>
        <style dangerouslySetInnerHTML={{ __html: CSS }} />
      </head>
      <body>
        <main>
          <header>
            <div>
              <h1>{host}</h1>
              <p class="subtitle">
                Mirror traffic statistics ({windowLabel}) &middot;{" "}
                <a href="/archlinux/">Browse /archlinux/</a>
              </p>
            </div>
            <nav class="windows" aria-label="Time window">
              {(Object.keys(WINDOWS) as WindowKey[]).map((key) => (
                <a
                  href={`/stats?window=${key}`}
                  class={key === windowKey ? "pill active" : "pill"}
                >
                  {key}
                </a>
              ))}
            </nav>
          </header>

          <section class="cards">
            <div class="card">
              <div class="label">Bandwidth Served</div>
              <div class="value">{formatBytes(summary.bytes)}</div>
            </div>
            <div class="card">
              <div class="label">Requests</div>
              <div class="value">{formatNumber(summary.requests)}</div>
            </div>
            <div class="card">
              <div class="label">Countries / POPs</div>
              <div class="value">
                {formatNumber(summary.countries)} / {formatNumber(summary.colos)}
              </div>
            </div>
            <div class="card">
              <div class="label">4xx/5xx Errors</div>
              <div class="value">
                {formatNumber(summary.errors)} <span class="muted">({errorRate}%)</span>
              </div>
            </div>
          </section>

          <section class="panel">
            <h2>Bandwidth Over Time</h2>
            {timeline.length === 0 ? (
              <p class="muted">No traffic recorded in this window yet.</p>
            ) : (
              <div class="chart" role="img" aria-label="Bandwidth over time">
                {timeline.map((row) => {
                  const pct = Math.max(2, Math.round(((Number(row.bytes) || 0) / maxBytes) * 100));
                  const label = formatBucket(row.bucket, windowKey);
                  return (
                    <div
                      class="bar-col"
                      title={`${label}: ${formatBytes(row.bytes)} (${formatNumber(row.requests)} reqs)`}
                    >
                      <div class="bar-wrap">
                        <div class="bar" style={`height:${pct}%`} />
                      </div>
                      <span class="bar-label">{label}</span>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <div class="grid">
            <section class="panel">
              <h2>Top Countries &amp; Edge POPs</h2>
              <table>
                <thead>
                  <tr>
                    <th>Country</th>
                    <th>POP</th>
                    <th class="num">Requests</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {regions.map((r) => (
                    <tr>
                      <td>{r.country}</td>
                      <td>
                        <code>{r.colo}</code>
                      </td>
                      <td class="num">{formatNumber(r.requests)}</td>
                      <td class="num">{formatBytes(r.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section class="panel">
              <h2>Top Networks / ISPs</h2>
              <table>
                <thead>
                  <tr>
                    <th>Network</th>
                    <th>ASN</th>
                    <th class="num">Requests</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {networks.map((n) => (
                    <tr>
                      <td class="truncate" title={n.isp || "Unknown"}>
                        {n.isp || "Unknown"}
                      </td>
                      <td>
                        <code>{n.asn ? `AS${Math.round(n.asn)}` : "-"}</code>
                      </td>
                      <td class="num">{formatNumber(n.requests)}</td>
                      <td class="num">{formatBytes(n.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>

          <div class="grid">
            <section class="panel">
              <h2>Top Mirror Sections</h2>
              <table>
                <thead>
                  <tr>
                    <th>Section</th>
                    <th class="num">Requests</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {sections.map((s) => (
                    <tr>
                      <td>
                        <code>{s.section}</code>
                      </td>
                      <td class="num">{formatNumber(s.requests)}</td>
                      <td class="num">{formatBytes(s.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section class="panel">
              <h2>Top Downloaded Files</h2>
              <table>
                <thead>
                  <tr>
                    <th>Path</th>
                    <th class="num">Downloads</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {files.map((f) => (
                    <tr>
                      <td class="truncate" title={f.path}>
                        <code>{f.path}</code>
                      </td>
                      <td class="num">{formatNumber(f.requests)}</td>
                      <td class="num">{formatBytes(f.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>

          <footer>
            Updated {generatedAt} &middot; Cached for 5 minutes &middot; Powered by Cloudflare
            Workers Analytics Engine
          </footer>
        </main>
      </body>
    </html>
  );
};

function formatNumber(value: number): string {
  return Math.round(Number(value) || 0).toLocaleString("en-US");
}

function formatBytes(value: number): string {
  const bytes = Number(value) || 0;
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let size = bytes;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit++;
  }
  return unit === 0 ? `${Math.round(size)} B` : `${size.toFixed(size >= 100 ? 1 : 2)} ${units[unit]}`;
}

function formatBucket(bucket: string, windowKey: WindowKey): string {
  if (windowKey === "24h") {
    // "2026-12-17 11:00:00" -> "11:00"
    return bucket.slice(11, 16) || bucket;
  }
  // "2026-12-17 00:00:00" -> "12-17"
  return bucket.slice(5, 10) || bucket;
}

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f6f8fa;
  --border: #d0d7de;
  --text: #1f2328;
  --muted: #656d76;
  --accent: #0969da;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 24px 16px 48px;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
main { max-width: 1120px; margin: 0 auto; }
header {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 24px;
}
h1 { margin: 0; font-size: 1.5rem; }
h2 { margin: 0 0 12px; font-size: 1rem; font-weight: 600; }
.subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.9rem; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.windows { display: flex; gap: 6px; }
.pill {
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font-size: 0.875rem;
  font-weight: 500;
}
.pill.active {
  background: var(--accent);
  border-color: var(--accent);
  color: #ffffff;
}
.cards {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 12px;
  margin-bottom: 16px;
}
.card, .panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 16px;
}
.panel { margin-bottom: 16px; }
.label { font-size: 0.8rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.value { margin-top: 4px; font-size: 1.5rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); font-size: 0.875rem; font-weight: 400; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(420px, 1fr));
  gap: 16px;
}
.chart {
  display: flex;
  align-items: flex-end;
  gap: 6px;
  height: 150px;
  padding-top: 8px;
  overflow-x: auto;
}
.bar-col {
  flex: 1 1 24px;
  min-width: 24px;
  max-width: 48px;
  height: 100%;
  display: flex;
  flex-direction: column;
  align-items: center;
}
.bar-wrap {
  flex: 1;
  width: 100%;
  display: flex;
  align-items: flex-end;
}
.bar {
  width: 100%;
  background: var(--accent);
  border-radius: 3px 3px 0 0;
  opacity: 0.85;
}
.bar-label {
  margin-top: 6px;
  font-size: 0.7rem;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
}
th, td {
  text-align: left;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
}
th { color: var(--muted); font-weight: 500; }
tr:last-child td { border-bottom: none; }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.truncate { max-width: 280px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; }
footer { margin-top: 12px; color: var(--muted); font-size: 0.8rem; text-align: center; }
`;
