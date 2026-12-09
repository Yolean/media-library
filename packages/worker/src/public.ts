// The public Worker: serves the library's files to anyone, read-only, at
// /<sha256 prefix>.<ext> and at their aliases (alias.ts). Nothing here writes, and nothing here
// needs a login. Every request is logged as one line of counts (requestlog.ts).
import { createRoute, OpenAPIHono, z } from '@hono/zod-openapi';
import { ALIAS_PATH, AliasPath, extOf, isAlias, resolveAlias } from './alias.ts';
import { type Bindings, IMMUTABLE, MediaName, NAME, TYPE_BY_EXT } from './media.ts';
import { requestRecord } from './requestlog.ts';

const fileRoute = createRoute({
  operationId: 'getFile',
  method: 'get',
  path: '/{name}',
  summary: 'A file; HEAD, Range (video seeking) and If-None-Match are supported',
  request: { params: z.object({ name: MediaName }) },
  responses: {
    200: { description: 'The file' },
    206: { description: 'Part of the file' },
    304: { description: 'Not modified' },
    404: { description: 'No such file' },
    416: { description: 'Range not satisfiable' },
  },
});

const aliasRoute = createRoute({
  operationId: 'getAlias',
  method: 'get',
  path: `/${ALIAS_PATH}{alias}`,
  summary: 'A file by one of its aliases: the same bytes, headers and caching as its name',
  description: 'An alias may contain "/" (/a/mejl/2026-12-julhalsning/tavlan.jpg). A retired alias answers 404, for good.',
  request: { params: z.object({ alias: AliasPath }) },
  responses: {
    200: { description: 'The file' },
    206: { description: 'Part of the file' },
    304: { description: 'Not modified' },
    404: { description: 'No such alias, a retired one, or one whose file was removed' },
    416: { description: 'Range not satisfiable' },
  },
});

/** Headers that make a file inert on this origin, whatever its bytes turn out to be */
function fileHeaders(ext: string): Headers {
  const headers = new Headers({
    'content-type': TYPE_BY_EXT[ext],
    'cache-control': IMMUTABLE,
    'accept-ranges': 'bytes',
    'x-content-type-options': 'nosniff',
    'cross-origin-resource-policy': 'cross-origin',
    'access-control-allow-origin': '*',
    // Chrome's PDF viewer refuses to run in a sandboxed document
    'content-security-policy': ext === 'pdf' ? 'default-src \'none\'' : 'default-src \'none\'; sandbox',
  });
  return headers;
}

const notFound = () => new Response('Not found\n', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

/** A file from the bucket, with Range and If-None-Match; null when there is no such file */
async function serveFile(bucket: R2Bucket, name: string, request: Request): Promise<Response | null> {
  const headers = fileHeaders(extOf(name));
  let object: R2Object | R2ObjectBody | null;
  try {
    object = await bucket.get(name, { onlyIf: request.headers, range: request.headers });
  } catch {
    // R2 rejects a Range header it cannot parse
    const head = await bucket.head(name);
    if (!head) return null;
    headers.set('content-range', `bytes */${head.size}`);
    return new Response(null, { status: 416, headers });
  }
  if (!object) return null;
  headers.set('etag', object.httpEtag);
  if (!('body' in object)) return new Response(null, { status: request.headers.get('if-none-match') ? 304 : 412, headers });

  const rangeHeader = request.headers.get('range');
  // R2 ignores a range starting past the end and returns the whole object; RFC 9110 says 416
  const firstByte = /^bytes=(\d+)-/.exec(rangeHeader ?? '')?.[1];
  if (firstByte !== undefined && Number(firstByte) >= object.size) {
    await object.body.cancel();
    headers.set('content-range', `bytes */${object.size}`);
    return new Response(null, { status: 416, headers });
  }
  // R2 returns every key, the unused ones undefined: {offset: 100, length: 100, suffix: undefined}
  const range = rangeHeader ? object.range as { offset?: number; length?: number; suffix?: number } | undefined : undefined;
  const whole = !range || ((range.offset ?? 0) === 0 && range.length === object.size);
  if (whole) {
    headers.set('content-length', String(object.size));
    return new Response(object.body, { status: 200, headers });
  }
  const suffix = typeof range.suffix === 'number' ? range.suffix : null;
  const start = suffix !== null ? Math.max(0, object.size - suffix) : (range.offset ?? 0);
  const length = Math.min(suffix !== null ? suffix : (range.length ?? object.size - start), object.size - start);
  headers.set('content-range', `bytes ${start}-${start + length - 1}/${object.size}`);
  headers.set('content-length', String(length));
  return new Response(object.body, { status: 206, headers });
}

export function createPublicApp() {
  const app = new OpenAPIHono<{ Bindings: Bindings }>();

  // Before the catch-all below, which answers every other path
  app.doc('/openapi.json', {
    openapi: '3.0.3',
    info: { title: 'Media', version: '1', description: 'A media library\'s files, public and read-only (github.com/Yolean/media-library)' },
  });
  // Documented here, served by the catch-all: a file name is one path segment, an alias may be several
  app.openAPIRegistry.registerPath(fileRoute);
  app.openAPIRegistry.registerPath(aliasRoute);

  // Every path: a file by its name at the root, or by an alias under /a/. The raw path, never
  // decoded, so nothing percent-encoded can pass for either; both are plain ASCII.
  app.get('*', async (c) => {
    const path = new URL(c.req.url).pathname.slice(1);
    const served: { alias?: string; name?: string } = {};
    if (NAME.test(path) && TYPE_BY_EXT[extOf(path)]) served.name = path;
    else if (path.startsWith(ALIAS_PATH) && isAlias(path.slice(ALIAS_PATH.length))) {
      served.alias = path.slice(ALIAS_PATH.length);
      served.name = (await resolveAlias(c.env.MEDIA, served.alias)) ?? undefined;
    }
    const res = (served.name && await serveFile(c.env.MEDIA, served.name, c.req.raw)) || notFound();
    if (res.status === 404) delete served.name;
    console.log(requestRecord(c.req.raw, res, served));
    return res;
  });

  return app;
}

export default createPublicApp();
