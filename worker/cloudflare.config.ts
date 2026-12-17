import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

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
    env: {
      MIRROR_BUCKET: bindings.r2({
        name: "flare-reflector",
      }),
    },
  },
}));
