import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicApp } from '../src/public.ts';
import type { Bindings } from '../src/media.ts';
import { fakeR2 } from './fake-r2.ts';

const BODY = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
const NAME = '0123456789abcdef0123.mp4';

async function setup() {
  const r2 = fakeR2();
  await r2.bucket.put(NAME, new Blob([BODY]).stream(), { httpMetadata: { contentType: 'text/html' } });
  // Aliases as the admin Worker writes them (alias.ts)
  await r2.bucket.put('alias/mejl/2026-12/film.mp4', '', { customMetadata: { target: NAME, createdBy: 'erica@yolean.com', createdAt: '2026-12-09T10:00:00Z' } });
  await r2.bucket.put('alias/film.mp4', '', { customMetadata: { target: NAME, createdBy: 'erica@yolean.com', createdAt: '2026-12-09T10:00:00Z' } });
  await r2.bucket.put('alias/mejl/fel.mp4', '', { customMetadata: { target: NAME, retiredAt: '2026-12-09T11:00:00Z', retiredBy: 'erica@yolean.com' } });
  await r2.bucket.put('alias/mejl/borta.mp4', '', { customMetadata: { target: '0123456789abcdef0999.mp4' } });
  await r2.bucket.put('alias/mejl/annan-typ.webm', '', { customMetadata: { target: NAME } });
  const env = { MEDIA: r2.bucket, PUBLIC_BASE_URL: 'https://media.example' } as Bindings;
  const app = createPublicApp();
  return {
    get: (path: string, headers: Record<string, string> = {}, method = 'GET', cf?: Record<string, unknown>) => {
      const req = new Request(`https://media.example${path}`, { method, headers });
      if (cf) Object.defineProperty(req, 'cf', { value: cf });
      return app.fetch(req, env);
    },
  };
}

/** The request log lines written while running fn */
async function logged(fn: () => Promise<unknown>): Promise<Array<Record<string, unknown>>> {
  const log = mock.method(console, 'log', () => {});
  try {
    await fn();
    return log.mock.calls.map((c) => c.arguments[0] as Record<string, unknown>);
  } finally {
    log.mock.restore();
  }
}

describe('public files', () => {
  it('serves a file with the type of its extension, not the stored one, inert and immutable', async () => {
    const { get } = await setup();
    const res = await get(`/${NAME}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.match(res.headers.get('content-security-policy')!, /sandbox/);
    assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
    assert.equal(res.headers.get('content-length'), '100');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), BODY);
  });

  it('serves ranges, for video seeking', async () => {
    const { get } = await setup();
    const res = await get(`/${NAME}`, { range: 'bytes=10-19' });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), 'bytes 10-19/100');
    assert.deepEqual(new Uint8Array(await res.arrayBuffer()), BODY.slice(10, 20));
    const suffix = await get(`/${NAME}`, { range: 'bytes=-5' });
    assert.equal(suffix.headers.get('content-range'), 'bytes 95-99/100');
    assert.equal((await get(`/${NAME}`, { range: 'bytes=500-' })).status, 416);
  });

  it('answers If-None-Match with 304', async () => {
    const { get } = await setup();
    const etag = (await get(`/${NAME}`)).headers.get('etag')!;
    assert.equal((await get(`/${NAME}`, { 'if-none-match': etag })).status, 304);
  });

  it('serves its OpenAPI document, files at the root and aliases under /a/', async () => {
    const { get } = await setup();
    const res = await get('/openapi.json');
    assert.equal(res.status, 200);
    const doc = (await res.json()) as { paths: Record<string, Record<string, { operationId: string }>> };
    assert.equal(doc.paths['/{name}'].get.operationId, 'getFile');
    assert.equal(doc.paths['/a/{alias}'].get.operationId, 'getAlias');
  });

  it('serves nothing but well-formed names of allowed types', async () => {
    const { get } = await setup();
    for (const path of ['/', '/0123456789abcdef0124.mp4', '/0123456789abcdef0123.html', '/..%2f..%2fx', '/api/v1/media', '/0123456789ABCDEF0123.mp4']) {
      assert.equal((await get(path)).status, 404, path);
    }
    assert.equal((await get(`/${NAME}`, {}, 'PUT')).status, 404);
  });
});

describe('aliases', () => {
  it('serves a file at its aliases with the same bytes, headers, etag and caching', async () => {
    const { get } = await setup();
    const direct = await get(`/${NAME}`);
    for (const path of ['/a/mejl/2026-12/film.mp4', '/a/film.mp4']) {
      const res = await get(path);
      assert.equal(res.status, 200, path);
      assert.equal(res.headers.get('content-type'), 'video/mp4');
      assert.equal(res.headers.get('etag'), direct.headers.get('etag'));
      assert.equal(res.headers.get('cache-control'), 'public, max-age=31536000, immutable');
      assert.match(res.headers.get('content-security-policy')!, /sandbox/);
      assert.deepEqual(new Uint8Array(await res.arrayBuffer()), BODY);
    }
    const part = await get('/a/mejl/2026-12/film.mp4', { range: 'bytes=10-19' });
    assert.equal(part.status, 206);
    assert.deepEqual(new Uint8Array(await part.arrayBuffer()), BODY.slice(10, 20));
    assert.equal((await get('/a/film.mp4', { 'if-none-match': direct.headers.get('etag')! })).status, 304);
  });

  it('answers 404 for a retired alias, one whose file is gone, one with another type, and anything malformed', async () => {
    const { get } = await setup();
    for (const path of ['/a/mejl/fel.mp4', '/a/mejl/borta.mp4', '/a/mejl/annan-typ.webm', '/a/mejl/inget.mp4', '/a/Mejl/2026-12/film.mp4',
      '/a/mejl/2026-12/film.mp4/', '/a/mejl%2f2026-12%2ffilm.mp4', '/alias/film.mp4',
      // only under /a/: not at the root, not under another prefix, not a file name
      '/mejl/2026-12/film.mp4', '/film.mp4', '/A/film.mp4', '/b/film.mp4', '/a/', `/a/${NAME}`, '/a%2ffilm.mp4']) {
      assert.equal((await get(path)).status, 404, path);
    }
  });
});

describe('the request log', () => {
  it('writes one line per request: the address, the file it served, and counts', async () => {
    const { get } = await setup();
    const lines = await logged(async () => {
      await (await get('/a/mejl/2026-12/film.mp4', { referer: 'https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJ', 'user-agent': 'Mozilla/5.0 (Windows NT 5.1; rv:11.0) Gecko Firefox/11.0 (via ggpht.com GoogleImageProxy)' }, 'GET', { country: 'SE', clientTcpRtt: 12 })).arrayBuffer();
      await (await get(`/${NAME}`, { range: 'bytes=0-9', 'user-agent': 'Mozilla/5.0 (Macintosh) AppleWebKit/605.1.15 Safari/605.1.15' })).arrayBuffer();
      await get('/a/mejl/fel.mp4');
      await get('/nothing-here');
    });
    assert.deepEqual(lines, [
      { msg: 'media request', method: 'GET', host: 'media.example', path: '/a/mejl/2026-12/film.mp4', alias: 'mejl/2026-12/film.mp4', name: NAME, status: 200, bytes: 100, range: false, country: 'SE', referer: 'mail.google.com', agent: 'gmail-proxy' },
      { msg: 'media request', method: 'GET', host: 'media.example', path: `/${NAME}`, name: NAME, status: 206, bytes: 10, range: true, agent: 'browser' },
      { msg: 'media request', method: 'GET', host: 'media.example', path: '/a/mejl/fel.mp4', alias: 'mejl/fel.mp4', status: 404, bytes: 0, range: false, agent: 'none' },
      { msg: 'media request', method: 'GET', host: 'media.example', path: '/nothing-here', status: 404, bytes: 0, range: false, agent: 'none' },
    ]);
  });

  it('records nothing that tells one person from another: no IP, no full User-Agent, no Referer path, no query', async () => {
    const { get } = await setup();
    const ua = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Version/18.1 Safari/604.1';
    const [line] = await logged(() => get('/a/film.mp4?utm_source=mejl&rid=x7k7', {
      'user-agent': ua, referer: 'https://webmail.example/read?id=zq9', 'cf-connecting-ip': '192.0.2.7', 'x-forwarded-for': '192.0.2.7',
    }, 'GET', { country: 'SE', city: 'Göteborg', latitude: '57.7', asn: 1257 }));
    const text = JSON.stringify(line);
    for (const leak of ['192.0.2.7', 'iPhone', 'read?id', 'zq9', 'rid', 'x7k7', 'utm', 'Göteborg', '57.7', '1257']) assert.ok(!text.includes(leak), leak);
    assert.equal(line.path, '/a/film.mp4');
    assert.equal(line.referer, 'webmail.example');
  });

  it('logs HEAD with no bytes', async () => {
    const { get } = await setup();
    const [line] = await logged(() => get('/a/film.mp4', {}, 'HEAD'));
    assert.deepEqual([line.method, line.status, line.bytes], ['HEAD', 200, 0]);
  });
});
