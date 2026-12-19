// Renders a public traffic statistics page at /stats backed by Cloudflare Analytics SQL.
// Results are cached at the edge for 5 minutes so public page views do not spam SQL queries.

import type { FC } from "hono/jsx";
import { ALPHA2_TO_NUMERIC, countryName } from "./countries.ts";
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
type CountryRow = { country: string; requests: number; bytes: number };
type ColoRow = { colo: string; requests: number; bytes: number };
type NetworkRow = { isp: string; asn: number; requests: number; bytes: number };
type ClientRow = { userAgent: string; requests: number; bytes: number };
type StatusRow = { status: number; requests: number; bytes: number };
type SectionRow = { section: string; requests: number; bytes: number };
type FileRow = { path: string; requests: number; bytes: number };

type GeoCountryDatum = {
  code: string;
  name: string;
  requests: number;
  bytes: number;
};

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

  const [
    summaryRes,
    timelineRes,
    countriesRes,
    colosRes,
    networksRes,
    clientsRes,
    statusesRes,
    sectionsRes,
    filesRes,
  ] = await Promise.all([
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
    // Fetch all countries (client IP origin, aggregated across all POPs) for the world heat map + top table.
    sql.query<CountryRow>({
      query: `SELECT
        blob1 AS country,
        sum(sampleInterval) AS requests,
        sum(${billedBytes} * sampleInterval) AS bytes
      FROM ${DATASET}
      WHERE ${where}
      GROUP BY country
      ORDER BY bytes DESC, requests DESC
      LIMIT 250`,
    }),
    sql.query<ColoRow>({
      query: `SELECT
        blob2 AS colo,
        sum(sampleInterval) AS requests,
        sum(${billedBytes} * sampleInterval) AS bytes
      FROM ${DATASET}
      WHERE ${where}
      GROUP BY colo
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
    sql.query<ClientRow>({
      query: `SELECT
        blob7 AS userAgent,
        sum(sampleInterval) AS requests,
        sum(${billedBytes} * sampleInterval) AS bytes
      FROM ${DATASET}
      WHERE ${where}
      GROUP BY userAgent
      ORDER BY requests DESC, bytes DESC
      LIMIT 15`,
    }),
    sql.query<StatusRow>({
      query: `SELECT
        double1 AS status,
        sum(sampleInterval) AS requests,
        sum(${billedBytes} * sampleInterval) AS bytes
      FROM ${DATASET}
      WHERE ${where}
      GROUP BY status
      ORDER BY requests DESC
      LIMIT 10`,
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

  const geoMap: Record<string, GeoCountryDatum> = {};
  for (const row of countriesRes.data) {
    const code = (row.country || "").toUpperCase();
    const numericId = ALPHA2_TO_NUMERIC[code];
    if (!numericId) continue;
    geoMap[numericId] = {
      code,
      name: countryName(code),
      requests: Math.round(Number(row.requests) || 0),
      bytes: Math.round(Number(row.bytes) || 0),
    };
  }

  const html = (
    <StatsPage
      host={new URL(c.req.url).host}
      windowKey={windowKey}
      windowLabel={win.label}
      generatedAt={new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC"}
      summary={summary}
      timeline={timelineRes.data}
      countries={countriesRes.data.slice(0, 15)}
      colos={colosRes.data}
      networks={networksRes.data}
      clients={clientsRes.data}
      statuses={statusesRes.data}
      sections={sectionsRes.data}
      files={filesRes.data}
      geoJson={JSON.stringify({
        totalBytes: Math.round(Number(summary.bytes) || 0),
        totalRequests: Math.round(Number(summary.requests) || 0),
        countries: geoMap,
      }).replace(/</g, "\\u003c")}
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
  countries: CountryRow[];
  colos: ColoRow[];
  networks: NetworkRow[];
  clients: ClientRow[];
  statuses: StatusRow[];
  sections: SectionRow[];
  files: FileRow[];
  geoJson: string;
}> = ({
  host,
  windowKey,
  windowLabel,
  generatedAt,
  summary,
  timeline,
  countries,
  colos,
  networks,
  clients,
  statuses,
  sections,
  files,
  geoJson,
}) => {
  const errorRate =
    summary.requests > 0 ? ((summary.errors / summary.requests) * 100).toFixed(2) : "0.00";
  const maxCountryBytes = Math.max(...countries.map((r) => Number(r.bytes) || 0), 1);
  const maxColoBytes = Math.max(...colos.map((r) => Number(r.bytes) || 0), 1);
  const maxNetworkBytes = Math.max(...networks.map((n) => Number(n.bytes) || 0), 1);
  const maxClientReqs = Math.max(...clients.map((cl) => Number(cl.requests) || 0), 1);
  const maxStatusReqs = Math.max(...statuses.map((st) => Number(st.requests) || 0), 1);
  const maxSectionBytes = Math.max(...sections.map((s) => Number(s.bytes) || 0), 1);
  const maxFileBytes = Math.max(...files.map((f) => Number(f.bytes) || 0), 1);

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
            <div class="panel-head">
              <h2>Traffic Over Time</h2>
              <div class="legend">
                <span class="dot dot-bytes" /> Bandwidth
                <span class="dot dot-reqs" /> Requests
              </div>
            </div>
            {timeline.length === 0 ? (
              <p class="muted">No traffic recorded in this window yet.</p>
            ) : (
              <TimelineChart timeline={timeline} windowKey={windowKey} />
            )}
          </section>

          <section class="panel">
            <div class="panel-head">
              <div>
                <h2>Traffic by Country</h2>
                <p class="panel-sub">Client origin country (based on requester IP, independent of Cloudflare POP routing)</p>
              </div>
              <div class="map-controls" role="group" aria-label="Heat map metric">
                <button type="button" class="toggle active" data-metric="bytes">
                  Bandwidth
                </button>
                <button type="button" class="toggle" data-metric="requests">
                  Requests
                </button>
              </div>
            </div>
            <div id="world-map" class="map-wrap">
              <p class="muted map-loading">Loading world map...</p>
            </div>
            <div class="map-footer">
              <div class="map-scale">
                <span class="muted">Low</span>
                <span class="scale-bar" id="map-scale-bar" />
                <span class="muted" id="map-scale-max">High</span>
              </div>
              <span class="muted">Hover any country for details</span>
            </div>
          </section>

          <div class="grid">
            <section class="panel">
              <h2>Top Countries (Client Origin)</h2>
              <table>
                <thead>
                  <tr>
                    <th>Country</th>
                    <th class="num">Requests</th>
                    <th class="num">Share</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {countries.map((r) => {
                    const pct =
                      summary.bytes > 0
                        ? `${((Number(r.bytes) / summary.bytes) * 100).toFixed(1)}%`
                        : "0.0%";
                    return (
                      <tr>
                        <td>
                          <div class="cell-label">
                            <span>{countryName(r.country)}</span>{" "}
                            <code class="muted">{r.country}</code>
                          </div>
                          <ShareBar value={r.bytes} max={maxCountryBytes} />
                        </td>
                        <td class="num">{formatNumber(r.requests)}</td>
                        <td class="num muted">{pct}</td>
                        <td class="num">{formatBytes(r.bytes)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>

            <section class="panel">
              <h2>Top Edge POPs (Cloudflare)</h2>
              <table>
                <thead>
                  <tr>
                    <th>POP</th>
                    <th class="num">Requests</th>
                    <th class="num">Share</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {colos.map((r) => {
                    const pct =
                      summary.bytes > 0
                        ? `${((Number(r.bytes) / summary.bytes) * 100).toFixed(1)}%`
                        : "0.0%";
                    return (
                      <tr>
                        <td>
                          <div class="cell-label">
                            <code>{r.colo}</code>
                          </div>
                          <ShareBar value={r.bytes} max={maxColoBytes} />
                        </td>
                        <td class="num">{formatNumber(r.requests)}</td>
                        <td class="num muted">{pct}</td>
                        <td class="num">{formatBytes(r.bytes)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          </div>

          <div class="grid">
            <section class="panel">
              <h2>Top Networks / ISPs</h2>
              <table>
                <thead>
                  <tr>
                    <th>Network</th>
                    <th class="num">Requests</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {networks.map((n) => (
                    <tr>
                      <td>
                        <div class="cell-label truncate" title={n.isp || "Unknown"}>
                          <span>{n.isp || "Unknown"}</span>{" "}
                          <code class="muted">{n.asn ? `AS${Math.round(n.asn)}` : ""}</code>
                        </div>
                        <ShareBar value={n.bytes} max={maxNetworkBytes} />
                      </td>
                      <td class="num">{formatNumber(n.requests)}</td>
                      <td class="num">{formatBytes(n.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            <section class="panel">
              <h2>Top Clients (User-Agents)</h2>
              <table>
                <thead>
                  <tr>
                    <th>Client</th>
                    <th class="num">Requests</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {clients.map((cl) => (
                    <tr>
                      <td>
                        <div class="cell-label truncate" title={cl.userAgent || "(empty)"}>
                          <code>{cl.userAgent || "(empty)"}</code>
                        </div>
                        <ShareBar value={cl.requests} max={maxClientReqs} tone="green" />
                      </td>
                      <td class="num">{formatNumber(cl.requests)}</td>
                      <td class="num">{formatBytes(cl.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>

          <div class="grid">
            <section class="panel">
              <h2>HTTP Status Breakdown</h2>
              <table>
                <thead>
                  <tr>
                    <th>Status</th>
                    <th class="num">Requests</th>
                    <th class="num">Share</th>
                    <th class="num">Data</th>
                  </tr>
                </thead>
                <tbody>
                  {statuses.map((st) => {
                    const code = Math.round(Number(st.status) || 0);
                    const pct =
                      summary.requests > 0
                        ? `${((Number(st.requests) / summary.requests) * 100).toFixed(1)}%`
                        : "0.0%";
                    const tone = code >= 500 ? "red" : code >= 400 ? "amber" : "green";
                    return (
                      <tr>
                        <td>
                          <div class="cell-label">
                            <span class={`badge badge-${tone}`}>{code}</span>
                          </div>
                          <ShareBar value={st.requests} max={maxStatusReqs} tone={tone} />
                        </td>
                        <td class="num">{formatNumber(st.requests)}</td>
                        <td class="num muted">{pct}</td>
                        <td class="num">{formatBytes(st.bytes)}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>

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
                        <div class="cell-label">
                          <code>{s.section}</code>
                        </div>
                        <ShareBar value={s.bytes} max={maxSectionBytes} />
                      </td>
                      <td class="num">{formatNumber(s.requests)}</td>
                      <td class="num">{formatBytes(s.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          </div>

          <section class="panel">
            <h2>Top Downloaded Files</h2>
            <table>
              <thead>
                <tr>
                  <th>Path</th>
                  <th class="num">Hits</th>
                  <th class="num">Data</th>
                </tr>
              </thead>
              <tbody>
                {files.map((f) => (
                  <tr>
                    <td>
                      <div class="cell-label file-path" title={f.path}>
                        <code>{f.path}</code>
                      </div>
                      <ShareBar value={f.bytes} max={maxFileBytes} />
                    </td>
                    <td class="num">{formatNumber(f.requests)}</td>
                    <td class="num">{formatBytes(f.bytes)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <footer>
            Updated {generatedAt} &middot; Cached for 5 minutes &middot; Powered by Cloudflare
            Workers Analytics Engine
          </footer>
        </main>
        <div id="map-tooltip" class="map-tooltip" hidden />
        <script
          id="geo-data"
          type="application/json"
          dangerouslySetInnerHTML={{ __html: geoJson }}
        />
        <script type="module" dangerouslySetInnerHTML={{ __html: WORLD_MAP_SCRIPT }} />
      </body>
    </html>
  );
};

const TimelineChart: FC<{ timeline: TimelineRow[]; windowKey: WindowKey }> = ({
  timeline,
  windowKey,
}) => {
  const maxBytes = Math.max(...timeline.map((t) => Number(t.bytes) || 0), 1);
  const maxReqs = Math.max(...timeline.map((t) => Number(t.requests) || 0), 1);

  const width = 1040;
  const height = 210;
  const padLeft = 72;
  const padRight = 56;
  const padTop = 14;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const slotW = plotW / Math.max(timeline.length, 1);
  const barW = Math.max(6, Math.min(36, slotW * 0.62));

  const linePoints = timeline
    .map((row, idx) => {
      const cx = padLeft + slotW * idx + slotW / 2;
      const cy = padTop + plotH - ((Number(row.requests) || 0) / maxReqs) * plotH;
      return `${cx.toFixed(1)},${cy.toFixed(1)}`;
    })
    .join(" ");

  const yTicks = [0, 0.5, 1];
  const labelEvery = Math.max(1, Math.ceil(timeline.length / 12));

  return (
    <svg
      class="timeline-svg"
      viewBox={`0 0 ${width} ${height}`}
      role="img"
      aria-label="Bandwidth and requests over time"
    >
      {yTicks.map((ratio) => {
        const y = padTop + plotH * (1 - ratio);
        return (
          <g>
            <line
              x1={padLeft}
              y1={y}
              x2={width - padRight}
              y2={y}
              stroke="var(--border)"
              stroke-dasharray={ratio === 0 ? undefined : "3 3"}
            />
            <text x={padLeft - 8} y={y + 4} text-anchor="end" class="axis-text">
              {formatBytes(maxBytes * ratio)}
            </text>
            <text x={width - padRight + 8} y={y + 4} text-anchor="start" class="axis-text axis-reqs">
              {formatCompact(maxReqs * ratio)}
            </text>
          </g>
        );
      })}

      {timeline.map((row, idx) => {
        const bytes = Number(row.bytes) || 0;
        const barH = Math.max(2, (bytes / maxBytes) * plotH);
        const cx = padLeft + slotW * idx + slotW / 2;
        const x = cx - barW / 2;
        const y = padTop + plotH - barH;
        const label = formatBucket(row.bucket, windowKey);
        return (
          <g>
            <rect x={x} y={y} width={barW} height={barH} rx="3" fill="var(--accent)" opacity="0.75">
              <title>{`${label}: ${formatBytes(bytes)} (${formatNumber(row.requests)} reqs)`}</title>
            </rect>
            {idx % labelEvery === 0 && (
              <text x={cx} y={height - 8} text-anchor="middle" class="axis-text">
                {label}
              </text>
            )}
          </g>
        );
      })}

      {timeline.length > 1 && (
        <polyline
          fill="none"
          stroke="var(--green)"
          stroke-width="2"
          stroke-linejoin="round"
          stroke-linecap="round"
          points={linePoints}
        />
      )}

      {timeline.map((row, idx) => {
        const cx = padLeft + slotW * idx + slotW / 2;
        const cy = padTop + plotH - ((Number(row.requests) || 0) / maxReqs) * plotH;
        const label = formatBucket(row.bucket, windowKey);
        return (
          <circle cx={cx} cy={cy} r="3" fill="var(--green)">
            <title>{`${label}: ${formatNumber(row.requests)} reqs (${formatBytes(row.bytes)})`}</title>
          </circle>
        );
      })}
    </svg>
  );
};

const ShareBar: FC<{
  value: number;
  max: number;
  tone?: "accent" | "green" | "amber" | "red";
}> = ({ value, max, tone = "accent" }) => {
  const pct = Math.max(1, Math.min(100, Math.round(((Number(value) || 0) / Math.max(max, 1)) * 100)));
  return (
    <div class="share-track">
      <div class={`share-fill share-${tone}`} style={`width:${pct}%`} />
    </div>
  );
};

function formatNumber(value: number): string {
  return Math.round(Number(value) || 0).toLocaleString("en-US");
}

function formatCompact(value: number): string {
  const n = Math.round(Number(value) || 0);
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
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
    return bucket.slice(11, 16) || bucket;
  }
  return bucket.slice(5, 10) || bucket;
}

const WORLD_MAP_SCRIPT = `
import { geoNaturalEarth1, geoPath } from "https://cdn.jsdelivr.net/npm/d3-geo@3/+esm";
import { feature } from "https://cdn.jsdelivr.net/npm/topojson-client@3/+esm";

const container = document.getElementById("world-map");
const tooltip = document.getElementById("map-tooltip");
const scaleBar = document.getElementById("map-scale-bar");
const scaleMax = document.getElementById("map-scale-max");
const geo = JSON.parse(document.getElementById("geo-data").textContent || "{}");
const countries = geo.countries || {};

let metric = "bytes";

function fmtBytes(b) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let s = Number(b) || 0, u = 0;
  while (s >= 1024 && u < units.length - 1) { s /= 1024; u++; }
  return u === 0 ? Math.round(s) + " B" : s.toFixed(s >= 100 ? 1 : 2) + " " + units[u];
}

function fmtNum(n) {
  return Math.round(Number(n) || 0).toLocaleString("en-US");
}

// Log-scaled color ramp so both high-volume countries (India, US) and smaller regions stand out.
function heatColor(value, max, mode) {
  if (!value || value <= 0) return "var(--map-empty)";
  const t = Math.log1p(value) / Math.log1p(Math.max(max, 1));
  const clamped = Math.max(0.08, Math.min(1, t));
  if (mode === "requests") {
    const pct = Math.round(20 + clamped * 80);
    return "color-mix(in srgb, var(--green) " + pct + "%, var(--map-empty))";
  }
  const pct = Math.round(20 + clamped * 80);
  return "color-mix(in srgb, var(--accent) " + pct + "%, var(--map-empty))";
}

try {
  const res = await fetch("https://cdn.jsdelivr.net/npm/world-atlas@2/countries-110m.json");
  const topo = await res.json();
  const fc = feature(topo, topo.objects.countries);
  // Drop Antarctica ("010") so inhabited continents fill the map cleanly.
  fc.features = fc.features.filter((f) => f.id !== "010");

  const width = 960;
  const height = 430;
  const projection = geoNaturalEarth1().fitExtent([[12, 12], [width - 12, height - 12]], fc);
  const pathGen = geoPath(projection);

  const svgNS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(svgNS, "svg");
  svg.setAttribute("viewBox", "0 0 " + width + " " + height);
  svg.setAttribute("class", "world-svg");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "World traffic heat map");

  const paths = [];
  for (const f of fc.features) {
    const p = document.createElementNS(svgNS, "path");
    p.setAttribute("d", pathGen(f) || "");
    p.setAttribute("class", "country-path");
    const id = String(f.id || "").padStart(3, "0");
    const name = f.properties?.name || "Unknown";

    p.addEventListener("pointerenter", () => {
      const d = countries[id];
      if (d) {
        const share = metric === "bytes"
          ? (geo.totalBytes > 0 ? ((d.bytes / geo.totalBytes) * 100).toFixed(1) : "0.0")
          : (geo.totalRequests > 0 ? ((d.requests / geo.totalRequests) * 100).toFixed(1) : "0.0");
        tooltip.innerHTML =
          "<strong>" + d.name + " (" + d.code + ")</strong>" +
          "<div>" + fmtBytes(d.bytes) + " &middot; " + fmtNum(d.requests) + " reqs (" + share + "%)</div>";
      } else {
        tooltip.innerHTML = "<strong>" + name + "</strong><div class=muted>No traffic in window</div>";
      }
      tooltip.hidden = false;
    });

    p.addEventListener("pointermove", (ev) => {
      const pad = 14;
      const left = Math.min(window.innerWidth - tooltip.offsetWidth - pad, ev.clientX + pad);
      const top = Math.max(pad, ev.clientY - tooltip.offsetHeight - pad);
      tooltip.style.left = left + "px";
      tooltip.style.top = top + "px";
    });

    p.addEventListener("pointerleave", () => {
      tooltip.hidden = true;
    });

    svg.appendChild(p);
    paths.push({ el: p, id });
  }

  container.replaceChildren(svg);

  function repaint() {
    const values = Object.values(countries).map((d) => Number(d[metric]) || 0);
    const maxVal = Math.max(...values, 1);
    for (const item of paths) {
      const d = countries[item.id];
      const val = d ? Number(d[metric]) || 0 : 0;
      item.el.style.fill = heatColor(val, maxVal, metric);
    }
    scaleBar.className = metric === "requests" ? "scale-bar scale-green" : "scale-bar scale-accent";
    scaleMax.textContent = metric === "bytes" ? fmtBytes(maxVal) : fmtNum(maxVal) + " reqs";
  }

  repaint();

  for (const btn of document.querySelectorAll(".map-controls .toggle")) {
    btn.addEventListener("click", () => {
      metric = btn.dataset.metric || "bytes";
      for (const b of document.querySelectorAll(".map-controls .toggle")) {
        b.classList.toggle("active", b === btn);
      }
      repaint();
    });
  }
} catch {
  container.innerHTML = "<p class=muted>Could not load map geometry.</p>";
}
`;

const CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --surface: #f6f8fa;
  --border: #d0d7de;
  --text: #1f2328;
  --muted: #656d76;
  --accent: #0969da;
  --green: #1a7f37;
  --amber: #9a6700;
  --red: #cf222e;
  --map-empty: #e6ebf1;
  --map-stroke: #ffffff;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --accent: #58a6ff;
    --green: #3fb950;
    --amber: #d29922;
    --red: #f85149;
    --map-empty: #21262d;
    --map-stroke: #0d1117;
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
.panel-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-bottom: 10px;
}
.panel-head h2 { margin: 0; }
.panel-sub { margin: 2px 0 0; font-size: 0.8rem; color: var(--muted); }
.legend {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 0.8rem;
  color: var(--muted);
}
.dot {
  display: inline-block;
  width: 9px;
  height: 9px;
  border-radius: 50%;
  margin-left: 6px;
}
.dot-bytes { background: var(--accent); }
.dot-reqs { background: var(--green); }
.subtitle { margin: 4px 0 0; color: var(--muted); font-size: 0.9rem; }
a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }
.windows, .map-controls { display: flex; gap: 6px; }
.pill, .toggle {
  padding: 6px 12px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--text);
  font-size: 0.875rem;
  font-weight: 500;
  cursor: pointer;
  font-family: inherit;
}
.pill.active, .toggle.active {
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
.panel { margin-bottom: 16px; min-width: 0; overflow-x: auto; }
.label { font-size: 0.8rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
.value { margin-top: 4px; font-size: 1.5rem; font-weight: 600; font-variant-numeric: tabular-nums; }
.muted { color: var(--muted); font-size: 0.875rem; font-weight: 400; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 420px), 1fr));
  gap: 16px;
}
.timeline-svg, .world-svg {
  width: 100%;
  height: auto;
  display: block;
}
.map-wrap {
  min-height: 220px;
  display: flex;
  align-items: center;
  justify-content: center;
}
.map-loading { margin: 48px 0; }
.country-path {
  stroke: var(--map-stroke);
  stroke-width: 0.6;
  transition: opacity 0.12s ease;
  cursor: pointer;
}
.country-path:hover {
  opacity: 0.8;
  stroke: var(--text);
  stroke-width: 1.1;
}
.map-footer {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  margin-top: 8px;
  font-size: 0.8rem;
}
.map-scale {
  display: flex;
  align-items: center;
  gap: 8px;
}
.scale-bar {
  display: inline-block;
  width: 140px;
  height: 8px;
  border-radius: 4px;
}
.scale-accent {
  background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 20%, var(--map-empty)), var(--accent));
}
.scale-green {
  background: linear-gradient(90deg, color-mix(in srgb, var(--green) 20%, var(--map-empty)), var(--green));
}
.map-tooltip {
  position: fixed;
  z-index: 1000;
  pointer-events: none;
  background: var(--bg);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 6px;
  padding: 6px 10px;
  font-size: 0.82rem;
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
  white-space: nowrap;
}
.axis-text {
  fill: var(--muted);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}
.axis-reqs { fill: var(--green); }
table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.875rem;
}
th, td {
  text-align: left;
  padding: 7px 8px;
  border-bottom: 1px solid var(--border);
  vertical-align: middle;
}
th { color: var(--muted); font-weight: 500; }
tr:last-child td { border-bottom: none; }
.cell-label { margin-bottom: 4px; }
.share-track {
  width: 100%;
  height: 4px;
  background: color-mix(in srgb, var(--border) 60%, transparent);
  border-radius: 2px;
  overflow: hidden;
}
.share-fill { height: 100%; border-radius: 2px; }
.share-accent { background: var(--accent); }
.share-green { background: var(--green); }
.share-amber { background: var(--amber); }
.share-red { background: var(--red); }
.badge {
  display: inline-block;
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 0.78rem;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}
.badge-green { background: color-mix(in srgb, var(--green) 18%, transparent); color: var(--green); }
.badge-amber { background: color-mix(in srgb, var(--amber) 18%, transparent); color: var(--amber); }
.badge-red { background: color-mix(in srgb, var(--red) 18%, transparent); color: var(--red); }
.num { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
.truncate { max-width: 300px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.file-path { overflow-wrap: anywhere; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; }
footer { margin-top: 12px; color: var(--muted); font-size: 0.8rem; text-align: center; }
@media (max-width: 600px) {
  body { padding: 16px 12px 36px; }
  .cards { grid-template-columns: repeat(2, 1fr); gap: 8px; }
  .card, .panel { padding: 12px; }
  .value { font-size: 1.2rem; }
  .map-wrap { min-height: 150px; }
  th, td { padding: 6px 4px; font-size: 0.8rem; }
  code { font-size: 0.76rem; }
  .truncate { max-width: 175px; }
}
`;
