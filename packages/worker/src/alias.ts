// Aliases: readable, permanent addresses for a library file, such as
// https://media.yolean.com/a/mejl/2026-12-julhalsning/tavlan.jpg for 3fab80933e4cbe1806e0.jpg.
// Every alias is under /a/ (ALIAS_PATH), and the alias is what follows it; file names stay at
// the root. One prefix keeps aliases apart from files and from anything the public Worker may
// serve later, and makes them easy to tell apart in logs and in cache or firewall rules.
// Any number of aliases may point to one file, so each email, campaign or partner can get its
// own address, and the request log (public.ts) can tell them apart, while the bytes are
// stored once.
//
// An alias is written once and never points anywhere else: the public Worker serves it with
// the same immutable caching as the file, and an email sent with it shows the same image for
// as long as the file exists. Retiring one makes it answer 404 and keeps its record, so the
// address can never be given to another file either. Each alias is an empty object under
// alias/ in the same bucket, its target and who made it in customMetadata: R2 refuses a second
// write to the key (If-None-Match: *), so two people can't claim one address at once.
import { z } from '@hono/zod-openapi';
import { NAME, TYPE_BY_EXT, TYPES } from './media.ts';

/** Where aliases are stored in the bucket */
export const ALIAS_PREFIX = 'alias/';
/** Where the public Worker serves them: https://<media origin>/a/<alias> */
export const ALIAS_PATH = 'a/';
export const MAX_ALIAS_LENGTH = 200;

/** Lowercase words and dashes, up to six levels separated by /, ending in an allowed extension */
const ALIAS = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*\/){0,5}[a-z0-9]+(?:-[a-z0-9]+)*\.([a-z0-9]{2,5})$/;

/** The extension of a file name or alias */
export const extOf = (path: string) => path.slice(path.lastIndexOf('.') + 1);

/**
 * A well-formed alias: never a file name, so the two can't be confused, and never starting with
 * a/ itself, which would be /a/a/… and almost certainly meant as the address
 */
export const isAlias = (path: string) =>
  path.length <= MAX_ALIAS_LENGTH && ALIAS.test(path) && !NAME.test(path) && !path.startsWith(ALIAS_PATH) && extOf(path) in TYPE_BY_EXT;

export const AliasPath = z.string().max(MAX_ALIAS_LENGTH).refine(isAlias, {
  message: `lowercase letters, digits and dashes, / between up to six levels, ending in one of .${Object.values(TYPES).join(', .')}; `
    + 'not a file name, and without the a/ it is served under',
}).describe('The address after /a/ on the media origin; it ends in the file\'s extension').openapi({ example: 'mejl/2026-12-julhalsning/tavlan.jpg' });

export const AliasNote = z.string().max(300).describe('What the address is for: the email, campaign or partner');

export const AliasItem = z.object({
  alias: AliasPath,
  url: z.string().url().describe('The public address'),
  target: z.string().describe('The file it serves'),
  targetUrl: z.string().url(),
  note: z.string().describe('Empty if none'),
  createdBy: z.string().describe('Email of the person who made it, from their Access login'),
  createdAt: z.string().datetime(),
  retiredBy: z.string().describe('Who retired it; empty while it serves its file'),
  retiredAt: z.string().describe('When it was retired; empty while it serves its file'),
}).openapi('Alias');
export type AliasItem = z.infer<typeof AliasItem>;

const base = (publicBaseUrl: string) => publicBaseUrl.replace(/\/$/, '');

export function aliasOf(object: R2Object, publicBaseUrl: string): AliasItem {
  const meta = object.customMetadata ?? {};
  const alias = object.key.slice(ALIAS_PREFIX.length);
  return {
    alias,
    url: `${base(publicBaseUrl)}/${ALIAS_PATH}${alias}`,
    target: meta.target ?? '',
    targetUrl: `${base(publicBaseUrl)}/${meta.target ?? ''}`,
    note: meta.note ?? '',
    createdBy: meta.createdBy ?? '',
    createdAt: meta.createdAt ?? object.uploaded.toISOString(),
    retiredBy: meta.retiredBy ?? '',
    retiredAt: meta.retiredAt ?? '',
  };
}

/** The file an alias serves, or null if there is no such alias, it is retired, or it is malformed */
export async function resolveAlias(bucket: R2Bucket, alias: string): Promise<string | null> {
  const object = await bucket.head(ALIAS_PREFIX + alias);
  const target = object?.customMetadata?.target;
  if (!object || object.customMetadata?.retiredAt || !target || !NAME.test(target) || extOf(target) !== extOf(alias)) return null;
  return target;
}

/** Every alias, newest first; one list call per thousand */
export async function listAliases(bucket: R2Bucket, publicBaseUrl: string): Promise<AliasItem[]> {
  const out: AliasItem[] = [];
  let cursor: string | undefined;
  do {
    const page = await bucket.list({ prefix: ALIAS_PREFIX, cursor, limit: 1000, include: ['customMetadata'] });
    out.push(...page.objects.map((o) => aliasOf(o, publicBaseUrl)));
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return out.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.alias.localeCompare(b.alias));
}

/** The aliases that serve each file: live ones only */
export function liveAliasesByTarget(aliases: AliasItem[]): Map<string, AliasItem[]> {
  const out = new Map<string, AliasItem[]>();
  for (const a of aliases) if (!a.retiredAt) out.set(a.target, [...(out.get(a.target) ?? []), a]);
  return out;
}
