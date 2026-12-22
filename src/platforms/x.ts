import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import { load } from 'cheerio';
import type { AnyNode } from 'domhandler';
import type { AppConfig } from '../config.js';
import { mapMentionText, type MentionText } from '../mentions.js';
import type { Attachment, Collector, PollSnapshot, SourcePost, SourceSnapshot, TextMention, Transport, XPostState } from '../types.js';
import { parseXPoll, X_POLL_SELECTOR } from './x-poll.js';
import { isVideoPoster } from '../text.js';
import { object, positiveInteger } from './parse.js';
import { isPageData, liveState, readPageTweets, reportsMissing, type PageTweet } from './x-page-data.js';
import { resolveBrowserPlan, verifyBrowserPlan } from './browser.js';
import { buildSessionFile, type SessionFile, type StorageState } from './session.js';

function launchOptionsFor(config: AppConfig['x'], headless: boolean): Parameters<typeof chromium.launchPersistentContext>[1] {
  const plan = resolveBrowserPlan({ choice: config.browser, executablePath: config.executablePath });
  verifyBrowserPlan(plan);
  // X and Google refuse logins from browsers that advertise automation. Playwright adds
  // --enable-automation (which sets navigator.webdriver=true) by default; drop it and the
  // AutomationControlled blink feature so the interactive login is not flagged as a bot.
  const args = ['--disable-blink-features=AutomationControlled'];
  // Chromium's sandbox cannot start as root on Linux; config decides (off for root, on otherwise).
  if (!config.sandbox) args.push('--no-sandbox');
  const options: Parameters<typeof chromium.launchPersistentContext>[1] = {
    headless, serviceWorkers: 'block', viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'],
    args,
    chromiumSandbox: config.sandbox,
  };
  if (plan.executablePath) options.executablePath = plan.executablePath;
  else if (plan.channel) options.channel = plan.channel;
  return options;
}

/** A parsed timeline tweet: a SourcePost whose timestamp may still be missing. */
export type TweetFacts = Omit<SourcePost, 'createdAt'> & { createdAt?: string };

const statusPath = /^\/(?:[^/]+)\/status\/(\d+)/;
// t.co is X's link shortener. In the DOM the anchor href is the short link and the visible text
// is a TRUNCATED (…) copy of the real URL, so a truncated link leaks a t.co short link downstream.
// These match the short-link forms so they can be expanded to the real destination via redirects.
const shortLinkPattern = /https?:\/\/t\.co\/[A-Za-z0-9]+/gi;
const isShortLinkHost = (hostname: string): boolean => {
  const host = hostname.toLowerCase();
  return host === 't.co' || host.endsWith('.t.co');
};
/**
 * X renders a warning in place of media it considers sensitive. The flag itself lives in the GraphQL
 * payload (`possibly_sensitive` / `tweet_interstitial`), not in a queryable data-testid, and this
 * collector only reads the rendered page — so the user-visible wording is matched, covering the
 * English and Traditional Chinese interfaces (the same approach the other UI states here use).
 *
 * The caller passes the post's UI text with the tweet body REMOVED, so a post that merely writes about
 * sensitive content is not itself treated as flagged.
 */
export function hasSensitiveWarning(chromeText: string): boolean {
  return /(?:may contain|includes?|含有|可能包含|包含)[^。\n]{0,40}(?:sensitive|敏感)/i.test(chromeText)
    || /(?:sensitive content|sensitive material|敏感內容|敏感媒材)/i.test(chromeText);
}
const allowedHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'twimg.com', 'pbs.twimg.com', 'video.twimg.com']);

/**
 * A video tweet's own attachments, in display order, from X's own data about it, so a
 * post that mixes photos and videos keeps every one of them in place. Pure, so the choice is tested
 * without a network. Returns undefined when the payload lists no video at all; anything it cannot read
 * comes back as an `unknown` attachment, which holds the post rather than dropping that item.
 *
 * An animated GIF is an MP4 on X too (one rendition at bitrate 0, no duration) and comes back marked
 * `animated`, so publishers can present it as a looping GIF rather than an ordinary clip. The rendition
 * picked is the highest bitrate whose estimated bytes still fit the download budget — X offers up to 4K
 * (hundreds of MB) while the pipeline re-encodes to a 1280 long edge regardless, so taking the largest
 * would spend the whole budget to produce the same output.
 */
export function pickMedia(payload: unknown, maxDownloadBytes: number): Attachment[] | undefined {
  const details = object(payload)?.mediaDetails;
  if (!Array.isArray(details)) return undefined;
  if (!details.map(object).some(entry => entry?.type === 'video' || entry?.type === 'animated_gif')) return undefined;
  return embedAttachments(payload, maxDownloadBytes);
}

/**
 * Every attachment X's data lists, photos included, whether or not there is a video. Used
 * when the page rendered fewer photos than the post links: a photo-only post needs this as much as a
 * video one, and needs it with video sync off too. Undefined when the payload lists no media.
 */
export function embedAttachments(payload: unknown, maxDownloadBytes: number): Attachment[] | undefined {
  const details = object(payload)?.mediaDetails;
  if (!Array.isArray(details) || !details.length) return undefined;
  const entries = details.map(object);
  return entries.map((entry): Attachment => {
    const alt = typeof entry?.ext_alt_text === 'string' ? entry.ext_alt_text : '';
    const url = entry?.type === 'photo' ? fullSizeImageUrl(typeof entry.media_url_https === 'string' ? entry.media_url_https : undefined) : undefined;
    if (url) return { kind: 'image', url, alt };
    return entry?.type === 'video' || entry?.type === 'animated_gif' ? { kind: 'video', alt, ...videoSource(entry, maxDownloadBytes) } : { kind: 'unknown', alt: '' };
  });
}

function videoSource(media: Record<string, unknown>, maxDownloadBytes: number): Pick<Attachment, 'url' | 'durationSeconds' | 'width' | 'height' | 'animated'> {
  const geometry = object(media.original_info);
  const info = object(media.video_info);
  const millis = info?.duration_millis;
  const source = {
    animated: media.type === 'animated_gif',
    ...(positiveInteger(geometry?.width) ? { width: geometry.width } : {}),
    ...(positiveInteger(geometry?.height) ? { height: geometry.height } : {}),
    // Rounded up: a clip a fraction over the ceiling must not round down under it.
    ...(typeof millis === 'number' && Number.isFinite(millis) && millis > 0 ? { durationSeconds: Math.ceil(millis / 1000) } : {}),
  };
  if (!Array.isArray(info?.variants)) return source;
  const renditions = info.variants.map(object).flatMap(variant => {
    const url = variant?.content_type === 'video/mp4' ? validMediaUrl(typeof variant.url === 'string' ? variant.url : undefined) : undefined;
    const bitrate = variant?.bitrate;
    return url && typeof bitrate === 'number' && Number.isInteger(bitrate) && bitrate >= 0 ? [{ url, bitrate }] : [];
  }).sort((a, b) => a.bitrate - b.bitrate);
  if (!renditions.length) return source;
  // bitrate is bits per second, so bytes ≈ bitrate / 8 × seconds. With no duration there is no estimate,
  // so fall back to the smallest rendition instead of guessing something past the download cap.
  const affordable = renditions.findLast(r => source.durationSeconds !== undefined && (r.bitrate / 8) * source.durationSeconds <= maxDownloadBytes);
  return { ...source, url: (affordable ?? renditions[0]!).url };
}

/**
 * Hosts the X web app must reach to boot and render. Besides x.com itself, the SPA loads its
 * JS/CSS bundles from *.twimg.com (abs.twimg.com, abs-0.twimg.com) and images from pbs/video.
 * If these are blocked the timeline never renders and the page yields zero tweet elements.
 */
function isAllowedXHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return allowedHosts.has(host) || host.endsWith('.x.com') || host.endsWith('.twimg.com') || host.endsWith('.twitter.com');
}

function validMediaUrl(value: string | undefined): string | undefined {
  if (!value) return;
  try { const url = new URL(value); if (url.protocol !== 'https:' || !allowedHosts.has(url.hostname.toLowerCase())) return; return url.href; } catch { return; }
}

/**
 * The <img> in a timeline card points at a downscaled render — pbs.twimg.com serves a size via
 * the `name` query param (name=small / 360x360 / medium), which is why synced photos looked
 * blurry. Rewrite a photo URL to request the original pixels (name=orig); the media pipeline
 * downsizes afterwards to fit each destination, so we start from the sharpest source available.
 * Only pbs.twimg.com photo URLs are rewritten; anything else is returned unchanged.
 */
export function fullSizeImageUrl(value: string | undefined): string | undefined {
  const valid = validMediaUrl(value);
  if (!valid) return valid;
  try {
    const url = new URL(valid);
    const host = url.hostname.toLowerCase();
    if (host !== 'pbs.twimg.com' && !host.endsWith('.pbs.twimg.com')) return valid;
    if (!/^\/media\//.test(url.pathname)) return valid;
    // Keep the encoded format (jpg/png/webp) if present; only force the size to the original.
    url.searchParams.set('name', 'orig');
    return url.href;
  } catch { return valid; }
}

export function parseTweetFacts(input: {
  id: string; url?: string; authorId: string; createdAt?: string; text?: string; labels?: string[]; mentions?: TextMention[];
  statusLinks?: string[]; replyingTo?: string; attachments?: Attachment[]; repost?: boolean; quoteUrl?: string;
  poll?: boolean;
  pollData?: PollSnapshot;
  // The author's name row shows X's lock icon: the account is protected, so the post is not public.
  protectedAccount?: boolean;
  // The author's own tweet shown directly above this one in a grouped self-thread, detected from the
  // timeline's visual reply connector (see hasReplyConnectorBelow). When set, this post is a known
  // self-reply to that tweet — the strongest signal available, because the Posts timeline omits the
  // "Replying to" header and never embeds the parent status link for in-context continuations.
  threadParentId?: string;
  threadParentAuthor?: string;
  // Some of the post's photos never rendered, so its attachment list is short.
  mediaIncomplete?: boolean;
}, ownerHandle: string): TweetFacts {
  const ownUrl = input.url;
  // Any link into the quoted tweet (its permalink, its /photo/1) belongs to the quote, not a reply parent.
  let quoteId: string | undefined;
  try { quoteId = input.quoteUrl ? new URL(input.quoteUrl, 'https://x.com').pathname.match(statusPath)?.[1] : undefined; } catch { /* no quote */ }
  const parentLink = (input.statusLinks || []).map(value => {
    try { const url = new URL(value, 'https://x.com'); const match = url.pathname.match(statusPath); return match && match[1] !== input.id && match[1] !== quoteId ? { url: url.href, id: match[1] } : undefined; } catch { return undefined; }
  }).find(Boolean);
  const replying = input.replyingTo?.match(/@([A-Za-z0-9_]{1,15})/);
  const isReply = Boolean(input.threadParentId || replying || parentLink);
  // A reply is only trustworthy when the parent is actually known: the visual thread connector gives
  // us the parent id outright, and a parsed parent status link does too; a bare "Replying to" without
  // either does not. A post with no reply markers is a known root even without its own status link.
  const relationKnown = !isReply || Boolean(input.threadParentId) || Boolean(parentLink);
  return {
    platform: 'x',
    visibility: input.protectedAccount ? 'restricted' : 'public',
    id: input.id,
    url: ownUrl,
    authorId: input.authorId || ownerHandle,
    createdAt: input.createdAt,
    text: input.text || '',
    ...(input.mentions ? { mentions: input.mentions } : {}),
    replyToId: input.threadParentId ?? (isReply ? parentLink?.id : null),
    replyToAuthorId: input.threadParentId ? (input.threadParentAuthor ?? input.authorId ?? ownerHandle) : (isReply ? replying?.[1] ?? null : null),
    relationKnown,
    repost: input.repost ?? false,
    quoteUrl: validMediaUrl(input.quoteUrl),
    poll: input.poll === true || input.pollData !== undefined,
    ...(input.pollData ? { pollData: input.pollData } : {}),
    attachments: (input.attachments || []).map(a => ({ ...a, url: validMediaUrl(a.url) })),
    sensitive: Boolean(input.labels?.length),
    metadataComplete: Boolean(input.id && input.authorId && input.createdAt && relationKnown && !input.mediaIncomplete),
  };
}

/** Only a matching profile anchor inside tweetText proves a mention; its text alone does not. */
export function parseTweetText(html: string): MentionText {
  const $ = load(html, {}, false);
  $('[hidden], [aria-hidden="true"], script, style, [data-testid="quoteTweet"], article').remove();
  let text = '';
  const mentions: TextMention[] = [];
  const walk = (nodes: AnyNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') { text += node.data; continue; }
      if (node.type !== 'tag') continue;
      if (node.name === 'br') { text += '\n'; continue; }
      if (node.name === 'img') { text += node.attribs.alt || ''; continue; }
      if (node.name === 'a') {
        const shown = $(node).text();
        let url: URL | undefined;
        try { url = new URL(node.attribs.href || '', 'https://x.com'); } catch { /* Keep malformed links as text. */ }
        const handle = shown.match(/^@([A-Za-z0-9_]{1,15})$/)?.[1];
        const profile = url?.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1];
        if (handle && profile?.toLowerCase() === handle.toLowerCase() && url
          && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.port && !url.search && !url.hash
          && ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) {
          const start = text.length;
          text += shown;
          mentions.push({ handle, start, end: text.length });
        } else {
          text += url && ['http:', 'https:'].includes(url.protocol) && shown.includes('…') ? url.href : shown;
        }
        continue;
      }
      walk(node.children);
    }
  };
  walk($.root().contents().toArray());
  return { text, mentions };
}

/**
 * This article's own tweet body (never a quoted tweet's) as HTML, and whether X cut it short behind
 * "Show more" — which the timeline and thread pages do to every X Premium long post.
 */
function readTweetText(article: Locator): Promise<{ html: string; truncated: boolean }> {
  return article.evaluate((node: Element) => {
    const own = (element: Element): boolean => element.closest('article') === node && !element.closest('[data-testid="quoteTweet"]');
    const body = Array.from(node.querySelectorAll('[data-testid="tweetText"]')).find(own);
    const truncated = Array.from(node.querySelectorAll('[data-testid="tweet-text-show-more-link"]')).some(own);
    return { html: body?.innerHTML || '', truncated };
  }).catch(() => ({ html: '', truncated: false }));
}

/** The tweet id and author handle from an article's own timestamp permalink. */
async function articleIdentity(article: Locator): Promise<{ id?: string; author: string }> {
  const permalink = await article.locator('a:has(time)').first().getAttribute('href').catch(() => null);
  const path = permalink ? new URL(permalink, 'https://x.com').pathname : '';
  return { id: path.match(statusPath)?.[1], author: path.split('/')[1] || '' };
}

/**
 * X renders progressively after domcontentloaded, so wait until the article count has plateaued (or
 * `ticks` × 500ms pass) before trusting the render. Returns the last count seen.
 */
async function settledArticleCount(page: Page, ticks: number, signal?: AbortSignal): Promise<number> {
  let settled = 0; let lastCount = -1;
  for (let i = 0; i < ticks && !signal?.aborted; i++) {
    const count = await page.locator('article[data-testid="tweet"]').count().catch(() => 0);
    if (count === lastCount) settled++; else { settled = 0; lastCount = count; }
    if (lastCount >= 1 && settled >= 3) break;
    await page.waitForTimeout(500);
  }
  return lastCount;
}

/** Keep the headless browser on X's own hosts and read-only methods. */
async function guardRoutes(page: Page): Promise<void> {
  await page.route('**/*', async route => {
    const request = route.request(); const url = new URL(request.url());
    if (['http:', 'https:'].includes(url.protocol) && isAllowedXHost(url.hostname) && ['GET', 'HEAD'].includes(request.method())) await route.continue();
    else await route.abort();
  });
}

/**
 * Whether the session reads the configured profile. Decided solely by the logged-in account switcher:
 * behind a login/verification wall that control never appears.
 */
async function sessionAuthenticated(page: Page, handle: string): Promise<SessionCheck> {
  await page.goto(`https://x.com/${encodeURIComponent(handle)}/with_replies`, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
  const switcher = page.locator('[data-testid="SideNav_AccountSwitcher_Button"]');
  const authenticated = await switcher.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
  if (!authenticated) return { authenticated };
  // The switcher names the signed-in account. A session for a different account would read the profile
  // as a stranger, so it does not count — but a switcher that shows no @handle at all is not held against it.
  const account = (await switcher.innerText({ timeout: 5_000 }).catch(() => '')).match(/@([A-Za-z0-9_]{1,15})\b/)?.[1];
  return account && account.toLowerCase() !== handle.toLowerCase() ? { authenticated: false, account } : { authenticated: true };
}

/** Whether a session reads the configured profile; `account` names a different signed-in account. */
export interface SessionCheck { authenticated: boolean; account?: string }

export class XCollector implements Collector {
  readonly platform = 'x' as const;
  private context?: BrowserContext;
  private page?: Page;
  // Resolved t.co → real URL, kept for the collector's lifetime: the same short link appears across
  // many tweets (and re-appears every scan), so resolve each destination at most once.
  private readonly shortLinks = new Map<string, string | null>();
  // Tweets described by the GraphQL data the page received during this scan, by id.
  private tweets = new Map<string, PageTweet>();
  // Response bodies still being read; a lookup waits for them, since the DOM can render first.
  private readonly reading = new Set<Promise<void>>();
  // Tweets the timeline data did not describe, read from their own status page (null = not there
  // either). Kept for the collector's lifetime so a tweet re-read on every scan opens at most one page.
  private readonly opened = new Map<string, PageTweet | null>();
  // Things this scan could not read but that do not stop a post; reported with the snapshot.
  private notes: string[] = [];
  // A long post's full body HTML, per tweet id, read once from its own status page.
  private readonly fullTexts = new Map<string, string>();
  constructor(
    private readonly config: AppConfig['x'],
    private readonly transport?: Transport,
    // Video lookup only happens when video sync is actually on: with it off the post is held as
    // `video_sync_disabled` regardless, so the request would buy nothing.
    private readonly media?: { video: boolean; maxDownloadBytes: number },
  ) {}

  /** Keep every tweet the page's own data describes, for the lookups below. */
  private watch(page: Page): void {
    page.on('response', response => {
      if (!isPageData(response.url())) return;
      const read: Promise<void> = response.json()
        .then(payload => { readPageTweets(payload, this.tweets); })
        .catch(() => undefined)   // not JSON, or the page navigated away first
        .finally(() => { this.reading.delete(read); });
      this.reading.add(read);
    });
  }

  /**
   * What X's own data says about a tweet on the page being read: the timeline data first, then the
   * tweet's status page. Every failure is undefined, which leaves a video without a url and its post held.
   */
  private async pageTweet(tweetId: string, signal?: AbortSignal): Promise<PageTweet | undefined> {
    await Promise.all(this.reading);
    const known = this.tweets.get(tweetId) ?? this.opened.get(tweetId);
    if (known !== undefined) return known ?? undefined;
    if (signal?.aborted) return undefined;
    const status = await this.readStatus(tweetId);
    // A read cut short by shutdown is not a real "nothing here"; leave it open so the next run retries.
    if (!signal?.aborted) this.opened.set(tweetId, status?.tweet ?? null);
    return status?.tweet;
  }

  /**
   * Open one post's status page in a separate tab, so the timeline keeps its place, and wait for X's
   * data about it. `tweet` is absent when X answers that the post does not exist; the whole result is
   * undefined when it gives no clear answer (network, rate limit, signed out, restricted post).
   */
  private async readStatus(tweetId: string): Promise<{ tweet?: PageTweet } | undefined> {
    let page: Page | undefined;
    try {
      page = await (await this.browserPage()).context().newPage();
      await guardRoutes(page);
      const tab = page;
      const answer = new Promise<{ tweet?: PageTweet }>(resolve => {
        tab.on('response', response => {
          if (!isPageData(response.url())) return;
          response.json().then(payload => {
            const tweet = readPageTweets(payload).get(tweetId);
            if (tweet) resolve({ tweet });
            else if (reportsMissing(payload, tweetId)) resolve({});
          }).catch(() => undefined);
        });
      });
      await page.goto(`https://x.com/${encodeURIComponent(this.config.handle)}/status/${tweetId}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      return await Promise.race([answer, page.waitForTimeout(15_000).then(() => undefined)]);
    } catch { return undefined; } finally { await page?.close().catch(() => undefined); }
  }

  /** Whether a post still exists on X, always asked afresh: an answer from an earlier scan proves nothing now. */
  async postState(tweetId: string): Promise<XPostState | undefined> {
    const status = await this.readStatus(tweetId);
    if (!status) return undefined;
    return status.tweet ? liveState(tweetId, status.tweet) : { state: 'gone' };
  }

  /** This video tweet's media with downloadable video sources, or undefined to leave the post held. */
  private async resolveMedia(tweetId: string, signal?: AbortSignal): Promise<Attachment[] | undefined> {
    if (!this.media?.video) return undefined;
    return pickMedia(await this.pageTweet(tweetId, signal), this.media.maxDownloadBytes);
  }

  /**
   * All of a post's media, photos included, regardless of the video setting: the way out for a post
   * whose page rendered fewer photos than it links. A video in the answer is still held downstream when
   * video sync is off.
   */
  private async resolveAllMedia(tweetId: string, signal?: AbortSignal): Promise<Attachment[] | undefined> {
    return embedAttachments(await this.pageTweet(tweetId, signal), this.media?.maxDownloadBytes ?? 0);
  }

  /** The tweet this one quotes, as an x.com URL. Failing to find it is reported: the post syncs without its link. */
  private async resolveQuote(tweetId: string, signal?: AbortSignal): Promise<string | undefined> {
    const url = (await this.pageTweet(tweetId, signal))?.quoteUrl;
    if (!url && !signal?.aborted) this.notes.push(`X post ${tweetId} quotes a post whose link could not be read`);
    return url;
  }

  /**
   * A long post's full body, from its own status page in a separate tab so the caller's page keeps its
   * place. The engine stores a post the first time it sees it, so a truncated read would sync the cut
   * text for good: failing to read the full text fails the scan (no checkpoint advanced) instead.
   */
  private async fullTextHtml(article: Locator, id: string): Promise<string> {
    const cached = this.fullTexts.get(id);
    if (cached !== undefined) return cached;
    const page = await article.page().context().newPage();
    try {
      await guardRoutes(page);
      await page.goto(`https://x.com/${encodeURIComponent(this.config.handle)}/status/${id}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const focal = page.locator('article[data-testid="tweet"]').filter({ has: page.locator(`a[href$="/status/${id}"] time`) }).first();
      await focal.waitFor({ timeout: 15_000 }).catch(() => undefined);
      const { html } = await readTweetText(focal);
      if (!html) throw new Error(`X long post ${id} shows "Show more" but its full text could not be read from its status page; no checkpoint advanced`);
      this.fullTexts.set(id, html);
      return html;
    } finally { await page.close().catch(() => undefined); }
  }

  /**
   * Expand every t.co short link in `text` to its real destination. X only exposes the real URL as
   * truncated display text, so the DOM leaves a bare `https://t.co/xxxx` in the text; left alone it
   * reaches every downstream platform. Each short link is resolved by reading the redirect Location
   * (without fetching the destination body), following at most a few hops in case a link chains
   * through another shortener. A link that cannot be resolved is left as-is rather than dropped.
   */
  private async resolveShortLinks(body: MentionText, signal?: AbortSignal): Promise<MentionText> {
    if (!this.transport) return body;
    const unique = new Set(body.text.match(shortLinkPattern) ?? []);
    for (const short of unique) {
      if (this.shortLinks.has(short) || signal?.aborted) continue;
      this.shortLinks.set(short, await this.expandShortLink(short, signal));
    }
    return mapMentionText(body, text => text.replace(shortLinkPattern, match => this.shortLinks.get(match) || match));
  }

  /** Follow t.co redirects (Location only, never the body) up to a few hops; null if unresolvable. */
  private async expandShortLink(short: string, signal?: AbortSignal): Promise<string | null> {
    let current = short;
    for (let hop = 0; hop < 4; hop++) {
      if (signal?.aborted) return null;
      let response;
      try {
        response = await this.transport!.request(current, { method: 'HEAD', followRedirects: false, timeoutMs: 8_000, maxBytes: 65_536 });
      } catch { return null; }
      const location = response.headers.location;
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) {
        // Reached a non-redirect: only accept it if we actually moved off the shortener.
        return current !== short ? current : null;
      }
      let next: URL;
      try { next = new URL(location, current); } catch { return null; }
      if (next.protocol !== 'https:' && next.protocol !== 'http:') return null;
      // Landed on the real destination (no longer a shortener): that is the resolved URL.
      if (!isShortLinkHost(next.hostname)) return next.href;
      current = next.href;
    }
    return null;
  }

  /**
   * True when this timeline article draws the vertical thread connector below its avatar — X's visual
   * marker that a reply is shown directly beneath it. On a profile's Posts timeline only the author's
   * own self-threads are grouped this way, so a connector-below means the very next tweet is this
   * post's self-reply. That adjacency is how a self-thread continuation is linked to its parent: the
   * Posts timeline omits the "Replying to" header and never embeds the parent's status link for these
   * in-context continuations, so without this connector every self-reply looks like a fresh root and
   * syncs to the other platforms as a separate, unthreaded post.
   */
  private async hasReplyConnectorBelow(article: Locator): Promise<boolean> {
    return article.evaluate((node: Element) => {
      const avatar = node.querySelector('[data-testid="Tweet-User-Avatar"]');
      if (!avatar) return false;
      const scope = node.closest('[data-testid="cellInnerDiv"]') ?? node;
      const ar = avatar.getBoundingClientRect();
      // The connector is a thin, childless styled <div>. Measure only leaf divs (a full-DOM
      // getBoundingClientRect sweep on X's heavy tweet markup is what made the scan crawl), and only
      // those in the avatar's column that run on below it — the marker that a reply sits beneath.
      for (const div of Array.from(scope.querySelectorAll('div'))) {
        if (div.childElementCount) continue;
        const r = div.getBoundingClientRect();
        if (r.width > 0 && r.width <= 4 && r.height >= 20
          && r.left >= ar.left - 8 && r.right <= ar.right + 8
          && r.bottom >= ar.bottom + 8) return true;
      }
      return false;
    }).catch(() => false);
  }

  /**
   * Parse one rendered tweet <article> into TweetFacts. `ctx.own`/`ctx.authorId` come from the
   * caller's permalink parse; `threadParentId`/`threadParentAuthor`, when set, link a self-thread
   * continuation to the tweet above it. Returns the facts plus the article's plain text so the
   * caller can do its own pinned/oldest bookkeeping. Shared by the timeline scan and the thread
   * expansion below so both read a tweet identically.
   */
  private async parseArticle(article: Locator, ctx: { own: string; authorId: string; threadParentId?: string; threadParentAuthor?: string }, signal?: AbortSignal): Promise<{ parsed: TweetFacts; articleText: string }> {
    const { own, authorId } = ctx;
    // A quoted tweet renders inside this article with its own <time>. Tag its card with the testid every
    // selector below already excludes, so the quote's text, media, poll and card never leak into this post.
    const quoted = await article.evaluate((node: Element, id: string) => {
      let found = false;
      for (const time of node.querySelectorAll('time')) {
        if (time.closest(`a[href*="/status/${id}"]`)) continue;
        const card = time.closest('[data-testid="quoteTweet"], div[role="link"]');
        if (card && card !== node && node.contains(card)) { card.setAttribute('data-testid', 'quoteTweet'); found = true; }
      }
      return found;
    }, own).catch(() => false);
    const links = await article.locator('a[href*="/status/"]').evaluateAll(nodes => nodes.map(node => (node as HTMLAnchorElement).href));
    // Read this tweet's own timestamp: with a quote there are two <time>s, and the strict locator used
    // to throw on both, dropping every quote tweet for lack of a createdAt.
    const time = await article.locator(`a[href*="/status/${own}"] time`).first().getAttribute('datetime').catch(() => null);
    // X truncates a link's DISPLAY text ("youtube.com/watch…") while the real destination is the
    // anchor href. Reading innerText would sync the broken truncated string, so reconstruct the
    // text from the tweetText node: use each <a>'s href for external links, keep emoji alt text,
    // and keep visible text for everything else.
    // An X Premium long post is cut at "Show more" here; its full text lives only on its status page.
    const rendered = await readTweetText(article);
    const body = parseTweetText(rendered.truncated ? await this.fullTextHtml(article, own) : rendered.html);
    const text = body.text;
    // Leave the quote card's text out: a quoted reply shows its own "Replying to @x", which must not make
    // this post a reply too (nor its "Pinned"/"Reposted by" chrome count as this post's).
    const quoteTexts = await article.locator('[data-testid="quoteTweet"]').evaluateAll(nodes => nodes.map(node => (node as HTMLElement).innerText)).catch(() => [] as string[]);
    const articleText = quoteTexts.reduce((rest, quoteText) => quoteText ? rest.replace(quoteText, '') : rest, await article.innerText().catch(() => ''));
    const replyMatch = articleText.match(/Replying to\s+(@[A-Za-z0-9_]{1,15})/i);
    // A link-preview card puts its destination only in the card, not the tweet text. Capture it
    // so a card-only tweet still carries its link downstream.
    const cardHref = await article.locator('[data-testid="card.wrapper"] a[href^="http"], a[data-testid="card.layoutLarge.media"], a[data-testid="card.layoutSmall.media"]')
      .evaluateAll(nodes => nodes.find(node => !node.closest('[data-testid="quoteTweet"]'))?.getAttribute('href') ?? null).catch(() => null);
    // A post with more than four photos shows them in a carousel that renders its tweetPhoto images only
    // once the post is on screen, while every photo's /photo/N link is already there. Reading it early
    // would sync the post with some or none of its photos, so bring it into view and wait for them; if
    // they still do not all appear, the post is held as incomplete rather than sent short.
    const photoCounts = (): Promise<{ linked: number; rendered: number }> => article.evaluate((node: Element, id: string) => {
      const own = (element: Element): boolean => !element.closest('[data-testid="quoteTweet"]');
      const linked = new Set(Array.from(node.querySelectorAll(`a[href*="/status/${id}/photo/"]`)).filter(own)
        .map(anchor => anchor.getAttribute('href')?.match(/\/photo\/(\d+)/)?.[1]).filter(Boolean)).size;
      const rendered = Array.from(node.querySelectorAll('[data-testid="tweetPhoto"] img')).filter(own).length;
      return { linked, rendered };
    }, own).catch(() => ({ linked: 0, rendered: 0 }));
    let counts = await photoCounts();
    if (counts.rendered < counts.linked) {
      await article.scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => undefined);
      for (let tries = 0; tries < 10 && counts.rendered < counts.linked && !signal?.aborted; tries++) {
        await article.page().waitForTimeout(500);
        counts = await photoCounts();
      }
    }
    // `article` is an index-based locator. Scrolling can make the virtualised timeline drop the
    // articles above it, so the same index may now point at a different tweet. Reading on would pair
    // this tweet's id and text with another tweet's photos; stop instead and let the next scan retry.
    if ((await articleIdentity(article)).id !== own) throw new Error(`X timeline changed while reading ${own}; it will be read again on the next scan`);
    const domIncomplete = counts.rendered < counts.linked;
    const pictures = await article.locator('[data-testid="tweetPhoto"] img').evaluateAll(nodes => nodes.filter(node => !node.closest('[data-testid="quoteTweet"]'))
      .map(node => ({ url: (node as HTMLImageElement).src, alt: (node as HTMLImageElement).alt || '',
        poster: node.closest('[data-testid="previewInterstitial"], [data-testid="videoPlayer"]') !== null })));
    // A video that has not started playing renders only its poster — an <img> in tweetPhoto, under
    // previewInterstitial — and no <video> at all. That poster IS the video: it is not a photo to publish,
    // and it is how a not-yet-playing (or GIF) post is known to carry a video in the first place.
    const images = pictures.filter(picture => !picture.poster && !isVideoPoster(picture.url));
    const hasVideo = images.length < pictures.length || await article.locator('[data-testid="videoPlayer"], [data-testid="previewInterstitial"], video')
      .evaluateAll(nodes => nodes.some(node => !node.closest('[data-testid="quoteTweet"]')));
    // cardPoll is the current rendered widget; preserve its entire choice list in one read so
    // percentages cannot be paired with labels from a different render. No vote/reveal action.
    const pollRead = await article.evaluate((node: Element, selector: string) => {
      const clone = node.cloneNode(true) as Element;
      clone.querySelectorAll('[data-testid="quoteTweet"], article, [data-testid="tweetText"]').forEach(element => element.remove());
      const detected = clone.querySelector(selector) !== null;
      if (!detected) return { detected: false, html: '', capturedAt: new Date().toISOString() };
      clone.querySelectorAll('script, style, svg').forEach(element => element.remove());
      for (const element of [clone, ...clone.querySelectorAll('*')]) {
        for (const attribute of [...element.attributes]) {
          if (!['role', 'data-testid', 'dir', 'aria-label', 'aria-hidden', 'aria-checked', 'aria-disabled', 'aria-posinset', 'aria-setsize', 'alt', 'hidden', 'disabled'].includes(attribute.name)) element.removeAttribute(attribute.name);
        }
      }
      return { detected: true, html: clone.outerHTML, capturedAt: new Date().toISOString() };
    }, X_POLL_SELECTOR);
    const parsedPoll = pollRead.detected ? parseXPoll(pollRead.html, pollRead.capturedAt) : undefined;
    const hasPoll = pollRead.detected;
    const pollData = parsedPoll?.pollData;
    // Read the post's UI text with the tweet body removed: the sensitive-media warning lives in the
    // media chrome, and a post that merely writes about sensitive content must not be flagged.
    const chromeText = await article.evaluate((node: Element) => {
      const clone = node.cloneNode(true) as Element;
      clone.querySelectorAll('[data-testid="tweetText"]').forEach(element => element.remove());
      return (clone as HTMLElement).innerText || '';
    }).catch(() => '');
    const sensitive = hasSensitiveWarning(chromeText);
    // A protected account's own posts are readable in its signed-in browser but are not public.
    // X marks them with a lock icon in the author's name row; such posts must never be mirrored.
    const protectedAccount = await article.locator('[data-testid="User-Name"] [data-testid="icon-lock"]')
      .evaluateAll(nodes => nodes.some(node => !node.closest('[data-testid="quoteTweet"]'))).catch(() => false);
    // Request the original pixels (name=orig) rather than the blurry timeline thumbnail.
    const shown: Attachment[] = images.map(image => ({ kind: 'image' as const, url: fullSizeImageUrl(image.url), alt: image.alt }));
    // The page has no downloadable video and no reliable order between photos and videos, so a video
    // tweet takes its whole media list from X's own page data. Without that, the page's photos plus a
    // source-less video stay held exactly as before.
    // That data is also the way out when the page did not render every linked photo: if it
    // lists them all, the post is complete and must not stay held as incomplete forever.
    const embedded = hasVideo ? await this.resolveMedia(own, signal) : domIncomplete ? await this.resolveAllMedia(own, signal) : undefined;
    const embedComplete = embedded !== undefined && embedded.filter(item => item.kind === 'image').length >= counts.linked;
    const media = hasVideo ? embedded ?? [...shown, { kind: 'video', alt: '' }] : domIncomplete && embedComplete ? embedded! : shown;
    const mediaIncomplete = domIncomplete && !embedComplete;
    // A quote links to a DIFFERENT tweet id. Compare the parsed status id, not the raw path:
    // a tweet's own sub-pages (/analytics, /likes, /retweets, /photo/1) share the same id and
    // must not be mistaken for a quoted tweet. Only a link whose status id differs is a quote.
    // The logged-in quote card is not a link at all, so ask X's page data which tweet it shows.
    const quote = links.find(value => { try { const qid = new URL(value).pathname.match(statusPath)?.[1]; return Boolean(qid) && qid !== own; } catch { return false; } })
      ?? (quoted ? await this.resolveQuote(own, signal) : undefined);
    // A card link that is not a quoted tweet and not already in the text is the tweet's only URL;
    // append it so it survives the sync. (Quote cards are handled via quoteUrl, not here.)
    let bodyText = text;
    if (cardHref && !text.includes(cardHref)) {
      try {
        // Skip the card only if it points at THIS tweet (a self sub-page); any other card is an
        // external link worth keeping. A quoted tweet is a different id and handled via quoteUrl.
        const cardId = new URL(cardHref).pathname.match(statusPath)?.[1];
        if (!cardId || cardId === own) bodyText = text ? `${text}\n${cardHref}` : cardHref;
      } catch { /* ignore malformed card href */ }
    }
    // Expand any t.co short link the DOM left in the text to its real destination before the
    // post is handed downstream, so other platforms show the real URL, not a t.co short link.
    const resolved = await this.resolveShortLinks({ text: bodyText, mentions: body.mentions }, signal);
    const parsed = parseTweetFacts({ id: own, url: `https://x.com/${this.config.handle}/status/${own}`, authorId, createdAt: time || undefined, text: resolved.text, mentions: resolved.mentions, replyingTo: replyMatch?.[1], statusLinks: links, attachments: media, repost: authorId.toLowerCase() !== this.config.handle.toLowerCase() || /reposted by/i.test(articleText), quoteUrl: quote, poll: hasPoll, pollData, labels: sensitive ? ['sensitive_media'] : undefined, threadParentId: ctx.threadParentId, threadParentAuthor: ctx.threadParentAuthor, mediaIncomplete, protectedAccount }, this.config.handle);
    return { parsed, articleText };
  }

  /**
   * Read the full self-thread from a root's status page. The Posts timeline only renders a
   * truncated preview of a self-thread (the root plus its first reply, then "Show this thread"),
   * so continuations past the first live only here. Starting at the root, take each consecutive
   * article authored by the same handle, linking it to the previous one, and stop at the first
   * tweet by anyone else (where the author's own thread ends and other people's replies begin).
   * Continuations already collected on the timeline are skipped via `seen`.
   */
  private async collectThreadTail(page: Page, rootId: string, seen: Set<string>, signal?: AbortSignal): Promise<TweetFacts[]> {
    const url = `https://x.com/${encodeURIComponent(this.config.handle)}/status/${rootId}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await settledArticleCount(page, 20, signal);
    const out: TweetFacts[] = [];
    let prevId: string | undefined; let started = false;
    for (const article of await page.locator('article[data-testid="tweet"]').all()) {
      if (signal?.aborted) break;
      const { id, author } = await articleIdentity(article);
      if (!id) continue;
      if (!started) { if (id === rootId) { started = true; prevId = rootId; } continue; }
      // The author's own thread runs as an unbroken same-author chain right after the root; the
      // first tweet by anyone else marks the reply section, where the self-thread ends.
      if (author.toLowerCase() !== this.config.handle.toLowerCase()) break;
      if (!seen.has(id)) {
        seen.add(id);
        const { parsed } = await this.parseArticle(article, { own: id, authorId: author, threadParentId: prevId, threadParentAuthor: this.config.handle }, signal);
        out.push(parsed);
      }
      prevId = id;
    }
    return out;
  }

  private async browserPage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return this.page;
    // The previous context died (Chromium crash, OOM kill, external close). A stale cached
    // reference would fail every scan forever, so clear the remnants and relaunch below.
    if (this.context || this.page) await this.close().catch(() => undefined);
    const launchOptions = launchOptionsFor(this.config, this.config.headless);
    this.context = await chromium.launchPersistentContext(this.config.profileDir, launchOptions);
    this.page = this.context.pages()[0] || await this.context.newPage();
    await guardRoutes(this.page);
    this.watch(this.page);
    return this.page;
  }

  async collect(since?: string, signal?: AbortSignal): Promise<SourceSnapshot> {
    try {
      return await this.attempt(since, signal);
    } catch (error) {
      const message = (error as { message?: string })?.message || '';
      // A deliberate shutdown abort is not a browser crash — do not relaunch, just surface it so
      // the cycle ends promptly and the checkpoint is left untouched.
      if (signal?.aborted && /aborted/i.test(message)) throw error;
      if (!/Target page, context or browser has been closed|Browser has been closed|Target closed/i.test(message)) throw error;
      // The long-lived browser died mid-scan (crash or OOM kill). Reset and retry once with a
      // fresh context so one crash costs a relaunch, not a permanently failing collector.
      await this.close().catch(() => undefined);
      const snapshot = await this.attempt(since, signal);
      snapshot.warnings.push('X browser context was closed mid-scan and had to be relaunched (Chromium crash or OOM kill?)');
      return snapshot;
    }
  }

  private async attempt(since?: string, signal?: AbortSignal): Promise<SourceSnapshot> {
    if (signal?.aborted) throw new Error('X collection aborted before start');
    const fetchedAt = new Date().toISOString();
    const page = await this.browserPage();
    this.tweets = new Map(); this.notes = [];
    // Read the main profile timeline, NOT /with_replies. Verified against the live account: the
    // main timeline reliably renders the newest top-level tweets (today's posts appeared at once),
    // while /with_replies served a stale, days-old view that never surfaced recent posts — which
    // is exactly why collection kept reporting an old `newest`. The Posts timeline also groups the
    // author's own self-threads (root + continuations); hasReplyConnectorBelow links each
    // continuation to its parent so they sync as a thread, not as separate posts.
    const url = `https://x.com/${encodeURIComponent(this.config.handle)}`;
    // The collector reuses one long-lived page. X is an SPA that does not auto-refresh, and a goto
    // to the URL it is already on can serve a stale cached timeline, so force a reload when we are
    // already there to make X refetch the current timeline every cycle.
    // Only the exact profile URL may be reloaded; thread expansion leaves this page at /status/….
    const alreadyThere = page.url() === url;
    if (alreadyThere) await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    else await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const title = await page.title(); const bodyText = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
    if (/log in|sign in|challenge|unusual activity|suspended/i.test(`${title}\n${bodyText}`)) throw new Error('X session is not authenticated or is challenged; no checkpoint advanced');
    // X is a client-side app and renders the timeline progressively after domcontentloaded.
    // Reading at the instant the FIRST article appears can catch a partial screenful — e.g. an
    // older tweet rendered before the newest one — and the watermark check below would then
    // declare the gap covered against an incomplete window, silently blind to the newest post.
    // So wait until the article count has plateaued (or ~15s cap) before trusting the render.
    const lastCount = await settledArticleCount(page, 30, signal);
    // An inline failure replaces the timeline with an error box. A healthy render shows several
    // articles, so only probe for X's error wording when almost nothing rendered — a tweet that
    // merely quotes the phrase must not fail the scan.
    if (lastCount <= 2) {
      const columnText = await page.locator('[data-testid="primaryColumn"]').innerText({ timeout: 2_000 }).catch(() => '');
      if (/something went wrong|try reloading|發生錯誤|請嘗試重新載入|無法載入/i.test(columnText)) {
        throw new Error('X timeline rendered an inline error state ("Something went wrong / Try reloading"); no checkpoint advanced');
      }
    }
    // A logged-out/stale session serves a short public preview (a few tweets, infinite scroll
    // blocked) with no login WORDS, so the regex above misses it. Require a positive signed-in
    // signal — the account switcher or compose button only render for an authenticated session —
    // otherwise we would silently treat a truncated preview as a complete, up-to-date timeline.
    const signedIn = await page.locator('[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="SideNav_NewTweet_Button"], [aria-label="Post"]').first().count().catch(() => 0);
    if (!signedIn) throw new Error('X session appears logged out (no account/compose controls rendered); re-run login or upload a fresh session. No checkpoint advanced');
    const seen = new Set<string>(); const facts: TweetFacts[] = [];
    let stableRounds = 0; let previousCount = 0;
    let oldest: string | undefined;
    let reachedWatermark = !since; // first scan (no watermark): the scroll budget is the natural bound
    // A tweet's connector state does not change within one scan, but every round re-reads the whole
    // timeline from the top, so cache the geometry probe per tweet-id and pay for it once instead of
    // once-per-round — the repeated layout sweeps were what stalled a live scan for minutes.
    const connector = new Map<string, boolean>();
    // Roots of a self-thread seen on the Posts timeline. The timeline only renders a truncated
    // preview of a self-thread (root + first reply, then "Show this thread"), so the continuations
    // past the first are collected afterwards from each root's own thread page.
    const threadRoots = new Set<string>();
    for (let round = 0; round < this.config.maxPages; round++) {
      const articles = await page.locator('article[data-testid="tweet"]').all();
      // The author's own tweet immediately above the current one in DOM order, carrying whether it
      // renders a reply connector below it. Reset each round because every round re-reads the whole
      // rendered timeline from the top, so this always reflects true visual adjacency — even when the
      // article above was parsed in an earlier round (and is skipped as `seen` this round).
      let prev: { id: string; author: string; replyBelow: boolean } | undefined;
      for (const article of articles) {
        const { id: own, author: authorId } = await articleIdentity(article);
        // A self-thread continuation is the tweet directly under a same-author tweet that draws the
        // reply connector below it. Compute this before the `seen` short-circuit so `prev` tracks true
        // DOM adjacency across rounds; only the same author threads (a reply to someone else never
        // reaches the Posts timeline).
        let replyBelow = false;
        if (own) {
          const cached = connector.get(own);
          replyBelow = cached ?? await this.hasReplyConnectorBelow(article);
          if (cached === undefined) connector.set(own, replyBelow);
        }
        const threadParent = own && prev?.replyBelow && prev.author.toLowerCase() === authorId.toLowerCase()
          ? { id: prev.id, author: prev.author } : undefined;
        if (own) prev = { id: own, author: authorId, replyBelow };
        if (!own || seen.has(own)) continue;
        seen.add(own);
        const { parsed, articleText } = await this.parseArticle(article, { own, authorId, threadParentId: threadParent?.id, threadParentAuthor: threadParent?.author }, signal);
        if (!/pinned|置頂/i.test(articleText) && parsed.createdAt && (!oldest || parsed.createdAt < oldest)) oldest = parsed.createdAt;
        facts.push(parsed);
        // A root drawing a reply connector below it has a self-thread whose continuations past the
        // first are truncated off the Posts timeline; remember it so the thread page can be opened
        // after the scan to collect the rest.
        if (!threadParent && parsed.replyToId === null && replyBelow) threadRoots.add(own);
      }
      // The gap since the last fetch is covered once the oldest tweet seen is at/older than the
      // watermark on a read after at least one scroll; the plateau wait above already guards the
      // first render. Do not also require the render to stop growing: every scroll loads older
      // tweets, so that only held at the very end of the timeline — every scan ran out of budget,
      // the X checkpoint froze and no batch ever sealed without a manual approve.
      if (seen.size === previousCount) stableRounds++; else stableRounds = 0;
      previousCount = seen.size;
      if (since && oldest && oldest <= since && round >= 1) { reachedWatermark = true; break; }
      if (stableRounds >= 2) break;
      // A shutdown can arrive mid-scroll; stop paging so the cycle ends and the process can exit.
      // What was already parsed is returned as a budget-limited snapshot (checkpoint advances to
      // the oldest post reached), so an abort costs nothing beyond a shorter scan.
      if (signal?.aborted) break;
      await page.mouse.wheel(0, 1800);
      await page.waitForTimeout(800);
    }
    // The Posts timeline shows only a truncated preview of each self-thread (root + first reply),
    // so open every detected root's own thread page and collect the same-author continuations past
    // the first. Without this the engine never sees reply #2 onward and syncs a partial thread.
    for (const rootId of threadRoots) {
      if (signal?.aborted) break;
      const tail = await this.collectThreadTail(page, rootId, seen, signal);
      for (const parsed of tail) {
        facts.push(parsed);
        if (parsed.createdAt && (!oldest || parsed.createdAt < oldest)) oldest = parsed.createdAt;
      }
    }
    if (!facts.length) {
      // Distinguish a genuinely empty timeline from a page that never rendered any tweet element
      // (blocked assets, layout change, or a too-early read), so the log points at the real cause.
      const sawArticles = await page.locator('article[data-testid="tweet"]').count();
      throw new Error(sawArticles > 0
        ? 'X page rendered tweets but none were parseable (tweet layout may have changed); no checkpoint advanced'
        : 'X page rendered no tweet elements (assets blocked, empty timeline, or slow render); no checkpoint advanced');
    }
    const posts = facts.filter((f): f is SourcePost => Boolean(f.createdAt));
    if (reachedWatermark) return { platform: 'x', accountId: this.config.handle, posts, fetchedAt, complete: true, warnings: this.notes };
    // Budget exhausted before reaching the watermark. The posts parsed fine — we just did not
    // scroll back far enough. Report `oldest` as the watermark so the engine advances the
    // checkpoint to there (breaking the re-scroll loop) instead of pinning it and failing forever.
    // Posts older than `oldest` this round are skipped; raising X_MAX_PAGES or scanning more often
    // is the real remedy for a persistent backlog.
    return {
      platform: 'x', accountId: this.config.handle, posts, fetchedAt, complete: false,
      watermark: oldest,
      warnings: [...this.notes, oldest
        ? `X backlog exceeded the scroll budget; advanced the checkpoint to ${oldest} and skipped anything older this round (raise X_MAX_PAGES or scan more often)`
        : 'X timeline exposed no dated, non-pinned post (render incomplete or layout changed)'],
    };
  }
  async close(): Promise<void> { await this.context?.close(); this.context = undefined; this.page = undefined; }
}

/**
 * One-time interactive login. Opens a visible browser on the SAME persistent profile the
 * headless collector uses, navigates to X, and returns once the profile is authenticated
 * (or the caller signals done). Cookies are written to profileDir on context close, so all
 * later headless scans reuse the session. This never posts — it only establishes read access.
 */
export async function loginInteractive(
  config: AppConfig['x'],
  options: { waitForEnter: () => Promise<void>; log?: (message: string) => void } ,
): Promise<SessionCheck> {
  const log = options.log ?? (() => {});
  const context = await chromium.launchPersistentContext(config.profileDir, launchOptionsFor(config, false));
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://x.com/login', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    log('瀏覽器已開啟。請在該視窗完成 X 登入（帳號、密碼、兩步驟驗證都做完，看到首頁時間軸為止）。');
    log('完成後回到這個終端機按 Enter，工具會儲存登入狀態並關閉瀏覽器。');
    await options.waitForEnter();
    // Verify the session actually reads the target profile without hitting a login wall.
    return await sessionAuthenticated(page, config.handle);
  } finally {
    await context.close();
  }
}

/**
 * Export the X login from an already-logged-in profile as a portable session file.
 * Runs headless (only reads cookies); throws if the profile holds no X auth cookie.
 */
export async function exportSession(config: AppConfig['x']): Promise<SessionFile> {
  const context = await chromium.launchPersistentContext(config.profileDir, launchOptionsFor(config, true));
  try {
    const state = await context.storageState() as StorageState;
    return buildSessionFile(state, config.handle);
  } finally {
    await context.close();
  }
}

/**
 * Install a validated session file into the headless profile on this machine by seeding its
 * cookies into the persistent context, then closing so they persist to disk. Used on a
 * GUI-less server that received the file over Telegram or scp. Returns whether the seeded
 * session actually reads the profile without hitting a login wall.
 */
export async function installSession(config: AppConfig['x'], file: SessionFile): Promise<SessionCheck> {
  if (!config.enabled) throw new Error('X_ENABLED is false; enable X before importing');
  if (file.handle && file.handle.toLowerCase() !== config.handle.toLowerCase()) throw new Error('Session belongs to a different configured X handle');
  const context = await chromium.launchPersistentContext(config.profileDir, launchOptionsFor(config, true));
  try {
    await context.addCookies(file.state.cookies);
    const page = context.pages()[0] || await context.newPage();
    await guardRoutes(page);
    return await sessionAuthenticated(page, config.handle);
  } finally {
    await context.close();
  }
}
