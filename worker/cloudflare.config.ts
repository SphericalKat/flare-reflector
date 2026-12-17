import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

const syncerContainer = defineContainer({
  name: "flare-reflector-syncer",
  schedulingPolicy: "durable-object",
  images: {
    base: {
      dockerfile: "../syncer/Dockerfile",
    },
  },
});

export default defineConfig(({ mode }) => ({
  worker: {
    name: "flare-reflector",
    entrypoint,
    compatibilityDate: "2026-12-17",
    compatibilityFlags: ["nodejs_compat"],
    domains: mode === "production" ? ["mirror.bom.kat.cx"] : undefined,
    observability: {
      enabled: true,
      headSamplingRate: 0.1,
    },
    triggers: [triggers.scheduled({ schedule: "17 * * * *" })],
    exports: {
      SyncerContainer: exports.durableObject({
        storage: "sqlite",
        container: syncerContainer,
      }),
    },
    env: {
      MIRROR_BUCKET: bindings.r2({ name: "flare-reflector" }),
      TRAFFIC: bindings.analyticsEngineDataset({ name: "flare_reflector_traffic" }),
      ANALYTICS_SQL: bindings.analyticsSql(),
      R2_ACCOUNT_ID: bindings.text("3ab2bd121b2d657c70d982a0eaf34131"),
      R2_BUCKET: bindings.text("flare-reflector"),
      UPSTREAM_RSYNC_URL: bindings.text("rsync://mirror.rackspace.com/archlinux/"),
      UPSTREAM_HTTP_URL: bindings.text("https://mirror.rackspace.com/archlinux/"),
      R2_ACCESS_KEY_ID: bindings.secret(),
      R2_SECRET_ACCESS_KEY: bindings.secret(),
      SYNC_TOKEN: bindings.secret(),
    },
  },
  containers: [syncerContainer],
}));
