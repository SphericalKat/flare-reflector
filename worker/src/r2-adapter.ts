import type {
  ListPage,
  MirrorBucket,
  ObjectGetResult,
  ObjectMeta,
  ObjectRange,
} from "./mirror.ts";

/**
 * Adapts a Cloudflare Workers R2Bucket binding to the narrow MirrorBucket seam.
 */
export function r2BucketAdapter(bucket: R2Bucket): MirrorBucket {
  return {
    async head(key: string): Promise<ObjectMeta | null> {
      const obj = await bucket.head(key);
      return obj ? toObjectMeta(obj) : null;
    },

    async get(
      key: string,
      options?: { readonly range?: Headers; readonly onlyIf?: Headers },
    ): Promise<ObjectGetResult | null> {
      const obj = await bucket.get(key, {
        range: options?.range,
        onlyIf: options?.onlyIf,
      });
      if (!obj) return null;

      const meta = toObjectMeta(obj);
      if (!("body" in obj)) {
        return { meta };
      }

      const range = normalizeRange(obj.range, obj.size);
      return {
        meta,
        body: obj.body,
        range,
      };
    },

    async list(options: {
      readonly prefix: string;
      readonly delimiter?: string;
      readonly cursor?: string;
      readonly limit?: number;
    }): Promise<ListPage> {
      const listed = await bucket.list({
        prefix: options.prefix,
        delimiter: options.delimiter,
        cursor: options.cursor,
        limit: options.limit,
      });
      return {
        objects: listed.objects.map((o) => ({
          key: o.key,
          size: o.size,
          uploaded: o.uploaded,
        })),
        prefixes: listed.delimitedPrefixes,
        cursor: listed.truncated ? listed.cursor : undefined,
      };
    },
  };
}

function toObjectMeta(obj: R2Object): ObjectMeta {
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.httpEtag,
    uploaded: obj.uploaded,
    contentType: headers.get("Content-Type") ?? undefined,
  };
}

function normalizeRange(
  range: R2Range | undefined,
  totalSize: number,
): ObjectRange | undefined {
  if (!range) return undefined;
  if ("offset" in range && range.offset !== undefined) {
    return {
      offset: range.offset,
      length: range.length ?? totalSize - range.offset,
    };
  }
  if ("suffix" in range && range.suffix !== undefined) {
    const length = Math.min(range.suffix, totalSize);
    return {
      offset: totalSize - length,
      length,
    };
  }
  return undefined;
}
