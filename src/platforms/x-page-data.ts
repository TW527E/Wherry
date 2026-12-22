import type { XPostState } from '../types.js';
import { object } from './parse.js';

export interface PageTweet { mediaDetails: unknown[]; quoteUrl?: string; quoted?: PageQuote | null; versions: string[] }
export interface PageQuote { id: string; author: string; text: string; sensitive: boolean; mediaDetails: unknown[] }

const isId = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);
const list = (value: unknown): Array<Record<string, unknown>> => Array.isArray(value) ? value.map(object).filter(x => x !== undefined) : [];

export function isPageData(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'x.com' || url.hostname.endsWith('.x.com')) && url.pathname.includes('/graphql/');
  } catch { return false; }
}

/** Iterative walk so deeply nested GraphQL payloads cannot overflow the stack. */
function* objects(payload: unknown): Generator<Record<string, unknown>> {
  if (!payload || typeof payload !== 'object') return;
  const stack: object[] = [payload];
  while (stack.length) {
    const value = stack.pop()!;
    if (!Array.isArray(value)) yield value as Record<string, unknown>;
    for (const child of Object.values(value)) if (child && typeof child === 'object') stack.push(child);
  }
}

function quotedUrl(legacy: Record<string, unknown>): string | undefined {
  const expanded = object(legacy.quoted_status_permalink)?.expanded;
  const match = typeof expanded === 'string' ? expanded.match(/^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/) : null;
  if (match) return `https://x.com/${match[1]}/status/${match[2]}`;
  return isId(legacy.quoted_status_id_str) ? `https://x.com/i/status/${legacy.quoted_status_id_str}` : undefined;
}

function shownText(tweet: Record<string, unknown>, legacy: Record<string, unknown>): string {
  const note = object(object(object(tweet.note_tweet)?.note_tweet_results)?.result);
  const long = typeof note?.text === 'string' ? note.text : undefined;
  const entities = object(long === undefined ? legacy.entities : note?.entity_set);
  const shorts = new Map<unknown, string>();
  for (const { url, expanded_url: expanded } of list(entities?.urls)) if (typeof expanded === 'string') shorts.set(url, expanded);
  for (const { url } of [...list(object(legacy.entities)?.media), ...list(object(legacy.extended_entities)?.media)]) shorts.set(url, '');
  shorts.set(object(legacy.quoted_status_permalink)?.url, '');
  const text = long ?? (typeof legacy.full_text === 'string' ? legacy.full_text : '');
  return text.replace(/https?:\/\/t\.co\/\w+/g, s => shorts.get(s) ?? s)
    .replace(/&(amp|lt|gt);/g, (_m, n: string) => ({ amp: '&', lt: '<', gt: '>' })[n]!).trim();
}

/** Undefined when the payload does not say; null for a protected or subscriber-only post only the signed-in owner may read. */
function quotedTweet(node: Record<string, unknown>): PageQuote | null | undefined {
  const result = object(object(node.quoted_status_result)?.result);
  const tweet = object(result?.tweet) ?? result, legacy = object(tweet?.legacy);
  if (!tweet || !legacy || !isId(tweet.rest_id) || legacy.id_str !== tweet.rest_id) return;
  const user = object(object(object(tweet.core)?.user_results)?.result), profile = object(user?.legacy);
  const author = object(user?.core)?.screen_name ?? profile?.screen_name;
  if (typeof author !== 'string' || !/^\w{1,15}$/.test(author)) return;
  if (profile?.protected === true || object(user?.privacy)?.protected === true || tweet.exclusivity_info || tweet.trusted_friends_info_result) return null;
  return { id: tweet.rest_id, author, text: shownText(tweet, legacy), sensitive: legacy.possibly_sensitive === true, mediaDetails: list(object(legacy.extended_entities)?.media) };
}

export function readPageTweets(payload: unknown, tweets = new Map<string, PageTweet>()): Map<string, PageTweet> {
  for (const node of objects(payload)) {
    const legacy = object(node.legacy);
    if (!isId(node.rest_id) || !legacy || legacy.id_str !== node.rest_id) continue;
    const media = object(legacy.extended_entities)?.media;
    const edits = object(node.edit_control);
    const versions = edits?.edit_tweet_ids ?? object(edits?.edit_control_initial)?.edit_tweet_ids;
    const known = tweets.get(node.rest_id);
    const quoteUrl = quotedUrl(legacy) ?? known?.quoteUrl;
    // Once marked private it stays private: another payload may simply leave the marks out.
    const said = quotedTweet(node), quoted = said === null || known?.quoted === null ? null : said ?? known?.quoted;
    tweets.set(node.rest_id, {
      mediaDetails: Array.isArray(media) && media.length ? media : known?.mediaDetails ?? [],
      ...(quoteUrl ? { quoteUrl } : {}),
      ...(quoted !== undefined ? { quoted } : {}),
      versions: [...new Set([...known?.versions ?? [], ...Array.isArray(versions) ? versions.filter(isId) : []])],
    });
  }
  return tweets;
}

/** True only on X's explicit empty tweet_results for this tweet (no errors, not a tombstone). */
export function reportsMissing(payload: unknown, tweetId: string): boolean {
  if (object(payload)?.errors !== undefined) return false;
  for (const node of objects(payload)) {
    if (node.entryId !== `tweet-${tweetId}`) continue;
    const results = object(object(object(node.content)?.itemContent)?.tweet_results);
    return results !== undefined && Object.keys(results).length === 0;
  }
  return false;
}

export function liveState(tweetId: string, tweet: PageTweet): XPostState {
  const latestId = tweet.versions.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a), tweetId);
  return latestId === tweetId ? { state: 'live' } : { state: 'edited', latestId };
}
