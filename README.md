# media-library

A media library for a website on Cloudflare: images, videos and PDFs in one R2 bucket in
Cloudflare's EU jurisdiction, served publicly by one Worker and managed through another,
behind Cloudflare Access. People and their agents use the same command line tool, signed in
as themselves; people also get a plain, read-only view in the browser.

Built for Yolean's homepage (`Yolean/homepage`, `cloudflare/`) and the pull planning workshop
(`Yolean/pull-planning-workshop`). Each project deploys its own pair of Workers, on its own
Cloudflare account, from the packages here.

| Package | What |
|---|---|
| [`packages/worker`](packages/worker) `@yolean/media-library-worker` | `./public` and `./admin`: the two Workers, Hono with `@hono/zod-openapi` |
| [`packages/cli`](packages/cli) `@yolean/media-library-cli` | `media-library`: ls, upload, label, info, alias, aliases, rm, ui, whoami, through `cloudflared` |
| [`packages/e2e`](packages/e2e) (private) | the example deployment, its EU storage test, and the end-to-end test |

## How it works

| Worker | Serves | Login |
|---|---|---|
| public (e.g. `media`) | `GET`/`HEAD /<name>` and `/<alias>`, with Range and If-None-Match; `/openapi.json`; one log line per request | none |
| admin (e.g. `media-admin`) | the API: `/api/v1/me`, `/api/v1/media` (list with filters, upload), `/api/v1/media/{name}` (get, label, delete), `/api/v1/aliases` (list, create, retire), `/api/v1/openapi.json`; the read-only view: `/`, `/files/{name}` and `/aliases` | Cloudflare Access |

- **Names come from content**: the first 20 hex of the file's sha256 and the extension for
  its type (`3fab80933e4cbe1806e0.mp4`). A file is never replaced, so it is served with
  `Cache-Control: immutable`, and uploading the same file twice is a no-op that returns the
  same URL. The client sends the sha256 and R2 checks the body against it while storing, so
  the Worker never hashes (the Workers Free plan has 10 ms CPU per request).
- **Types**: jpg, png, webp, avif, gif, mp4, webm, pdf, up to 95 MiB (the Free plan's request
  body limit is 100 MB). No SVG or HTML: nothing that could run as a document on the media
  origin. The public Worker sends the type for the extension, never a stored one, with
  `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`
  (no `sandbox` for PDF, which Chrome's viewer refuses).
- **Who**: the admin Worker verifies the Access token itself - issuer, this application's
  audience, RS256 signature, expiry - so a token Access issued for another application of the
  same team is refused, and so is a request that reaches the Worker without Access. The email
  must match `ACCESS_ALLOW` (domains like `@yolean.com`, or exact addresses), it is stored on
  each upload as `uploadedBy`, and deletions are logged with it. Unconfigured, it admits
  nobody. Access service tokens carry no email and are refused: media is always managed on
  behalf of a person.
- **Two Workers, not one**: the public one contains no write path at all, and the admin one
  can sit behind Access as a whole (the workers.dev Access toggle is per Worker).
- **Storage**: one R2 binding, `MEDIA`, `jurisdiction: "eu"`. Nothing else: no KV (which may
  cache outside its jurisdiction), no D1, no state of its own beyond the objects and their
  `customMetadata`.

## Labels

A non-binding convention, for people browsing the library and for traceability. Every label
is optional, and none of them is ever part of a file's name or URL, which stay its content
hash. They are the object's R2 `customMetadata`, so a listing returns them with no extra reads.

| Label | Set by | Meaning |
|---|---|---|
| `filename` | upload | the file's name on the uploader's machine, when known; recorded once, never changed (`--no-filename` for generated files) |
| `alt` | people | suggested alt text |
| `category` | people | what the file is, instead of a folder: lowercase words and dashes, `/` between levels (`kundlogotyper`, `guider/pdf`); filtering by `guider` includes `guider/pdf` |
| `asset` | people | a stable id across versions (`ncc-logo`): uploading with it makes the file that asset's newest version |
| `supersedes` | upload | the asset's newest file when this one was uploaded, so each version links to the one it replaced |
| `note` | people | where the file came from: source, photographer, rights |
| `uploadedBy`, `uploadedAt` | upload | who added it, from their Access login |
| `updatedBy`, `updatedAt` | label changes | who last changed its labels |

Tracking a file's evolution, even one uploaded without a filename:

```
media-library label 3fab80933e4cbe1806e0.png --asset ncc-logo     # the file you are about to replace
media-library upload ncc-2026.png --asset ncc-logo                 # its next version, with its own URL
media-library ls --asset ncc-logo                                  # newest first
```

The newest version is the one pages should use; older versions stay until someone removes
them, so pages that still use them keep working. R2 has no metadata-only update, so a label
change writes the same bytes back, checked against their sha256 and on the condition that the
etag is the one read; since a label change keeps the etag, that condition only catches a
replaced or removed file, not a simultaneous label change (Limits). Labels are limited by R2's 2,048 bytes of custom
metadata per object; the API refuses more.

## Aliases

A file's name is its content hash, which is right for a website's markup but not for an
address people see, such as an image in an email. An **alias** is a readable address for a
file, `https://media.example.com/a/mejl/2026-12-julhalsning/tavlan.jpg`, served with the same
bytes, headers and caching as the file's name. A file can have any number, so each email,
campaign or partner can get its own address and the request log (below) can count them apart,
while the file is stored once.

```
media-library alias 3fab80933e4cbe1806e0.jpg mejl/2026-12-julhalsning/tavlan.jpg --note "Julhälsning"
media-library upload tavlan.jpg --alias mejl/2026-12-julhalsning/tavlan.jpg     # both at once
media-library aliases [<name>]                                                    # newest first
media-library alias rm mejl/2026-12-julhalsning/tavlan.jpg                        # retire it
```

- **Under `/a/`**: every alias is served at `/a/<alias>`, and the alias is what follows; file
  names stay at the root. One prefix keeps aliases apart from files and from anything the Worker
  may serve later, and is easy to match in logs and in cache or firewall rules. An alias can't
  itself start with `a/`; the CLI takes an alias as typed, as `/a/<alias>` or as its full URL.
- **Form**: lowercase letters, digits and dashes, `/` between up to six levels, at most 200
  characters, ending in the file's own extension; never something that looks like a file name.
  No query strings and nothing per recipient: an address per email or campaign looks like what
  it is, an image, not like tracking. Which levels to use is the project's convention (for
  example `mejl/<yyyy-mm>-<campaign>/<name>.<ext>`).
- **Permanent**: an alias is written once and never points to another file. R2 refuses a
  second write to its key (`If-None-Match: *`), so two people can't claim one address at once;
  asking again for the same alias of the same file changes nothing. That is what lets the public
  Worker cache aliases as `immutable`, and an email sent today shows the same image for as long
  as the file exists.
- **Retiring** (`alias rm`) makes an alias answer 404 and keeps its record, with who retired it
  and when, so the address is never given to another file. Browsers and mail proxies may keep
  showing a cached copy for up to a year. The CLI refuses while a file in `MEDIA_REFERENCED_BY`
  mentions the alias.
- **Removing a file** is refused while a live alias serves it (`rm --force` removes it anyway; its
  aliases then answer 404 until the same file is uploaded again). Emails are never in a site's
  usage index, so this is what protects them.
- **Storage**: an empty object per alias under `alias/` in the same bucket, its target, note and
  who made it in `customMetadata`. Listing files leaves `alias/` out. Serving an alias costs one
  extra R2 read (`head`) per request.

The API lists each file's live aliases in `aliases`, the view shows them on the file's page
and all of them at `/aliases`.

## The request log

The public Worker writes one line per request with `console.log`, as an object, so Workers
Logs indexes its fields (`observability` in `wrangler.jsonc`):

```json
{ "msg": "media request", "method": "GET", "host": "media.yolean.com",
  "path": "/a/mejl/2026-12-julhalsning/tavlan.jpg", "alias": "mejl/2026-12-julhalsning/tavlan.jpg",
  "name": "3fab80933e4cbe1806e0.jpg", "status": 200, "bytes": 48213, "range": false,
  "country": "SE", "referer": "mail.google.com", "agent": "gmail-proxy" }
```

`path` is the address as requested, `alias` the alias when it is one, `name` the file served
(absent on a 404). Counting by `alias` gives each email or campaign, by `name` each file over
all its addresses, by `host` each domain. `agent` is a coarse class: `gmail-proxy`,
`yahoo-proxy`, `outlook`, `automated` (crawlers, link previews, scripts), `browser`, `other`,
`none`.

- **Nothing personal**: no IP address, no full User-Agent, no query string, only the host of a
  Referer. Nothing in a line tells one recipient from another, and addresses are per email or
  campaign, never per person; a per-recipient address would make an image a tracking pixel.
  Cloudflare's own invocation logs, which Workers Logs also keeps unless
  `observability.logs.invocation_logs` is `false`, carry more of the request than this line.
- **What the numbers mean**: how often an address was fetched, not how many people opened a
  message. Gmail and Yahoo fetch through proxies that cache (more so with immutable caching),
  Apple Mail Privacy Protection fetches every image when a message arrives, and many Outlook
  installations load no images at all. Within one campaign, and between campaigns of the same
  kind, the counts are comparable.
- **Reading it**: Workers & Pages → the public Worker → Observability, filtered on
  `msg = media request` and grouped by `alias`, `name` or `host`. Workers Logs keeps 7 days on
  Workers Paid (3 on Free). To keep them longer, Workers Logpush (`"logpush": true` and a job for
  the `workers_trace_events` dataset) can deliver them to an R2 bucket in the EU jurisdiction.

## Known uses

A project's build can tell the library where the deployed site uses its files. The build
writes a media usage index into what it deploys, and the admin Worker reads it through a
**service binding** `USAGE` to the site's Worker - Worker to Worker on the same account, so no
credentials and no Access in the way:

```json
{
  "v": 1,
  "site": "https://next.yolean.workers.dev",
  "revision": "2714e28…",
  "builtAt": "2026-10-13T06:00:00.000Z",
  "pages": { "#/": { "title": "Start" }, "#/priser": { "title": "Priser" } },
  "uses": { "3fab80933e4cbe1806e0.mp4": ["#/priser", "shared"] }
}
```

Page ids are paths or `#/routes`; `shared` means site-wide parts such as the header; a site may
define others in `pages` (the homepage uses `script`: referenced, but no page shows it). The
schema is `MediaUsageIndex` in [`usage.ts`](packages/worker/src/usage.ts); the homepage's
generator is `cloudflare/build/media-usage.mjs` in `Yolean/homepage`.

With it, the API returns `uses` on each file and the build it came from, the view shows a
file's known uses, and `DELETE` (`rm`) is refused while the deployed site uses the file, or
when the index cannot be read, unless forced. It knows only the deployed build: nothing is
said about files it does not mention, which a branch, a preview or another site may still
use. Read at most once a minute. Configure in the admin Worker's environment:

```jsonc
"services": [{ "binding": "USAGE", "service": "<the site's Worker>" }],
"vars": { "USAGE_PATH": "/media-usage.json" }   // the default
```

## The read-only view

The admin Worker's `/` lists the library, filterable by category and asset, with thumbnails;
`/files/{name}` shows one file: a preview, its public URL and an HTML snippet to copy, every
label, its known uses, and its asset's versions. Plain HTML, deliberately: no styles, no scripts, nothing that
changes anything (changes go through the CLI). Every value is escaped - file names and notes
are user input - and the pages' CSP allows nothing but images and video from the public
media origin. Same Access login as the API.

## The command line

`media-library` runs `cloudflared` (Cloudflare's CLI) to sign the person in through Access -
a browser window, once per session lifetime - and sends their token with every call. On macOS
it downloads a pinned `cloudflared` into `~/.cache/yolean-media-library/` and checks both
sha256s Cloudflare publishes: the archive's (GitHub's asset digest) and the binary's (the
release notes hash the binary inside the `.tgz`, not the `.tgz`). Elsewhere it uses
`cloudflared` from `PATH`.

```
media-library ls [--category <c>] [--asset <id>] [--json]    newest first, with labels and who uploaded
media-library upload <file> [labels] [--alias <alias>] [--no-filename] [--json]   prints the public URL
media-library label <name> [labels]                           "" removes a label
media-library info <name> [--json]
media-library alias <name> <alias> [--note <text>]   a readable, permanent address; prints its URL
media-library aliases [<name>] [--retired] [--json]
media-library alias rm <alias> [--force]          retire it: 404 for good; refused while a project file mentions it
media-library rm <name> [--force]                 refused while a project file, the deployed site or an alias uses it
media-library ui                                  the read-only view's address
media-library whoami
media-library login

labels: --alt <text> --category <c> --asset <id> --note <text>
```

## Using it in a project

1. Dependencies, pinned to a tag (no npm registry involved; the repository is public):
   ```bash
   pnpm add 'github:Yolean/media-library#v0.4.0&path:/packages/worker'
   pnpm add -D 'github:Yolean/media-library#v0.4.0&path:/packages/cli'
   ```
2. Two entry files:
   ```ts
   // public.ts
   export { default } from '@yolean/media-library-worker/public';
   // admin.ts
   export { default } from '@yolean/media-library-worker/admin';
   ```
3. A `wrangler.jsonc` shaped like [`packages/e2e/wrangler.jsonc`](packages/e2e/wrangler.jsonc):
   the project's `account_id`, bucket name and `PUBLIC_BASE_URL`; copy
   [`config.test.ts`](packages/e2e/config.test.ts) next to it.
4. A wrapper the project's people and agents run, setting the CLI's environment:
   ```bash
   #!/usr/bin/env bash
   export MEDIA_CWD="$PWD"
   cd "$(dirname "$0")/.."
   export MEDIA_ADMIN_URL=https://media-admin.<subdomain>.workers.dev
   export MEDIA_REFERENCED_BY=../index.html     # files whose references rm protects
   export MEDIA_COMMAND=bin/media               # for the usage text
   exec node_modules/.bin/media-library "$@"
   ```
5. On the account:
   ```bash
   wrangler r2 bucket create <bucket> --jurisdiction eu
   wrangler deploy -c wrangler.jsonc && wrangler deploy -c wrangler.jsonc --env admin
   ```
   Then a Zero Trust organization (Free: up to 50 users) with its login methods - Google for
   Yolean accounts, and Access's built-in **One-time PIN** for people without one (a partner's
   employee gets a code by email) - and, on the admin Worker, Settings → Domains & Routes →
   workers.dev → enable Cloudflare Access. In the application it creates: those login methods,
   and an Allow policy matching `ACCESS_ALLOW`. Put its AUD tag in `ACCESS_AUD`, the team's
   `https://<team>.cloudflareaccess.com` in `ACCESS_ISSUER`, and deploy the admin Worker again.
6. Check: `bin/media whoami` prints your email.

## Compared with R2-Explorer

[R2-Explorer](https://github.com/G4brym/R2-Explorer) is the common open-source way to put a
UI on R2 from a Worker, and we considered running it instead. Reviewed at v1.2.0 (commit
`2c09ecb`, 2026-10-12): about 3,300 lines of Worker code plus a Vue dashboard, MIT, since
2022, mostly one maintainer.

| | R2-Explorer 1.2.0 | media-library |
|---|---|---|
| Purpose | general file manager for any R2 bucket | media for one website |
| UI | its own dashboard (Vue): browse, upload, edit, share | a read-only list and file page, plain HTML without scripts; changes only through the CLI |
| Organising files | folders (key prefixes), move, copy, rename | names are content hashes and never change; `category` labels instead of folders, `asset` ids for versions with `supersedes` links |
| Access token check | `@hono/cloudflare-access` without an audience: **any** application's token from the team is accepted (the middleware logs a warning) | issuer, audience, signature, expiry; plus `ACCESS_ALLOW` |
| No login configured | API open (read-only by default) | admits nobody |
| Public access | `/share/:id` links, created by any signed-in user, optionally never expiring; share records are ordinary objects in the same bucket, so an uploader can write one | a separate Worker serving only content-addressed names, read-only |
| Which bucket | from the URL, `c.env[bucketName]`: any binding of the Worker can be addressed | one binding, `MEDIA` |
| Upload rules | any key, any content type | allowlisted types, size cap, name from content, R2 verifies sha256 |
| Serving | stored content type, `Content-Disposition: attachment` | type from extension, `nosniff`, sandboxing CSP, Range for video, immutable caching |
| Metadata | free-form custom and HTTP metadata, editable | a fixed set of labels, validated, size-checked against R2's limit |
| Where files are used | not known | known uses from the deployed site's build, and no removing a file it uses |
| Who did what | the signed-in user is known but not stored on uploads | `uploadedBy` on every object, `updatedBy` for label changes, deletions logged |
| Other features | email receive and send, multipart uploads | none |
| Code | Hono, chanfana 2, zod 3; keys as base64 decoded with `escape()` | Hono, `@hono/zod-openapi`, zod 4, jose; about 1,000 lines with the CLI and the view |

R2-Explorer is the better choice for browsing, editing and sharing arbitrary files. For a
website's media, most of its surface is something we would have to switch off or wrap, and its
Access integration would need patching. What we need from a UI is to find a file, see what it
is and copy its URL, which a read-only page does without any of that surface.

## Limits

- No undo: `rm` deletes the object (R2 has no versioning). It is refused while a file listed
  in `MEDIA_REFERENCED_BY` mentions it, the deployed site's usage index lists it, or a live
  alias serves it.
- Label changes are not protected against a simultaneous one: the write is conditional on the
  etag, but R2's etag is the body's MD5, which a label change keeps, so the later write wins.
- Listing reads at most 5,000 objects (it says when it stopped); the view and asset uploads
  list the whole library each time, which is fine at a website's scale.
- Two uploads to the same asset at the same moment can both name the same previous version
  as `supersedes`; nothing is lost, the chain just forks.
- No image resizing or format conversion; upload the sizes the page needs.
- The type is the extension the uploader gave; a file that isn't what its extension says is
  served inert and simply fails to render.
- Free plan: every file request runs the public Worker (100,000 requests a day). On a custom
  domain in a Cloudflare zone, the bucket can instead be public through R2 with Cloudflare's
  cache in front.

## Development

```bash
pnpm install
pnpm run checks    # typecheck and unit tests of every package, and the EU storage rule
pnpm run e2e       # both Workers in workerd (local R2), driven by the CLI, with a stand-in for Access
```

Node 24.21+ or 26.10+ (never 25), pnpm 12. Tests run with `node --test` on the TypeScript
sources directly.

## License

Apache License 2.0, see [LICENSE](LICENSE).
