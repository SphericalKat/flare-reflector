import { serveMirrorRequest } from "./mirror.ts";
import { r2BucketAdapter } from "./r2-adapter.ts";

export default {
  async fetch(
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> {
    try {
      return await serveMirrorRequest(request, {
        bucket: r2BucketAdapter(env.MIRROR_BUCKET),
        cache: caches.default,
        waitUntil: (promise) => ctx.waitUntil(promise),
      });
    } catch (err) {
      console.error(
        JSON.stringify({
          level: "error",
          msg: "unhandled mirror request error",
          url: request.url,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
      return new Response("Internal Server Error\n", {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  },
} satisfies ExportedHandler<Env>;
