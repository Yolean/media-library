// One line per request to the public Worker, for counting how often each address is fetched:
// per alias (an email, a campaign), per file across all its addresses, per host. Written with
// console.log as an object, so Workers Logs indexes its fields (observability in wrangler.jsonc)
// and Workers Logpush, where a project sets it up, carries it as it is.
//
// Deliberately coarse. No IP address, no full User-Agent and no Referer path: a class of
// client, the referring host and the country Cloudflare reports are enough to count, and
// nothing in it tells one recipient from another. An address is per email or campaign, never
// per person; a per-recipient address would make it a tracking pixel.
//
// What the numbers mean for email: Gmail and Yahoo fetch through their own proxies and cache
// (more so with immutable caching), Apple Mail Privacy Protection fetches every image when the
// message arrives, and many Outlook installations don't load images at all. A count is how
// often an address was fetched, not how many people opened a message.

export type Agent = 'gmail-proxy' | 'yahoo-proxy' | 'outlook' | 'automated' | 'browser' | 'other' | 'none';

/** A class of client from the User-Agent; only the class is logged */
export function agentClass(userAgent: string | null): Agent {
  const ua = userAgent ?? '';
  if (!ua) return 'none';
  if (/GoogleImageProxy/i.test(ua)) return 'gmail-proxy';
  if (/YahooMailProxy/i.test(ua)) return 'yahoo-proxy';
  if (/Microsoft Office|MSOffice|ms-office|Outlook/i.test(ua)) return 'outlook';
  if (/bot\b|bot\/|crawler|spider|preview|facebookexternalhit|curl\/|wget\/|python|node-fetch|undici|^node$|go-http-client|okhttp|java\//i.test(ua)) return 'automated';
  if (/^Mozilla\//.test(ua)) return 'browser';
  return 'other';
}

/** The referring host only: which site or webmail, never which page or message */
export function refererHost(referer: string | null): string | undefined {
  if (!referer) return undefined;
  try {
    return new URL(referer).host || undefined;
  } catch {
    return undefined;
  }
}

export interface RequestRecord {
  msg: 'media request';
  method: string;
  host: string;
  /** The path as requested, without the query: a file name, an alias, or anything else (404) */
  path: string;
  /** The alias requested, when the path is one, whether or not it resolved */
  alias?: string;
  /** The file served; absent when nothing was */
  name?: string;
  status: number;
  /** Bytes in the response body, as Content-Length says */
  bytes: number;
  range: boolean;
  country?: string;
  referer?: string;
  agent: Agent;
}

export function requestRecord(req: Request, res: Response, served: { alias?: string; name?: string }): RequestRecord {
  const url = new URL(req.url);
  const country = (req as Request & { cf?: { country?: unknown } }).cf?.country;
  return {
    msg: 'media request',
    method: req.method,
    host: url.host,
    path: url.pathname,
    ...(served.alias ? { alias: served.alias } : {}),
    ...(served.name ? { name: served.name } : {}),
    status: res.status,
    bytes: req.method === 'HEAD' ? 0 : Number(res.headers.get('content-length') ?? 0),
    range: req.headers.has('range'),
    ...(typeof country === 'string' ? { country } : {}),
    ...(refererHost(req.headers.get('referer')) ? { referer: refererHost(req.headers.get('referer')) } : {}),
    agent: agentClass(req.headers.get('user-agent')),
  };
}
