import { chromium, type BrowserContext, type Locator, type Page } from 'playwright-core';
import type { AnyNode } from 'domhandler';
import { textContent } from 'domutils';
import type { AppConfig } from '../config.js';
import { parseHtml, removeAll } from '../html.js';
import { mapMentionText, type MentionText } from '../mentions.js';
import type { Attachment, Collector, PollSnapshot, PublishContext, Publisher, PublishPart, RemoteRef, SourcePost, SourceSnapshot, TextMention, Transport, XPostState } from '../types.js';
import { parseXPoll, X_POLL_SELECTOR } from './x-poll.js';
import { isVideoPoster } from '../text.js';
import { object, PlatformError, positiveInteger } from './parse.js';
import { isPageData, liveState, readPageTweets, reportsMissing, type PageTweet } from './x-page-data.js';
import { resolveBrowserPlan, verifyBrowserPlan } from './browser.js';
import { allowedHosts, guardRoutes } from './x-guard.js';
import { createPost, deletePost, shownAccounts } from './x-publish.js';
import { buildSessionFile, type SessionFile, type StorageState } from './session.js';

export type TweetFacts = Omit<SourcePost, 'createdAt'> & { createdAt?: string };
export interface SessionCheck { authenticated: boolean; account?: string }

const statusPath = /^\/(?:[^/]+)\/status\/(\d+)/;
const shortLinkPattern = /https?:\/\/t\.co\/[A-Za-z0-9]+/gi;
const UNREAD_RETRY_MS = 10 * 60_000;
const CATCH_UP_MS = 30 * 60_000;
const CATCH_UP_ROUNDS = 30;

function launchOptionsFor(config: AppConfig['x'], headless: boolean): Parameters<typeof chromium.launchPersistentContext>[1] {
  const plan = resolveBrowserPlan({ choice: config.browser, executablePath: config.executablePath });
  verifyBrowserPlan(plan);
  // Drop --enable-automation / AutomationControlled so X does not block login.
  const args = ['--disable-blink-features=AutomationControlled', ...(config.sandbox ? [] : ['--no-sandbox'])];
  return {
    headless, serviceWorkers: 'block', viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--enable-automation'], args, chromiumSandbox: config.sandbox,
    ...(plan.executablePath ? { executablePath: plan.executablePath } : plan.channel ? { channel: plan.channel } : {}),
  };
}

async function withContext<T>(config: AppConfig['x'], headless: boolean, run: (context: BrowserContext) => Promise<T>): Promise<T> {
  const context = await chromium.launchPersistentContext(config.profileDir, launchOptionsFor(config, headless));
  try { return await run(context); } finally { await context.close(); }
}

const isShortLinkHost = (host: string): boolean => { const h = host.toLowerCase(); return h === 't.co' || h.endsWith('.t.co'); };

export function hasSensitiveWarning(chromeText: string): boolean {
  return /(?:may contain|includes?|含有|可能包含|包含)[^。\n]{0,40}(?:sensitive|敏感)/i.test(chromeText)
    || /(?:sensitive content|sensitive material|敏感內容|敏感媒材)/i.test(chromeText);
}

function validMediaUrl(value: string | undefined): string | undefined {
  if (!value) return;
  try { const url = new URL(value); return url.protocol === 'https:' && allowedHosts.has(url.hostname.toLowerCase()) ? url.href : undefined; } catch { return; }
}

export function fullSizeImageUrl(value: string | undefined): string | undefined {
  const valid = validMediaUrl(value);
  if (!valid) return valid;
  try {
    const url = new URL(valid), host = url.hostname.toLowerCase();
    if ((host !== 'pbs.twimg.com' && !host.endsWith('.pbs.twimg.com')) || !url.pathname.startsWith('/media/')) return valid;
    url.searchParams.set('name', 'orig');
    return url.href;
  } catch { return valid; }
}

function videoSource(media: Record<string, unknown>, maxDownloadBytes: number): Pick<Attachment, 'url' | 'durationSeconds' | 'width' | 'height' | 'animated'> {
  const geometry = object(media.original_info), info = object(media.video_info), millis = info?.duration_millis;
  const source = {
    animated: media.type === 'animated_gif',
    ...(positiveInteger(geometry?.width) ? { width: geometry.width } : {}),
    ...(positiveInteger(geometry?.height) ? { height: geometry.height } : {}),
    ...(typeof millis === 'number' && Number.isFinite(millis) && millis > 0 ? { durationSeconds: Math.ceil(millis / 1000) } : {}),
  };
  if (!Array.isArray(info?.variants)) return source;
  const renditions = info.variants.map(object).flatMap(v => {
    const url = v?.content_type === 'video/mp4' ? validMediaUrl(typeof v.url === 'string' ? v.url : undefined) : undefined;
    const bitrate = v?.bitrate;
    return url && typeof bitrate === 'number' && Number.isInteger(bitrate) && bitrate >= 0 ? [{ url, bitrate }] : [];
  }).sort((a, b) => a.bitrate - b.bitrate);
  if (!renditions.length) return source;
  const affordable = renditions.findLast(r => source.durationSeconds !== undefined && (r.bitrate / 8) * source.durationSeconds <= maxDownloadBytes);
  return { ...source, url: (affordable ?? renditions[0]!).url };
}

function embedAttachments(payload: unknown, maxDownloadBytes: number): Attachment[] | undefined {
  const details = object(payload)?.mediaDetails;
  if (!Array.isArray(details) || !details.length) return undefined;
  return details.map(object).map((entry): Attachment => {
    const alt = typeof entry?.ext_alt_text === 'string' ? entry.ext_alt_text : '';
    const url = entry?.type === 'photo' ? fullSizeImageUrl(typeof entry.media_url_https === 'string' ? entry.media_url_https : undefined) : undefined;
    if (url) return { kind: 'image', url, alt };
    return entry?.type === 'video' || entry?.type === 'animated_gif' ? { kind: 'video', alt, ...videoSource(entry, maxDownloadBytes) } : { kind: 'unknown', alt: '' };
  });
}

export function pickMedia(payload: unknown, maxDownloadBytes: number): Attachment[] | undefined {
  const details = object(payload)?.mediaDetails;
  if (!Array.isArray(details) || !details.map(object).some(e => e?.type === 'video' || e?.type === 'animated_gif')) return undefined;
  return embedAttachments(payload, maxDownloadBytes);
}

export function parseTweetFacts(input: {
  id: string; url?: string; authorId: string; createdAt?: string; text?: string; labels?: string[]; mentions?: TextMention[];
  statusLinks?: string[]; replyingTo?: string; attachments?: Attachment[]; repost?: boolean; quoteUrl?: string;
  poll?: boolean; pollData?: PollSnapshot; protectedAccount?: boolean; threadParentId?: string; threadParentAuthor?: string; mediaIncomplete?: boolean;
}, ownerHandle: string): TweetFacts {
  let quoteId: string | undefined;
  try { quoteId = input.quoteUrl ? new URL(input.quoteUrl, 'https://x.com').pathname.match(statusPath)?.[1] : undefined; } catch { /* ignore */ }
  const parentLink = (input.statusLinks || []).map(value => {
    try { const match = new URL(value, 'https://x.com').pathname.match(statusPath); return match && match[1] !== input.id && match[1] !== quoteId ? match[1] : undefined; } catch { return undefined; }
  }).find(Boolean);
  const replying = input.replyingTo?.match(/@([A-Za-z0-9_]{1,15})/);
  const isReply = Boolean(input.threadParentId || replying || parentLink);
  const relationKnown = !isReply || Boolean(input.threadParentId || parentLink);
  return {
    platform: 'x', visibility: input.protectedAccount ? 'restricted' : 'public', id: input.id, url: input.url,
    authorId: input.authorId || ownerHandle, createdAt: input.createdAt, text: input.text || '',
    ...(input.mentions ? { mentions: input.mentions } : {}),
    replyToId: input.threadParentId ?? (isReply ? parentLink : null),
    replyToAuthorId: input.threadParentId ? (input.threadParentAuthor ?? input.authorId ?? ownerHandle) : (isReply ? replying?.[1] ?? null : null),
    relationKnown, repost: input.repost ?? false, quoteUrl: validMediaUrl(input.quoteUrl),
    poll: input.poll === true || input.pollData !== undefined, ...(input.pollData ? { pollData: input.pollData } : {}),
    attachments: (input.attachments || []).map(a => ({ ...a, url: validMediaUrl(a.url) })),
    sensitive: Boolean(input.labels?.length),
    metadataComplete: Boolean(input.id && input.authorId && input.createdAt && relationKnown && !input.mediaIncomplete),
  };
}

export function parseTweetText(html: string): MentionText {
  const root = parseHtml(html);
  removeAll(root, '[hidden], [aria-hidden="true"], script, style, [data-testid="quoteTweet"], article');
  let text = '';
  const mentions: TextMention[] = [];
  const walk = (nodes: AnyNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') { text += node.data; continue; }
      if (node.type !== 'tag') continue;
      if (node.name === 'br') { text += '\n'; continue; }
      if (node.name === 'img') { text += node.attribs.alt || ''; continue; }
      if (node.name === 'a') {
        const shown = textContent(node);
        let url: URL | undefined;
        try { url = new URL(node.attribs.href || '', 'https://x.com'); } catch { /* keep as text */ }
        const handle = shown.match(/^@([A-Za-z0-9_]{1,15})$/)?.[1];
        const profile = url?.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/)?.[1];
        if (handle && profile?.toLowerCase() === handle.toLowerCase() && url
          && ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.port && !url.search && !url.hash
          && ['x.com', 'www.x.com', 'mobile.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com'].includes(url.hostname)) {
          const start = text.length;
          text += shown;
          mentions.push({ handle, start, end: text.length });
        } else text += url && ['http:', 'https:'].includes(url.protocol) && shown.includes('…') ? url.href : shown;
        continue;
      }
      walk(node.children);
    }
  };
  walk(root.children);
  return { text, mentions };
}

function readTweetText(article: Locator): Promise<{ html: string; truncated: boolean }> {
  return article.evaluate((node: Element) => {
    const own = (el: Element): boolean => el.closest('article') === node && !el.closest('[data-testid="quoteTweet"]');
    const body = Array.from(node.querySelectorAll('[data-testid="tweetText"]')).find(own);
    const truncated = Array.from(node.querySelectorAll('[data-testid="tweet-text-show-more-link"]')).some(own);
    return { html: body?.innerHTML || '', truncated };
  }).catch(() => ({ html: '', truncated: false }));
}

async function articleIdentity(article: Locator): Promise<{ id?: string; author: string }> {
  const permalink = await article.locator('a:has(time)').first().getAttribute('href').catch(() => null);
  const path = permalink ? new URL(permalink, 'https://x.com').pathname : '';
  return { id: path.match(statusPath)?.[1], author: path.split('/')[1] || '' };
}

async function settledArticleCount(page: Page, ticks: number, signal?: AbortSignal): Promise<number> {
  let settled = 0, lastCount = -1;
  for (let i = 0; i < ticks && !signal?.aborted; i++) {
    const count = await page.locator('article[data-testid="tweet"]').count().catch(() => 0);
    if (count === lastCount) settled++; else { settled = 0; lastCount = count; }
    if (lastCount >= 1 && settled >= 3) break;
    await page.waitForTimeout(500);
  }
  return lastCount;
}

async function sessionAuthenticated(page: Page, handle: string): Promise<SessionCheck> {
  await page.goto(`https://x.com/${encodeURIComponent(handle)}/with_replies`, { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {});
  const switcher = page.locator('[data-testid="SideNav_AccountSwitcher_Button"]');
  const authenticated = await switcher.waitFor({ state: 'visible', timeout: 15_000 }).then(() => true, () => false);
  if (!authenticated) return { authenticated };
  const shown = await shownAccounts(switcher);
  const account = shown.find(name => name.toLowerCase() !== handle.toLowerCase());
  return shown.length && !account ? { authenticated: true } : { authenticated: false, account };
}

/** Reads the owner's X account through a signed-in browser and, when X_PUBLISH is on, posts to it the same way. */
export class XClient implements Collector, Publisher {
  readonly platform = 'x' as const;
  readonly destination = 'x' as const;
  private context?: BrowserContext;
  private page?: Page;
  private readonly shortLinks = new Map<string, string | null>();
  private tweets = new Map<string, PageTweet>();
  private readonly reading = new Set<Promise<void>>();
  private readonly opened = new Map<string, PageTweet | null>();
  private readonly unread = new Map<string, number>();
  private notes: string[] = [];
  private readonly fullTexts = new Map<string, string>();
  private opening?: Promise<Page>;
  private writing?: Promise<unknown>;

  constructor(private readonly config: AppConfig['x'], private readonly transport?: Transport, private readonly media?: { video: boolean; maxDownloadBytes: number }) {}

  private watch(page: Page): void {
    page.on('response', response => {
      if (!isPageData(response.url())) return;
      const read: Promise<void> = response.json().then(p => { readPageTweets(p, this.tweets); }).catch(() => undefined).finally(() => { this.reading.delete(read); });
      this.reading.add(read);
    });
  }

  private async pageTweet(tweetId: string, signal?: AbortSignal): Promise<PageTweet | undefined> {
    await Promise.all(this.reading);
    const known = this.tweets.get(tweetId) ?? this.opened.get(tweetId);
    if (known !== undefined) return known ?? undefined;
    if (signal?.aborted || Date.now() - (this.unread.get(tweetId) ?? 0) < UNREAD_RETRY_MS) return undefined;
    const status = await this.readStatus(tweetId);
    if (status) { this.opened.set(tweetId, status.tweet ?? null); this.unread.delete(tweetId); }
    else if (!signal?.aborted) this.unread.set(tweetId, Date.now());
    return status?.tweet;
  }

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

  async postState(tweetId: string): Promise<XPostState | undefined> {
    const status = await this.readStatus(tweetId);
    if (!status) return undefined;
    return status.tweet ? liveState(tweetId, status.tweet) : { state: 'gone' };
  }

  async publish(part: PublishPart, { parent }: PublishContext): Promise<RemoteRef> {
    return this.write(page => createPost(page, this.config.handle, part, parent?.id));
  }

  async retract(ref: RemoteRef): Promise<void> {
    const state = await this.postState(ref.id);
    if (!state) throw new PlatformError('X: the copy to delete could not be opened', { transient: true });
    if (state.state === 'gone') return;
    if (state.state === 'edited') throw new PlatformError('X: this copy was edited by hand on X, so it has to be deleted there', { code: 'X_COPY_EDITED' });
    await this.write(page => deletePost(page, this.config.handle, ref.id));
  }

  /** Writes get a tab of their own, in the browser the reader already has open: one profile can only be open once. */
  private async write<T>(run: (page: Page) => Promise<T>): Promise<T> {
    if (!this.config.publish) throw new PlatformError('X: X_PUBLISH is off, so nothing is written to X', { code: 'X_PUBLISH_OFF' });
    if (this.writing) throw new PlatformError('X: another write is still running', { transient: true });
    let page: Page;
    try { page = await (await this.browserPage()).context().newPage(); }
    catch (error) { throw new PlatformError(`X: the browser could not be opened: ${error instanceof Error ? error.message.split('\n')[0] : 'unknown error'}`, { transient: true }); }
    const task = run(page).finally(() => page.close().catch(() => undefined));
    this.writing = task.catch(() => undefined);
    try { return await task; } finally { this.writing = undefined; }
  }

  private async resolveMedia(tweetId: string, signal?: AbortSignal): Promise<Attachment[] | undefined> {
    return this.media?.video ? pickMedia(await this.pageTweet(tweetId, signal), this.media.maxDownloadBytes) : undefined;
  }

  private async resolveAllMedia(tweetId: string, signal?: AbortSignal): Promise<Attachment[] | undefined> {
    return embedAttachments(await this.pageTweet(tweetId, signal), this.media?.maxDownloadBytes ?? 0);
  }

  private async resolveQuote(tweetId: string, signal?: AbortSignal): Promise<string | undefined> {
    const url = (await this.pageTweet(tweetId, signal))?.quoteUrl;
    if (!url && !signal?.aborted) this.notes.push(`X post ${tweetId} quotes a post whose link could not be read`);
    return url;
  }

  private async fullText(article: Locator, id: string): Promise<{ html: string; truncated: boolean }> {
    const cached = this.fullTexts.get(id);
    if (cached !== undefined) return { html: cached, truncated: false };
    const page = await article.page().context().newPage();
    try {
      await guardRoutes(page);
      await page.goto(`https://x.com/${encodeURIComponent(this.config.handle)}/status/${id}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      const focal = page.locator('article[data-testid="tweet"]').filter({ has: page.locator(`a[href$="/status/${id}"] time`) }).first();
      await focal.waitFor({ timeout: 15_000 }).catch(() => undefined);
      let read = await readTweetText(focal);
      for (let tries = 0; tries < 10 && read.truncated; tries++) { await page.waitForTimeout(500); read = await readTweetText(focal); }
      if (!read.html) throw new Error(`X long post ${id} shows "Show more" but its full text could not be read from its status page; no checkpoint advanced`);
      if (!read.truncated) this.fullTexts.set(id, read.html);
      return read;
    } finally { await page.close().catch(() => undefined); }
  }

  private async resolveShortLinks(body: MentionText, signal?: AbortSignal): Promise<MentionText> {
    if (!this.transport) return body;
    // One at a time: t.co limits bursts, and a link that fails here is published unexpanded.
    for (const short of new Set(body.text.match(shortLinkPattern) ?? [])) {
      if (!this.shortLinks.has(short) && !signal?.aborted) this.shortLinks.set(short, await this.expandShortLink(short, signal));
    }
    return mapMentionText(body, text => text.replace(shortLinkPattern, m => this.shortLinks.get(m) || m));
  }

  private async expandShortLink(short: string, signal?: AbortSignal): Promise<string | null> {
    let current = short;
    for (let hop = 0; hop < 4; hop++) {
      if (signal?.aborted) return null;
      let response;
      try { response = await this.transport!.request(current, { method: 'HEAD', followRedirects: false, timeoutMs: 8_000, maxBytes: 65_536 }); } catch { return null; }
      const location = response.headers.location;
      if (![301, 302, 303, 307, 308].includes(response.status) || !location) return current !== short ? current : null;
      let next: URL;
      try { next = new URL(location, current); } catch { return null; }
      if (next.protocol !== 'https:' && next.protocol !== 'http:') return null;
      if (!isShortLinkHost(next.hostname)) return next.href;
      current = next.href;
    }
    return null;
  }

  private async hasReplyConnectorBelow(article: Locator): Promise<boolean> {
    return article.evaluate((node: Element) => {
      const avatar = node.querySelector('[data-testid="Tweet-User-Avatar"]');
      if (!avatar) return false;
      const scope = node.closest('[data-testid="cellInnerDiv"]') ?? node, ar = avatar.getBoundingClientRect();
      for (const div of Array.from(scope.querySelectorAll('div'))) {
        if (div.childElementCount) continue;
        const r = div.getBoundingClientRect();
        if (r.width > 0 && r.width <= 4 && r.height >= 20 && r.left >= ar.left - 8 && r.right <= ar.right + 8 && r.bottom >= ar.bottom + 8) return true;
      }
      return false;
    }).catch(() => false);
  }

  private async parseArticle(article: Locator, ctx: { own: string; authorId: string; threadParentId?: string; threadParentAuthor?: string }, signal?: AbortSignal): Promise<{ parsed: TweetFacts; articleText: string }> {
    const { own, authorId } = ctx;
    // Read all tweet DOM fields in one browser round-trip instead of a dozen separate locator calls.
    const snap = await article.evaluate((node: Element, arg: { id: string; pollSelector: string }) => {
      const { id, pollSelector } = arg;
      let quoted = false;
      for (const t of node.querySelectorAll('time')) {
        if (t.closest(`a[href*="/status/${id}"]`)) continue;
        const card = t.closest('[data-testid="quoteTweet"], div[role="link"]');
        if (card && card !== node && node.contains(card)) { card.setAttribute('data-testid', 'quoteTweet'); quoted = true; }
      }
      const isOwn = (el: Element): boolean => !el.closest('[data-testid="quoteTweet"]');
      const isOwnBody = (el: Element): boolean => el.closest('article') === node && isOwn(el);
      const permalink = Array.from(node.querySelectorAll('a')).find(a => a.querySelector('time'))?.getAttribute('href') ?? '';
      const links = Array.from(node.querySelectorAll('a[href*="/status/"]')).map(n => (n as HTMLAnchorElement).href);
      const time = node.querySelector(`a[href*="/status/${id}"] time`)?.getAttribute('datetime') ?? null;
      const bodyEl = Array.from(node.querySelectorAll('[data-testid="tweetText"]')).find(isOwnBody);
      const truncated = Array.from(node.querySelectorAll('[data-testid="tweet-text-show-more-link"]')).some(isOwnBody);
      const quoteTexts = Array.from(node.querySelectorAll('[data-testid="quoteTweet"]')).map(n => (n as HTMLElement).innerText || '');
      const articleText = quoteTexts.reduce((rest, qt) => qt ? rest.replace(qt, '') : rest, (node as HTMLElement).innerText || '');
      const cardHref = Array.from(node.querySelectorAll('[data-testid="card.wrapper"] a[href^="http"], a[data-testid="card.layoutLarge.media"], a[data-testid="card.layoutSmall.media"]'))
        .find(isOwn)?.getAttribute('href') ?? null;
      const linked = new Set(Array.from(node.querySelectorAll(`a[href*="/status/${id}/photo/"]`)).filter(isOwn)
        .map(a => a.getAttribute('href')?.match(/\/photo\/(\d+)/)?.[1]).filter(Boolean)).size;
      const pictures = Array.from(node.querySelectorAll('[data-testid="tweetPhoto"] img')).filter(isOwn).map(n => ({
        url: (n as HTMLImageElement).src, alt: (n as HTMLImageElement).alt || '',
        poster: n.closest('[data-testid="previewInterstitial"], [data-testid="videoPlayer"]') !== null,
      }));
      const hasVideoNode = Array.from(node.querySelectorAll('[data-testid="videoPlayer"], [data-testid="previewInterstitial"], video')).some(isOwn);
      const protectedAccount = Array.from(node.querySelectorAll('[data-testid="User-Name"] [data-testid="icon-lock"]')).some(isOwn);

      const chromeClone = node.cloneNode(true) as Element;
      chromeClone.querySelectorAll('[data-testid="tweetText"]').forEach(el => el.remove());
      const chromeText = (chromeClone as HTMLElement).innerText || '';

      chromeClone.querySelectorAll('[data-testid="quoteTweet"], article').forEach(el => el.remove());
      const pollDetected = chromeClone.querySelector(pollSelector) !== null;
      let pollHtml = '';
      if (pollDetected) {
        chromeClone.querySelectorAll('script, style, svg').forEach(el => el.remove());
        const keep = new Set(['role', 'data-testid', 'dir', 'aria-label', 'aria-hidden', 'aria-checked', 'aria-disabled', 'aria-posinset', 'aria-setsize', 'alt', 'hidden', 'disabled']);
        for (const el of [chromeClone, ...chromeClone.querySelectorAll('*')]) {
          for (const attr of [...el.attributes]) if (!keep.has(attr.name)) el.removeAttribute(attr.name);
        }
        pollHtml = chromeClone.outerHTML;
      }
      return {
        quoted, permalink, links, time, bodyHtml: bodyEl?.innerHTML || '', truncated, articleText, cardHref,
        linked, pictures, hasVideoNode, protectedAccount, chromeText, pollDetected, pollHtml, capturedAt: new Date().toISOString(),
      };
    }, { id: own, pollSelector: X_POLL_SELECTOR });

    // The locator is index-based, and the virtualised timeline drops articles above as it scrolls: the same index
    // can turn into another tweet. Pairing this id with that one's content would publish the wrong post.
    const changed = `X timeline changed while reading ${own}; it will be read again on the next scan`;
    if (snap.permalink.match(/\/status\/(\d+)/)?.[1] !== own) throw new Error(changed);
    let { pictures, hasVideoNode, linked } = snap;
    // Carousel photos and their links mount only once the post is on screen, so each read counts the links again.
    if (pictures.length < linked) {
      await article.scrollIntoViewIfNeeded({ timeout: 5_000 }).catch(() => undefined);
      const readMedia = () => article.evaluate((node: Element, id: string) => {
        const isOwn = (el: Element): boolean => !el.closest('[data-testid="quoteTweet"]');
        return {
          permalink: Array.from(node.querySelectorAll('a')).find(a => a.querySelector('time'))?.getAttribute('href') ?? '',
          linked: new Set(Array.from(node.querySelectorAll(`a[href*="/status/${id}/photo/"]`)).filter(isOwn)
            .map(a => a.getAttribute('href')?.match(/\/photo\/(\d+)/)?.[1]).filter(Boolean)).size,
          pictures: Array.from(node.querySelectorAll('[data-testid="tweetPhoto"] img')).filter(isOwn).map(n => ({
            url: (n as HTMLImageElement).src, alt: (n as HTMLImageElement).alt || '',
            poster: n.closest('[data-testid="previewInterstitial"], [data-testid="videoPlayer"]') !== null,
          })),
          hasVideoNode: Array.from(node.querySelectorAll('[data-testid="videoPlayer"], [data-testid="previewInterstitial"], video')).some(isOwn),
        };
      }, own).catch(() => undefined);
      for (let tries = 0; tries < 10 && pictures.length < linked && !signal?.aborted; tries++) {
        await article.page().waitForTimeout(500);
        const next = await readMedia();
        // The id comes from the same read as the photos: the index can move to another tweet and back in between.
        if (next?.permalink.match(/\/status\/(\d+)/)?.[1] !== own) throw new Error(changed);
        ({ pictures, hasVideoNode } = next!);
        linked = Math.max(linked, next!.linked);
      }
    }

    const domIncomplete = pictures.length < linked;
    const images = pictures.filter(p => !p.poster && !isVideoPoster(p.url));
    const hasVideo = images.length < pictures.length || hasVideoNode;
    const shown: Attachment[] = images.map(img => ({ kind: 'image', url: fullSizeImageUrl(img.url), alt: img.alt }));
    const embedded = hasVideo ? await this.resolveMedia(own, signal) : domIncomplete ? await this.resolveAllMedia(own, signal) : undefined;
    const embedComplete = embedded !== undefined && embedded.filter(i => i.kind === 'image').length >= linked;
    const media = hasVideo ? embedded ?? [...shown, { kind: 'video', alt: '' }] : domIncomplete && embedComplete ? embedded! : shown;
    const mediaIncomplete = domIncomplete && !embedComplete;

    const full = snap.truncated ? await this.fullText(article, own) : { html: snap.bodyHtml, truncated: false };
    const body = parseTweetText(full.html);
    let bodyText = body.text;
    if (snap.cardHref && !bodyText.includes(snap.cardHref)) {
      try {
        const cardId = new URL(snap.cardHref).pathname.match(statusPath)?.[1];
        if (!cardId || cardId === own) bodyText = bodyText ? `${bodyText}\n${snap.cardHref}` : snap.cardHref;
      } catch { /* ignore malformed card href */ }
    }
    const quote = snap.links.find(v => { try { const qid = new URL(v).pathname.match(statusPath)?.[1]; return Boolean(qid) && qid !== own; } catch { return false; } })
      ?? (snap.quoted ? await this.resolveQuote(own, signal) : undefined);
    const resolved = await this.resolveShortLinks({ text: bodyText, mentions: body.mentions }, signal);
    const pollData = snap.pollDetected ? parseXPoll(snap.pollHtml, snap.capturedAt).pollData : undefined;
    const replyMatch = snap.articleText.match(/Replying to\s+(@[A-Za-z0-9_]{1,15})/i);
    const parsed = parseTweetFacts({
      id: own, url: `https://x.com/${this.config.handle}/status/${own}`, authorId, createdAt: snap.time || undefined,
      text: resolved.text, mentions: resolved.mentions, replyingTo: replyMatch?.[1], statusLinks: snap.links,
      attachments: media, repost: authorId.toLowerCase() !== this.config.handle.toLowerCase() || /reposted by/i.test(snap.articleText),
      quoteUrl: quote, poll: snap.pollDetected, pollData, labels: hasSensitiveWarning(snap.chromeText) ? ['sensitive_media'] : undefined,
      threadParentId: ctx.threadParentId, threadParentAuthor: ctx.threadParentAuthor, mediaIncomplete: mediaIncomplete || full.truncated, protectedAccount: snap.protectedAccount,
    }, this.config.handle);
    const said = parsed.quoteUrl && !parsed.repost ? (await this.pageTweet(own, signal))?.quoted : undefined;
    if (said && said.id === parsed.quoteUrl!.match(/\/status\/(\d+)/)?.[1]) {
      parsed.quoted = { author: said.author, text: said.text, attachments: embedAttachments(said, this.media?.maxDownloadBytes ?? 0) ?? [], ...(said.sensitive ? { sensitive: true } : {}) };
    }
    await Promise.all(this.reading);
    const versions = new Set([...this.tweets.get(own)?.versions ?? [], ...this.opened.get(own)?.versions ?? []]);
    const earlier = [...versions].filter(id => BigInt(id) < BigInt(own)).sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    if (earlier.length) parsed.earlierVersions = earlier;
    return { parsed, articleText: snap.articleText };
  }

  private async collectThreadTail(page: Page, rootId: string, seen: Set<string>, signal?: AbortSignal): Promise<TweetFacts[]> {
    await page.goto(`https://x.com/${encodeURIComponent(this.config.handle)}/status/${rootId}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await settledArticleCount(page, 20, signal);
    const out: TweetFacts[] = [];
    let prevId: string | undefined, started = false;
    for (const article of await page.locator('article[data-testid="tweet"]').all()) {
      if (signal?.aborted) break;
      const { id, author } = await articleIdentity(article);
      if (!id) continue;
      if (!started) { if (id === rootId) { started = true; prevId = rootId; } continue; }
      if (author.toLowerCase() !== this.config.handle.toLowerCase()) break;
      if (!seen.has(id)) {
        seen.add(id);
        out.push((await this.parseArticle(article, { own: id, authorId: author, threadParentId: prevId, threadParentAuthor: this.config.handle }, signal)).parsed);
      }
      prevId = id;
    }
    return out;
  }

  private browserPage(): Promise<Page> {
    if (this.page && !this.page.isClosed()) return Promise.resolve(this.page);
    return this.opening ??= this.openBrowser().finally(() => { this.opening = undefined; });
  }

  private async openBrowser(): Promise<Page> {
    if (this.context || this.page) await this.close().catch(() => undefined);
    this.context = await chromium.launchPersistentContext(this.config.profileDir, launchOptionsFor(this.config, this.config.headless));
    this.page = this.context.pages()[0] || await this.context.newPage();
    await guardRoutes(this.page);
    this.watch(this.page);
    return this.page;
  }

  async collect(since?: string, signal?: AbortSignal): Promise<SourceSnapshot> {
    try { return await this.attempt(since, signal); }
    catch (error) {
      const msg = (error as { message?: string })?.message || '';
      if ((signal?.aborted && /aborted/i.test(msg)) || !/Target page, context or browser has been closed|Browser has been closed|Target closed/i.test(msg)) throw error;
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
    const url = `https://x.com/${encodeURIComponent(this.config.handle)}`;
    // Reload only when already on the exact Posts profile URL; thread expansion leaves the page on /status/...
    if (page.url() === url) await page.reload({ waitUntil: 'domcontentloaded', timeout: 30_000 });
    else await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const title = await page.title(), bodyText = await page.locator('body').innerText({ timeout: 5_000 }).catch(() => '');
    const signedInControl = page.locator('[data-testid="SideNav_AccountSwitcher_Button"], [data-testid="SideNav_NewTweet_Button"], [aria-label="Post"]').first();
    if (/log in|sign in|challenge|unusual activity|suspended/i.test(`${title}\n${bodyText}`) && !await signedInControl.count().catch(() => 0)) {
      throw new Error('X session is not authenticated or is challenged; no checkpoint advanced');
    }
    const lastCount = await settledArticleCount(page, 30, signal);
    if (lastCount <= 2) {
      const columnText = await page.locator('[data-testid="primaryColumn"]').innerText({ timeout: 2_000 }).catch(() => '');
      if (/something went wrong|try reloading|發生錯誤|請嘗試重新載入|無法載入/i.test(columnText)) {
        throw new Error('X timeline rendered an inline error state ("Something went wrong / Try reloading"); no checkpoint advanced');
      }
    }
    if (!await signedInControl.count().catch(() => 0)) {
      throw new Error('X session appears logged out (no account/compose controls rendered); re-run login or upload a fresh session. No checkpoint advanced');
    }
    const seen = new Set<string>(), facts: TweetFacts[] = [], connector = new Map<string, boolean>(), threadRoots = new Set<string>();
    const catchingUp = Boolean(since) && Date.parse(fetchedAt) - Date.parse(since!) > CATCH_UP_MS;
    const rounds = since ? Math.max(this.config.maxPages, Math.min(CATCH_UP_ROUNDS, this.config.maxPages * 5)) : this.config.maxPages;
    let stableRounds = 0, previousCount = 0, oldest: string | undefined, oldestRepost: string | undefined, reachedWatermark = !since;
    const reach = (post: TweetFacts): void => {
      if (!post.createdAt) return;
      if (catchingUp && post.repost) { if (!oldestRepost || post.createdAt < oldestRepost) oldestRepost = post.createdAt; }
      else if (!oldest || post.createdAt < oldest) oldest = post.createdAt;
    };
    for (let round = 0; round < rounds; round++) {
      let prev: { id: string; author: string; replyBelow: boolean } | undefined;
      for (const article of await page.locator('article[data-testid="tweet"]').all()) {
        const { id: own, author: authorId } = await articleIdentity(article);
        let replyBelow = false;
        if (own) {
          replyBelow = connector.get(own) ?? await this.hasReplyConnectorBelow(article);
          connector.set(own, replyBelow);
        }
        const threadParent = own && prev?.replyBelow && prev.author.toLowerCase() === authorId.toLowerCase() ? { id: prev.id, author: prev.author } : undefined;
        if (own) prev = { id: own, author: authorId, replyBelow };
        if (!own || seen.has(own)) continue;
        seen.add(own);
        const { parsed, articleText } = await this.parseArticle(article, { own, authorId, threadParentId: threadParent?.id, threadParentAuthor: threadParent?.author }, signal);
        if (!/pinned|置頂/i.test(articleText)) reach(parsed);
        facts.push(parsed);
        if (!threadParent && parsed.replyToId === null && replyBelow) threadRoots.add(own);
      }
      if (seen.size === previousCount) stableRounds++; else stableRounds = 0;
      previousCount = seen.size;
      if (since && oldest && oldest <= since && round >= 1) { reachedWatermark = true; break; }
      if (stableRounds >= (catchingUp ? 5 : 2)) break;
      if (signal?.aborted) throw new Error('X collection aborted mid-scan');
      await page.mouse.wheel(0, 1800);
      await page.waitForTimeout(800);
    }
    for (const rootId of threadRoots) {
      if (signal?.aborted) break;
      for (const parsed of await this.collectThreadTail(page, rootId, seen, signal)) { facts.push(parsed); reach(parsed); }
    }
    if (signal?.aborted) throw new Error('X collection aborted mid-scan');
    if (!facts.length) {
      const sawArticles = await page.locator('article[data-testid="tweet"]').count();
      throw new Error(sawArticles > 0
        ? 'X page rendered tweets but none were parseable (tweet layout may have changed); no checkpoint advanced'
        : 'X page rendered no tweet elements (assets blocked, empty timeline, or slow render); no checkpoint advanced');
    }
    const posts = facts.filter((f): f is SourcePost => Boolean(f.createdAt));
    if (reachedWatermark) return { platform: 'x', accountId: this.config.handle, posts, fetchedAt, complete: true, warnings: this.notes };
    oldest ??= oldestRepost;
    return {
      platform: 'x', accountId: this.config.handle, posts, fetchedAt, complete: false, watermark: oldest,
      warnings: [...this.notes, oldest
        ? `X backlog exceeded the scroll budget; advanced the checkpoint to ${oldest} and skipped anything older this round (raise X_MAX_PAGES or scan more often)`
        : 'X timeline exposed no dated, non-pinned post (render incomplete or layout changed)'],
    };
  }

  /** A write under way is allowed to finish: cutting it off would leave it unknown whether the post went out. */
  async close(): Promise<void> { await this.writing; await this.context?.close(); this.context = undefined; this.page = undefined; }
}

export function loginInteractive(config: AppConfig['x'], options: { waitForEnter: () => Promise<void>; log?: (message: string) => void }): Promise<SessionCheck> {
  const log = options.log ?? (() => {});
  return withContext(config, false, async context => {
    const page = context.pages()[0] || await context.newPage();
    await page.goto('https://x.com/login', { waitUntil: 'domcontentloaded', timeout: 60_000 }).catch(() => {});
    log('瀏覽器已開啟。請在該視窗完成 X 登入（帳號、密碼、兩步驟驗證都做完，看到首頁時間軸為止）。');
    log('完成後回到這個終端機按 Enter，工具會儲存登入狀態並關閉瀏覽器。');
    await options.waitForEnter();
    return sessionAuthenticated(page, config.handle);
  });
}

export function exportSession(config: AppConfig['x']): Promise<SessionFile> {
  return withContext(config, true, async context => buildSessionFile(await context.storageState() as StorageState, config.handle));
}

export async function installSession(config: AppConfig['x'], file: SessionFile): Promise<SessionCheck> {
  if (!config.handle) throw new Error('X_ENABLED is false; enable X, or at least set X_HANDLE, before importing');
  if (file.handle && file.handle.toLowerCase() !== config.handle.toLowerCase()) throw new Error('Session belongs to a different configured X handle');
  return withContext(config, true, async context => {
    await context.addCookies(file.state.cookies);
    const page = context.pages()[0] || await context.newPage();
    await guardRoutes(page);
    return sessionAuthenticated(page, config.handle);
  });
}
