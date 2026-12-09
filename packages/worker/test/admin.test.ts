import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose';
import { createAdminApp } from '../src/admin.ts';
import type { Bindings } from '../src/media.ts';
import { fakeR2 } from './fake-r2.ts';
import { resetUsageCache } from '../src/usage.ts';

const ISSUER = 'https://yolean-homepage.cloudflareaccess.com';
const AUD = 'aud-of-media-admin';
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function setup(envOverrides: Partial<Bindings> = {}) {
  resetUsageCache();
  const r2 = fakeR2();
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' };
  // A second passes per call, so uploads have an order
  let t = Date.parse('2026-10-12T08:00:00Z');
  const app = createAdminApp({ jwks: () => createLocalJWKSet({ keys: [jwk] }), now: () => new Date((t += 1000) - 1000) });
  const env: Bindings = {
    MEDIA: r2.bucket, PUBLIC_BASE_URL: 'https://media.example', ACCESS_ISSUER: ISSUER, ACCESS_AUD: AUD, ACCESS_ALLOW: '@yolean.com, Partner@Place.example',
    ...envOverrides,
  };
  const token = (claims: Record<string, unknown> = { email: 'erica@yolean.com' }, opts: { aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'k' })
      .setIssuer(opts.iss ?? ISSUER).setAudience(opts.aud ?? AUD).setIssuedAt().setExpirationTime(opts.exp ?? '5m')
      .sign(opts.key ?? privateKey);
  const call = async (path: string, init: RequestInit & { as?: string | null } = {}) => {
    const headers = new Headers(init.headers);
    const jwt = init.as === undefined ? await token() : init.as;
    if (jwt) headers.set('cf-access-jwt-assertion', jwt);
    return app.request(path, { ...init, headers }, env);
  };
  const upload = (body: Uint8Array, opts: { type?: string; sha256?: string; filename?: string; length?: string | null; labels?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { 'content-type': opts.type ?? 'image/png' };
    if (opts.length !== null) headers['content-length'] = opts.length ?? String(body.length);
    const q = new URLSearchParams({ sha256: opts.sha256 ?? sha(body), filename: opts.filename ?? 'logo.png', ...opts.labels });
    return call(`/api/v1/media?${q}`, { method: 'PUT', headers, body });
  };
  return { app, env, r2, token, call, upload };
}

describe('who may call', () => {
  it('takes the email from this application\'s Access token', async () => {
    const { call } = await setup();
    const res = await call('/api/v1/me');
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { email: 'erica@yolean.com' });
    assert.equal(res.headers.get('cache-control'), 'private, no-store');
  });

  it('refuses no token, another application\'s token, another issuer, an expired token, another key, no email, another domain', async () => {
    const { call, token } = await setup();
    const other = await generateKeyPair('RS256');
    const cases: Array<[string, string | null]> = [
      ['none', null],
      ['other aud', await token(undefined, { aud: 'another-app' })],
      ['other iss', await token(undefined, { iss: 'https://evil.cloudflareaccess.com' })],
      ['expired', await token(undefined, { exp: '-1m' })],
      ['other key', await token(undefined, { key: other.privateKey })],
      ['service token', await token({ common_name: 'svc.access' })],
      ['other domain', await token({ email: 'someone@example.com' })],
    ];
    for (const [name, jwt] of cases) {
      const res = await call('/api/v1/media', { as: jwt });
      assert.equal(res.status, 401, name);
    }
  });

  it('admits a domain, and exact addresses outside it, in any case', async () => {
    const { call, token } = await setup();
    for (const [email, status] of [
      ['ERICA@yolean.com', 200],
      ['partner@place.example', 200],
      ['other@place.example', 401],
      ['someone@notyolean.com', 401],
    ] as const) {
      const res = await call('/api/v1/me', { as: await token({ email }) });
      assert.equal(res.status, status, email);
    }
  });

  it('admits nobody until Access is configured', async () => {
    for (const missing of [{ ACCESS_AUD: '' }, { ACCESS_ISSUER: '' }, { ACCESS_ALLOW: ' , ' }]) {
      const { call } = await setup(missing);
      assert.equal((await call('/api/v1/me')).status, 401, JSON.stringify(missing));
    }
  });

  it('serves the OpenAPI document without a login, with every operation', async () => {
    const { call } = await setup();
    const res = await call('/api/v1/openapi.json', { as: null });
    assert.equal(res.status, 200);
    const doc = (await res.json()) as { paths: Record<string, Record<string, { operationId: string }>> };
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p).map((o) => o.operationId)).sort();
    assert.deepEqual(ops, ['createAlias', 'deleteMedia', 'getMe', 'getMedia', 'labelMedia', 'listAliases', 'listMedia', 'retireAlias', 'uploadMedia']);
  });
});

describe('upload', () => {
  it('names the file by its content, records who uploaded it, and is idempotent', async () => {
    const { upload, r2 } = await setup();
    const res = await upload(PNG, { filename: 'Logotyp NCC.png' });
    assert.equal(res.status, 201);
    const item = (await res.json()) as Record<string, unknown>;
    const name = `${sha(PNG).slice(0, 20)}.png`;
    assert.equal(item.name, name);
    assert.equal(item.url, `https://media.example/${name}`);
    assert.equal(item.uploadedBy, 'erica@yolean.com');
    assert.equal(item.uploadedAt, '2026-10-12T08:00:00.000Z');
    assert.equal(item.filename, 'Logotyp NCC.png');
    assert.equal(r2.entries.get(name)?.contentType, 'image/png');

    const again = await upload(PNG, { filename: 'other.png' });
    assert.equal(again.status, 200);
    assert.equal(((await again.json()) as Record<string, unknown>).filename, 'Logotyp NCC.png');
  });

  it('refuses a body that does not match its sha256, and stores nothing', async () => {
    const { upload, r2 } = await setup();
    const res = await upload(PNG, { sha256: sha(new Uint8Array([1])) });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'checksum-mismatch');
    assert.equal(r2.entries.size, 0);
  });

  it('refuses types that could run as a page, missing or oversized lengths, and a bad sha256', async () => {
    const { upload } = await setup();
    assert.equal((await upload(PNG, { type: 'image/svg+xml' })).status, 415);
    assert.equal((await upload(PNG, { type: 'text/html' })).status, 415);
    assert.equal((await upload(PNG, { length: null })).status, 411);
    assert.equal((await upload(PNG, { length: String(96 * 1024 * 1024) })).status, 413);
    assert.equal((await upload(PNG, { sha256: 'not-hex' })).status, 400);
  });
});

describe('list, get, delete', () => {
  it('lists newest first, gets one, deletes it', async () => {
    const { upload, call } = await setup();
    await upload(PNG);
    const mp4 = new Uint8Array([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70]);
    await upload(mp4, { type: 'video/mp4', filename: 'clip.mp4' });

    const list = (await (await call('/api/v1/media')).json()) as { items: Array<{ name: string }>; truncated: boolean };
    assert.equal(list.items.length, 2);
    assert.equal(list.truncated, false);

    const name = `${sha(mp4).slice(0, 20)}.mp4`;
    assert.equal((await call(`/api/v1/media/${name}`)).status, 200);
    assert.equal((await call(`/api/v1/media/${name}`, { method: 'DELETE' })).status, 204);
    assert.equal((await call(`/api/v1/media/${name}`)).status, 404);
    assert.equal((await call(`/api/v1/media/${name}`, { method: 'DELETE' })).status, 404);
    assert.equal((await call('/api/v1/media/../../etc', { method: 'DELETE' })).status, 404);
  });
});

const bytes = (n: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, n]);
const nameOf = (b: Uint8Array, ext = 'png') => `${sha(b).slice(0, 20)}.${ext}`;

describe('labels', () => {
  it('records labels at upload, and an asset\'s versions link back to the one they replaced', async () => {
    const { upload, call } = await setup();
    const [v1, v2, other] = [bytes(1), bytes(2), bytes(3)];
    const first = (await (await upload(v1, { filename: 'ncc.png', labels: { category: 'kundlogotyper', asset: 'ncc-logo', note: 'From NCC\'s press page' } })).json()) as Record<string, string>;
    assert.equal(first.category, 'kundlogotyper');
    assert.equal(first.asset, 'ncc-logo');
    assert.equal(first.supersedes, '');
    await upload(other, { labels: { asset: 'skanska-logo' } });
    const second = (await (await upload(v2, { filename: 'ncc-2026.png', labels: { asset: 'ncc-logo' } })).json()) as Record<string, string>;
    assert.equal(second.supersedes, nameOf(v1));
    assert.equal(second.name, nameOf(v2), 'the name is still the content hash');

    const listed = (await (await call('/api/v1/media?asset=ncc-logo')).json()) as { items: Array<{ name: string }> };
    assert.deepEqual(listed.items.map((i) => i.name), [nameOf(v2), nameOf(v1)], 'newest first');
    const byCategory = (await (await call('/api/v1/media?category=kundlogotyper')).json()) as { items: unknown[] };
    assert.equal(byCategory.items.length, 1);
  });

  it('works without a filename, which stays empty rather than becoming the name', async () => {
    const { call } = await setup();
    const b = bytes(9);
    const res = await call(`/api/v1/media?sha256=${sha(b)}`, { method: 'PUT', body: b, headers: { 'content-type': 'image/png', 'content-length': String(b.length) } });
    assert.equal(res.status, 201);
    assert.equal(((await res.json()) as Record<string, string>).filename, '');
  });

  it('changes labels without changing the file, records who, and removes a label given as empty', async () => {
    const { upload, call, r2 } = await setup();
    const b = bytes(4);
    await upload(b, { labels: { category: 'bilder', note: 'old note' } });
    const name = nameOf(b);
    const res = await call(`/api/v1/media/${name}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ asset: 'tavla-foto', alt: 'Tavlan i byggbaracken', note: '' }),
    });
    assert.equal(res.status, 200, await res.clone().text());
    const item = (await res.json()) as Record<string, string>;
    assert.deepEqual([item.asset, item.alt, item.note, item.category], ['tavla-foto', 'Tavlan i byggbaracken', '', 'bilder']);
    assert.equal(item.updatedBy, 'erica@yolean.com');
    assert.ok(item.updatedAt);
    assert.equal(item.uploadedBy, 'erica@yolean.com');
    assert.deepEqual(r2.entries.get(name)!.body, b, 'same bytes');
    assert.equal(r2.entries.get(name)!.customMetadata.note, undefined, 'an emptied label is not stored');
  });

  it('refuses malformed labels and metadata over R2\'s limit', async () => {
    const { upload, call } = await setup();
    assert.equal((await upload(bytes(5), { labels: { category: 'Kund Logotyper' } })).status, 400);
    assert.equal((await upload(bytes(5), { labels: { asset: 'ncc/logo' } })).status, 400);
    assert.equal((await upload(bytes(5), { labels: { note: 'x'.repeat(301) } })).status, 400);
    // Within each field's limit, too much together: € is one character but three bytes
    await upload(bytes(6), { filename: '€'.repeat(200) });
    const res = await call(`/api/v1/media/${nameOf(bytes(6))}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ alt: '€'.repeat(300), note: '€'.repeat(300) }),
    });
    assert.equal(res.status, 400);
    assert.equal(((await res.json()) as { error: string }).error, 'labels-too-large');
    assert.equal((await call(`/api/v1/media/${nameOf(bytes(99))}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404);
  });
});

describe('the read-only UI', () => {
  it('lists files and shows one with its versions, escaping everything people typed', async () => {
    const { upload, call } = await setup();
    const evil = '<script>alert(1)</script>';
    await upload(bytes(1), { filename: `${evil}.png`, labels: { asset: 'ncc-logo', note: evil } });
    await upload(bytes(2), { labels: { asset: 'ncc-logo', category: 'kundlogotyper' } });

    const list = await call('/');
    assert.equal(list.status, 200);
    assert.match(list.headers.get('content-type')!, /text\/html/);
    assert.match(list.headers.get('content-security-policy')!, /^default-src 'none'; img-src https:\/\/media\.example;/);
    const listHtml = await list.text();
    assert.ok(!listHtml.includes(evil), 'no raw markup from labels');
    assert.ok(listHtml.includes('&lt;script&gt;'));
    assert.ok(listHtml.includes(`/files/${nameOf(bytes(2))}`));
    assert.ok(listHtml.includes('(older version)'));

    const filtered = await (await call('/?category=kundlogotyper')).text();
    assert.ok(filtered.includes(nameOf(bytes(2))) && !filtered.includes(`/files/${nameOf(bytes(1))}`));

    const detail = await (await call(`/files/${nameOf(bytes(1))}`)).text();
    assert.ok(!detail.includes(evil));
    assert.ok(detail.includes('Versions of ncc-logo'));
    assert.ok(detail.includes(`<a href="/files/${nameOf(bytes(2))}">`), 'links to the version that superseded it');
    assert.equal((await call('/files/nope.png')).status, 404);
  });

  it('needs the same login as the API', async () => {
    const { call } = await setup();
    assert.equal((await call('/', { as: null })).status, 401);
    assert.equal((await call(`/files/${nameOf(bytes(1))}`, { as: null })).status, 401);
  });
});

/** A site Worker serving its media usage index, as the service binding USAGE would */
const site = (index: unknown, status = 200) => ({
  fetch: async (url: string) => {
    assert.equal(new URL(url).pathname, '/media-usage.json');
    return new Response(JSON.stringify(index), { status });
  },
}) as unknown as Fetcher;
const usageIndex = (uses: Record<string, string[]>) => ({
  v: 1, site: 'https://next.example', revision: '2714e28abcdef0123', builtAt: '2026-10-13T06:00:00.000Z',
  pages: { '#/': { title: 'Start' }, '#/priser': { title: 'Priser' } }, uses,
});

describe('known uses, from the site\'s build', () => {
  it('shows where the deployed site uses a file, and nothing for a file it does not mention', async () => {
    const used = bytes(1);
    const { upload, call } = await setup({ USAGE: site(usageIndex({ [nameOf(used)]: ['#/priser', 'shared', 'script'] })) });
    await upload(used);
    await upload(bytes(2));
    const item = (await (await call(`/api/v1/media/${nameOf(used)}`)).json()) as { uses: Array<Record<string, string>> };
    assert.deepEqual(item.uses, [
      { page: '#/priser', title: 'Priser', url: 'https://next.example/#/priser' },
      { page: 'shared', title: 'Every page (shared parts)', url: 'https://next.example/' },
      { page: 'script', title: 'script', url: 'https://next.example/' },
    ]);
    const list = (await (await call('/api/v1/media')).json()) as { items: Array<{ name: string; uses: unknown[] }>; usage: { revision: string } };
    assert.equal(list.usage.revision, '2714e28abcdef0123');
    assert.deepEqual(list.items.find((i) => i.name === nameOf(bytes(2)))!.uses, []);

    const ui = await (await call('/')).text();
    assert.ok(ui.includes('<th>Used on</th>') && ui.includes('href="https://next.example/#/priser"'));
    assert.ok(!/unused/i.test(ui), 'no claim that a file is unused');
    const filePage = await (await call(`/files/${nameOf(used)}`)).text();
    assert.ok(filePage.includes('Known uses') && filePage.includes('2714e28abcde'));
    const other = await (await call(`/files/${nameOf(bytes(2))}`)).text();
    assert.ok(!other.includes('Known uses'), 'nothing listed when nothing is known');
  });

  it('refuses to remove a file the deployed site uses, unless forced', async () => {
    const used = bytes(3);
    const { upload, call } = await setup({ USAGE: site(usageIndex({ [nameOf(used)]: ['#/'] })) });
    await upload(used);
    const refused = await call(`/api/v1/media/${nameOf(used)}`, { method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { message: string }).message, /uses it on #\//);
    assert.equal((await call(`/api/v1/media/${nameOf(used)}?force=true`, { method: 'DELETE' })).status, 204);
  });

  it('when the index cannot be read: says so, and removes nothing unless forced', async () => {
    for (const USAGE of [site({}, 503), site({ v: 2 })]) {
      const b = bytes(4);
      const { upload, call } = await setup({ USAGE });
      await upload(b);
      assert.equal((await call(`/api/v1/media/${nameOf(b)}`, { method: 'DELETE' })).status, 503);
      assert.match(await (await call('/')).text(), /Uses on the site are not shown/);
      assert.equal((await call(`/api/v1/media/${nameOf(b)}?force=true`, { method: 'DELETE' })).status, 204);
    }
  });

  it('without a site binding: no uses at all, and removing works as before', async () => {
    const { upload, call } = await setup();
    await upload(bytes(5));
    const item = (await (await call(`/api/v1/media/${nameOf(bytes(5))}`)).json()) as Record<string, unknown>;
    assert.equal('uses' in item, false);
    assert.ok(!(await (await call('/')).text()).includes('Used on'));
    assert.equal((await call(`/api/v1/media/${nameOf(bytes(5))}`, { method: 'DELETE' })).status, 204);
  });
});

describe('aliases', () => {
  type Alias = { alias: string; url: string; target: string; targetUrl: string; note: string; createdBy: string; createdAt: string; retiredBy: string; retiredAt: string };
  const json = { 'content-type': 'application/json' };
  const make = (call: Awaited<ReturnType<typeof setup>>['call'], body: Record<string, string>, as?: string) =>
    call('/api/v1/aliases', { method: 'POST', headers: json, body: JSON.stringify(body), ...(as ? { as } : {}) });

  it('gives a file readable addresses of its own, any number of them, and records who made each', async () => {
    const { upload, call } = await setup();
    await upload(bytes(1));
    const target = nameOf(bytes(1));
    const res = await make(call, { alias: 'mejl/2026-12-julhalsning/tavlan.png', target, note: 'Julhälsning till kunder' });
    assert.equal(res.status, 201);
    const a = (await res.json()) as Alias;
    assert.deepEqual(
      [a.alias, a.url, a.target, a.targetUrl, a.note, a.createdBy, a.retiredAt],
      ['mejl/2026-12-julhalsning/tavlan.png', 'https://media.example/a/mejl/2026-12-julhalsning/tavlan.png', target, `https://media.example/${target}`, 'Julhälsning till kunder', 'erica@yolean.com', ''],
    );
    assert.equal((await make(call, { alias: 'nyhetsbrev/2027-01/tavlan.png', target })).status, 201);
    assert.equal((await make(call, { alias: 'tavlan.png', target })).status, 201, 'one level is enough');

    const item = (await (await call(`/api/v1/media/${target}`)).json()) as { aliases: Array<{ alias: string; url: string }> };
    assert.deepEqual(item.aliases.map((x) => x.alias).sort(), ['mejl/2026-12-julhalsning/tavlan.png', 'nyhetsbrev/2027-01/tavlan.png', 'tavlan.png']);
    const list = (await (await call('/api/v1/media')).json()) as { items: Array<{ name: string; aliases: unknown[] }> };
    assert.deepEqual(list.items.map((i) => [i.name, i.aliases.length]), [[target, 3]], 'aliases are not files');
    const aliases = (await (await call(`/api/v1/aliases?target=${target}`)).json()) as { items: Alias[] };
    assert.equal(aliases.items.length, 3);
  });

  it('never points an alias anywhere else: the same request again changes nothing, another file is refused', async () => {
    const { upload, call, token } = await setup();
    await upload(bytes(1));
    await upload(bytes(2));
    const body = { alias: 'mejl/logo.png', target: nameOf(bytes(1)) };
    assert.equal((await make(call, body)).status, 201);
    // Someone else asking for the same alias of the same file gets it as it is
    const same = await make(call, body, await token({ email: 'staffan@yolean.com' }));
    assert.equal(same.status, 200);
    assert.equal(((await same.json()) as Alias).createdBy, 'erica@yolean.com');
    const other = await make(call, { alias: 'mejl/logo.png', target: nameOf(bytes(2)) });
    assert.equal(other.status, 409);
    assert.match(((await other.json()) as { message: string }).message, /never changes/);
  });

  it('refuses an alias that is not readable, looks like a file name, or has another extension', async () => {
    const { upload, call } = await setup();
    await upload(bytes(1));
    const target = nameOf(bytes(1));
    for (const alias of ['Mejl/tavlan.png', 'mejl//tavlan.png', '/mejl/tavlan.png', 'mejl/tavlan', 'mejl/tävlan.png', 'mejl/tav lan.png',
      'mejl/../tavlan.png', 'mejl/-tavlan.png', 'mejl/tavlan.html', 'mejl/tavlan.svg', '0123456789abcdef0123.png', 'a/b/c/d/e/f/g.png', 'a/mejl/tavlan.png', `${'a'.repeat(200)}.png`]) {
      assert.equal((await make(call, { alias, target })).status, 400, alias);
    }
    const ext = await make(call, { alias: 'mejl/tavlan.jpg', target });
    assert.equal(ext.status, 400);
    assert.equal(((await ext.json()) as { error: string }).error, 'extension-mismatch');
    assert.equal((await make(call, { alias: 'mejl/tavlan.png', target: nameOf(bytes(9)) })).status, 404, 'no such file');
    assert.equal((await make(call, { alias: 'mejl/tavlan.png', target }, 'not-a-token')).status, 401);
  });

  it('retires an alias for good: listed as retired, and its address is never given out again', async () => {
    const { upload, call } = await setup();
    await upload(bytes(1));
    const target = nameOf(bytes(1));
    await make(call, { alias: 'mejl/fel.png', target });
    const retired = await call('/api/v1/aliases?alias=mejl/fel.png', { method: 'DELETE' });
    assert.equal(retired.status, 200);
    const r = (await retired.json()) as Alias;
    assert.equal(r.retiredBy, 'erica@yolean.com');
    assert.ok(r.retiredAt);
    assert.equal((await call('/api/v1/aliases?alias=mejl/fel.png', { method: 'DELETE' })).status, 200, 'retiring again changes nothing');
    assert.equal((await call('/api/v1/aliases?alias=mejl/inget.png', { method: 'DELETE' })).status, 404);

    const reuse = await make(call, { alias: 'mejl/fel.png', target });
    assert.equal(reuse.status, 409);
    assert.equal(((await reuse.json()) as { error: string }).error, 'retired');
    assert.deepEqual(((await (await call('/api/v1/aliases')).json()) as { items: Alias[] }).items, []);
    assert.equal(((await (await call('/api/v1/aliases?retired=true')).json()) as { items: Alias[] }).items.length, 1);
    assert.deepEqual(((await (await call(`/api/v1/media/${target}`)).json()) as { aliases: unknown[] }).aliases, []);
  });

  it('refuses to remove a file an alias serves, unless forced', async () => {
    const { upload, call } = await setup();
    await upload(bytes(1));
    const target = nameOf(bytes(1));
    await make(call, { alias: 'mejl/tavlan.png', target });
    const refused = await call(`/api/v1/media/${target}`, { method: 'DELETE' });
    assert.equal(refused.status, 409);
    assert.match(((await refused.json()) as { message: string }).message, /mejl\/tavlan\.png/);
    assert.equal((await call(`/api/v1/media/${target}?force=true`, { method: 'DELETE' })).status, 204);
  });

  it('shows aliases in the view, escaped, with the same login', async () => {
    const { upload, call } = await setup();
    await upload(bytes(1));
    const target = nameOf(bytes(1));
    await make(call, { alias: 'mejl/tavlan.png', target, note: '<script>alert(1)</script>' });
    const page = await call('/aliases');
    assert.equal(page.status, 200);
    const text = await page.text();
    assert.ok(text.includes('https://media.example/a/mejl/tavlan.png') && text.includes(`/files/${target}`));
    assert.ok(!text.includes('<script>alert') && text.includes('&lt;script&gt;'));
    const file = await (await call(`/files/${target}`)).text();
    assert.ok(file.includes('<h2>Aliases</h2>') && file.includes('href="https://media.example/a/mejl/tavlan.png"'));
    assert.equal((await call('/aliases', { as: null })).status, 401);
  });
});
