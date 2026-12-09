// An in-memory R2 bucket with the parts of the binding's behaviour the Workers rely on:
// put verifying sha256 and its conditions (etagMatches; If-None-Match: * for write-once), list
// with prefix, delimiter and customMetadata, get with Range and If-None-Match.
// The real thing is exercised by test/e2e.ts against wrangler dev's local R2.
import { createHash } from 'node:crypto';

interface Entry { body: Uint8Array; contentType?: string; customMetadata: Record<string, string>; uploaded: Date; etag: string }

function object(key: string, e: Entry, range?: { offset: number; length: number; suffix?: number }) {
  return {
    key,
    size: e.body.length,
    etag: e.etag,
    httpEtag: `"${e.etag}"`,
    uploaded: e.uploaded,
    httpMetadata: { contentType: e.contentType },
    customMetadata: e.customMetadata,
    ...(range ? { range } : {}),
  };
}

function parseRange(header: string | null, size: number): { offset: number; length: number } | undefined {
  const m = header && /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!m) return undefined;
  if (m[1] === '') return { offset: size - Number(m[2]), length: Number(m[2]) };
  const offset = Number(m[1]);
  // As local R2 does: a range starting past the end is ignored
  if (offset >= size) return { offset: 0, length: size };
  const end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  return { offset, length: end - offset + 1 };
}

export function fakeR2() {
  const entries = new Map<string, Entry>();
  const bucket = {
    async head(key: string) {
      const e = entries.get(key);
      return e ? object(key, e) : null;
    },
    async get(key: string, opts: { onlyIf?: Headers; range?: Headers } = {}) {
      const e = entries.get(key);
      if (!e) return null;
      if (opts.onlyIf?.get('if-none-match') === `"${e.etag}"`) return object(key, e);
      const range = parseRange(opts.range?.get('range') ?? null, e.body.length);
      const bytes = range ? e.body.slice(range.offset, range.offset + range.length) : e.body;
      // As R2 does: all three keys, the unused one undefined
      return { ...object(key, e, range ? { offset: range.offset, length: range.length, suffix: undefined } : undefined), body: new Blob([bytes]).stream() };
    },
    async put(key: string, value: ReadableStream | string | null, opts: { sha256?: string; httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string>; onlyIf?: { etagMatches?: string } | Headers } = {}) {
      const body = new Uint8Array(await new Response(value).arrayBuffer());
      // As R2 does: a failed precondition stores nothing and returns null
      const onlyIf = opts.onlyIf instanceof Headers
        ? { etagMatches: opts.onlyIf.get('if-match')?.replaceAll('"', ''), etagDoesNotMatch: opts.onlyIf.get('if-none-match') }
        : { etagDoesNotMatch: undefined, ...opts.onlyIf };
      const current = entries.get(key);
      if (onlyIf.etagMatches && current?.etag !== onlyIf.etagMatches) return null;
      if (onlyIf.etagDoesNotMatch === '*' && current) return null;
      const sha256 = createHash('sha256').update(body).digest('hex');
      if (opts.sha256 && opts.sha256 !== sha256) throw new Error('put: The SHA-256 checksum you specified did not match what we received.');
      // As R2 does: the etag is the body's MD5, so writing the same bytes with other metadata
      // keeps it (local R2 shows the same)
      const e = { body, contentType: opts.httpMetadata?.contentType, customMetadata: opts.customMetadata ?? {}, uploaded: new Date(), etag: createHash('md5').update(body).digest('hex') };
      entries.set(key, e);
      return object(key, e);
    },
    async list(opts: { cursor?: string; limit?: number; prefix?: string; delimiter?: string } = {}) {
      const prefix = opts.prefix ?? '';
      const under = [...entries.keys()].filter((k) => k.startsWith(prefix)).sort();
      // As R2 does: keys with the delimiter after the prefix are rolled up into delimitedPrefixes
      const rolled = (k: string) => opts.delimiter && k.slice(prefix.length).includes(opts.delimiter);
      const keys = under.filter((k) => !rolled(k));
      const delimitedPrefixes = [...new Set(under.filter(rolled).map((k) => k.slice(0, k.indexOf(opts.delimiter!, prefix.length) + 1)))];
      const start = opts.cursor ? Number(opts.cursor) : 0;
      const page = keys.slice(start, start + (opts.limit ?? 1000));
      const next = start + page.length;
      return { objects: page.map((k) => object(k, entries.get(k)!)), truncated: next < keys.length, cursor: String(next), delimitedPrefixes };
    },
    async delete(key: string) {
      entries.delete(key);
    },
  };
  return { bucket: bucket as unknown as R2Bucket, entries };
}
