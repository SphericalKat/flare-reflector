// Durable Object that wakes the Go syncer container on Cloudflare's hourly Cron Trigger,
// runs `flare-reflector sync --concurrency=16`, and scales back to zero when the container exits.

import { DurableObject } from "cloudflare:workers";

export type SyncRunResult = {
  ok: boolean;
  durationMs: number;
  error?: string;
};

export class SyncerContainer extends DurableObject<Env> {
  async runSync(): Promise<SyncRunResult> {
    const container = this.ctx.container;
    if (!container) {
      throw new Error("container binding is not enabled on SyncerContainer");
    }

    const startedAt = Date.now();
    console.log(JSON.stringify({ msg: "starting syncer container", running: container.running }));

    if (!container.running) {
      container.start({
        image: container.images.base,
        instance: "basic",
        enableInternet: true,
        env: {
          GOMEMLIMIT: "768MiB",
          R2_ACCOUNT_ID: this.env.R2_ACCOUNT_ID,
          R2_BUCKET: this.env.R2_BUCKET,
          R2_ACCESS_KEY_ID: this.env.R2_ACCESS_KEY_ID,
          R2_SECRET_ACCESS_KEY: this.env.R2_SECRET_ACCESS_KEY,
          UPSTREAM_RSYNC_URL: this.env.UPSTREAM_RSYNC_URL,
          UPSTREAM_HTTP_URL: this.env.UPSTREAM_HTTP_URL,
        },
      });
    }

    // Wait for the one-shot sync command to finish before returning.
    try {
      await container.monitor();
      const durationMs = Date.now() - startedAt;
      console.log(JSON.stringify({ msg: "syncer container finished", durationMs }));
      return { ok: true, durationMs };
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const error = err instanceof Error ? err.message : String(err);
      console.error(JSON.stringify({ msg: "syncer container failed", durationMs, error }));
      return { ok: false, durationMs, error };
    }
  }
}
