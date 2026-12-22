import type { XPostState } from '../types.js';
import { object } from './parse.js';

/**
 * X's web app fills its pages from its own GraphQL responses, and those describe each tweet far better
 * than the rendered DOM: downloadable MP4 renditions (the player itself only exposes a `blob:` stream),
 * the whole media list in order, which tweet a quote card shows, and every version of an edited post.
 * The collector only reads the responses its signed-in page receives anyway. Operation names and hashes
 * change with X's releases, so tweets are recognised by shape and never by operation.
 */
export interface PageTweet {
  /** Media entries as X lists them, in display order; read by `pickMedia` / `embedAttachments`. */
  mediaDetails: unknown[];
  /** The tweet this one quotes, as an x.com URL. */
  quoteUrl?: string;
  /** Every version's id when the post was edited, this one included. */
  versions: string[];
}

const isId = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);

/** Whether a response the page received is GraphQL data worth reading. */
export function isPageData(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname === 'x.com' || url.hostname.endsWith('.x.com')) && url.pathname.includes('/graphql/');
  } catch { return false; }
}

/** Visit every object in a JSON payload. Iterative, so a deeply nested payload cannot exhaust the stack. */
function* objects(payload: unknown): Generator<Record<string, unknown>> {
  const queue: unknown[] = [payload];
  while (queue.length) {
    const value = queue.pop();
    if (!value || typeof value !== 'object') continue;
    if (!Array.isArray(value)) yield value as Record<string, unknown>;
    for (const child of Object.values(value)) queue.push(child);
  }
}

function quotedUrl(legacy: Record<string, unknown>): string | undefined {
  const expanded = object(legacy.quoted_status_permalink)?.expanded;
  const match = typeof expanded === 'string' ? expanded.match(/^https:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/([A-Za-z0-9_]{1,15})\/status\/(\d+)/) : null;
  if (match) return `https://x.com/${match[1]}/status/${match[2]}`;
  // X resolves /i/status/<id> to the post whoever wrote it, so the id alone still makes a working link.
  return isId(legacy.quoted_status_id_str) ? `https://x.com/i/status/${legacy.quoted_status_id_str}` : undefined;
}

/**
 * Add every tweet a GraphQL payload describes, quoted ones included, to `tweets` by id. The same tweet
 * can appear again in a trimmed form (as somebody's quote), so a poorer copy never erases what is known.
 */
export function readPageTweets(payload: unknown, tweets = new Map<string, PageTweet>()): Map<string, PageTweet> {
  for (const node of objects(payload)) {
    const legacy = object(node.legacy);
    // Users carry rest_id and legacy too; only a tweet's legacy repeats its own id.
    if (!isId(node.rest_id) || !legacy || legacy.id_str !== node.rest_id) continue;
    const media = object(legacy.extended_entities)?.media;
    const edits = object(node.edit_control);
    // An edited post's newer versions nest the shared list one level down.
    const versions = edits?.edit_tweet_ids ?? object(edits?.edit_control_initial)?.edit_tweet_ids;
    const known = tweets.get(node.rest_id);
    const quoteUrl = quotedUrl(legacy) ?? known?.quoteUrl;
    tweets.set(node.rest_id, {
      mediaDetails: Array.isArray(media) && media.length ? media : known?.mediaDetails ?? [],
      ...(quoteUrl ? { quoteUrl } : {}),
      versions: Array.isArray(versions) ? versions.filter(isId) : known?.versions ?? [],
    });
  }
  return tweets;
}

/**
 * Whether a status page's data says this post does not exist: X still returns the post's own entry, with
 * nothing in it. A tombstone or "unavailable" result is NOT gone (a live restricted post has one), and
 * neither is a response that reports errors, since a failing backend leaves the same hole. Removing
 * copies hangs on this, so anything short of that exact answer is no.
 */
export function reportsMissing(payload: unknown, tweetId: string): boolean {
  if (object(payload)?.errors !== undefined) return false;
  for (const node of objects(payload)) {
    if (node.entryId !== `tweet-${tweetId}`) continue;
    const results = object(object(object(node.content)?.itemContent)?.tweet_results);
    return results !== undefined && Object.keys(results).length === 0;
  }
  return false;
}

/**
 * An edit on X makes a new tweet and leaves the old one readable, listing every version's id; a post
 * with a newer version is 'edited' (superseded).
 */
export function liveState(tweetId: string, tweet: PageTweet): XPostState {
  // Tweet ids are time-ordered snowflakes, so the largest id is the newest version.
  const latestId = tweet.versions.reduce((a, b) => (BigInt(b) > BigInt(a) ? b : a), tweetId);
  return latestId === tweetId ? { state: 'live' } : { state: 'edited', latestId };
}
