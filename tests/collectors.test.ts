import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../src/config.js';
import { BlueskyClient } from '../src/platforms/bluesky.js';
import { SharkeyClient } from '../src/platforms/sharkey.js';
import { XCollector } from '../src/platforms/x.js';
import type { Page } from 'playwright-core';
import type { HttpResponse, Transport } from '../src/types.js';

const did = 'did:web:author.example';
const instant = '2026-09-24T00:00:00.000Z';
const json = (value: unknown, status = 200): HttpResponse => ({ status, headers: {}, body: Buffer.from(JSON.stringify(value)) });

test('X reloads only the exact Posts timeline, never a thread or Replies page', async () => {
  const profile = 'https://x.com/TW527E';
  const stop = new Error('Stop before reading the timeline');
  for (const current of [profile, `${profile}/status/2101987919871557884?s=20`, `${profile}/with_replies`, `${profile}_other`, 'about:blank']) {
    const calls: string[] = [];
    const page = {
      isClosed: () => false,
      url: () => current,
      async goto(url: string) { calls.push(`goto ${url}`); },
      async reload() { calls.push(`reload ${current}`); },
      async title() { throw stop; },
    } as unknown as Page;
    const collector = new XCollector(loadConfig({ X_HANDLE: 'TW527E' }).x);
    collector['page'] = page;
    await assert.rejects(() => collector.collect(), error => error === stop);
    assert.deepEqual(calls, [current === profile ? `reload ${profile}` : `goto ${profile}`], current);
  }
});

test('an X scan that scrolls past the checkpoint is complete even though every scroll keeps loading older tweets', async () => {
  // Newest first, one hour apart; each scroll renders four more, so the timeline never stops growing.
  const dates = Array.from({ length: 30 }, (_, i) => new Date(Date.parse(instant) - i * 3600_000).toISOString());
  let rendered = 5;
  const article = (i: number) => ({ locator: () => ({ first: () => ({ getAttribute: async () => `/TW527E/status/${1000 + i}` }) }) });
  const locator = (selector: string) => ({
    innerText: async () => '',
    count: async () => selector.startsWith('article') ? rendered : 1,
    all: async () => Array.from({ length: rendered }, (_, i) => article(i)),
    first() { return this; },
  });
  const page = {
    isClosed: () => false, url: () => 'https://x.com/TW527E', async reload() {}, async title() { return 'X'; },
    locator, waitForTimeout: async () => undefined,
    mouse: { async wheel() { rendered = Math.min(rendered + 4, dates.length); } },
  } as unknown as Page;
  const collector = new XCollector(loadConfig({ X_HANDLE: 'TW527E', X_MAX_PAGES: '4' }).x);
  collector['page'] = page;
  collector['hasReplyConnectorBelow'] = async () => false;
  collector['parseArticle'] = async (_article: unknown, ctx: { own: string; authorId: string }) => ({
    articleText: '',
    parsed: { id: ctx.own, authorId: ctx.authorId, createdAt: dates[Number(ctx.own) - 1000], text: '', replyToId: null, relationKnown: true,
      repost: false, attachments: [], poll: false, sensitive: false, metadataComplete: true },
  });
  const snapshot = await collector.collect(dates[10]);
  assert.equal(snapshot.complete, true, snapshot.warnings.join('; '));
  assert.ok(snapshot.posts.some(post => post.createdAt <= dates[10]!));
});

/** A tweet as X's GraphQL responses describe it (shape from live UserOriginalsTimeline / TweetDetail data). */
const graphTweet = (id: string, media: unknown[] = [], extra: object = {}) => ({ __typename: 'Tweet', rest_id: id, edit_control: { edit_tweet_ids: [id] },
  legacy: { id_str: id, full_text: 'body', ...(media.length ? { extended_entities: { media } } : {}) }, ...extra });
const timelineOf = (...tweets: unknown[]) => ({ data: { user: { result: { timeline: { timeline: { instructions: [{ entries:
  tweets.map(result => ({ content: { itemContent: { tweet_results: { result } } } })) }] } } } } } });
const detailOf = (id: string, results: object) => ({ data: { threaded_conversation_with_injections_v2: { instructions: [{ type: 'TimelineClearCache' },
  { entries: [{ entryId: `tweet-${id}`, content: { itemContent: { itemType: 'TimelineTweet', tweet_results: results } } }] }] } } });
const clip = (url: string) => ({ type: 'video', video_info: { duration_millis: 10_000, variants: [{ content_type: 'video/mp4', bitrate: 800_000, url }] } });
const graphUrl = 'https://x.com/i/api/graphql/hash/AnyOperationName?variables=%7B%7D';

/** A collector on a fake signed-in browser: `timeline` reaches its page, `status` is what each status page loads. */
function browserCollector(status: (id: string) => unknown, media?: { video: boolean; maxDownloadBytes: number }) {
  const opened: string[] = []; let closed = 0;
  type Listener = (response: unknown) => void;
  const respond = (listener: Listener | undefined, payload: unknown, url = graphUrl): void =>
    listener?.({ url: () => url, json: async () => { if (payload instanceof Error) throw payload; return payload; } });
  const context = { async newPage() {
    let listener: Listener | undefined;
    return { async route() {}, on(_event: string, value: Listener) { listener = value; },
      async goto(url: string) { const id = url.split('/').at(-1)!; opened.push(url); const payload = status(id); if (payload === 'offline') throw new Error('net::ERR'); if (payload !== undefined) respond(listener, payload); },
      waitForTimeout: () => new Promise(resolve => setTimeout(resolve, 5)), async close() { closed++; } };
  } };
  let main: Listener | undefined;
  const page = { isClosed: () => false, context: () => context, on(_event: string, value: Listener) { main = value; } } as unknown as Page;
  const collector = new XCollector(loadConfig({ X_HANDLE: 'TW527E' }).x, undefined, media);
  collector['page'] = page;
  collector['watch'](page);
  return { collector, opened, closed: () => closed, timeline: (payload: unknown, url?: string) => respond(main, payload, url) };
}

test('an X video takes its MP4 from the data the timeline page already received, without another request', async () => {
  const mp4 = 'https://video.twimg.com/amplify_video/1/vid/a.mp4';
  const media = { video: true, maxDownloadBytes: 20_000_000 };
  const { collector, opened, timeline } = browserCollector(() => undefined, media);
  timeline(timelineOf(graphTweet('123', [clip(mp4)])));
  // Not awaited: the DOM can render before the response body has been read, and the lookup must wait for it.
  assert.equal((await collector['resolveMedia']('123'))?.[0]?.url, mp4);
  assert.deepEqual(opened, []);
  // A trimmed copy of the same tweet (as somebody's quote) must not erase what is known.
  timeline(timelineOf(graphTweet('900', [], { quoted_status_result: { result: graphTweet('123') } })));
  assert.equal((await collector['resolveMedia']('123'))?.[0]?.url, mp4);

  const off = browserCollector(() => undefined, { ...media, video: false });
  assert.equal(await off.collector['resolveMedia']('456'), undefined);
  assert.deepEqual(off.opened, [], 'with video sync off nothing is opened: the post is held regardless');
});

test('a tweet the timeline data misses is read once from its own page, and every failure leaves the video held', async () => {
  const mp4 = 'https://video.twimg.com/amplify_video/1/vid/a.mp4';
  const media = { video: true, maxDownloadBytes: 20_000_000 };
  const { collector, opened, closed, timeline } = browserCollector(id => detailOf(id, { result: graphTweet(id, [clip(mp4)]) }), media);
  timeline(timelineOf(graphTweet('123', [clip(mp4)])), 'https://evil.example/graphql/x');
  assert.equal((await collector['resolveMedia']('123'))?.[0]?.url, mp4);
  await collector['resolveMedia']('123');
  assert.deepEqual(opened, ['https://x.com/TW527E/status/123'], 'only X\'s own responses count, and the page is opened once');
  assert.equal(closed(), 1);

  for (const failure of ['offline', undefined, new Error('not json'), { errors: [{ message: 'Rate limit exceeded' }] }, detailOf('789', {}), detailOf('789', { result: graphTweet('789', [{ type: 'photo' }]) })]) {
    const failing = browserCollector(() => failure, media);
    assert.equal(await failing.collector['resolveMedia']('789'), undefined);
    await failing.collector['resolveMedia']('789');
    assert.equal(failing.opened.length, 1, 'a failure is not repeated on every scan');
    assert.equal(failing.closed(), 1, 'the extra tab is always closed');
  }
});

test('a photo-only post the page under-rendered gets every photo from X\'s data, video sync on or off', async () => {
  const photos = [1, 2, 3].map(n => ({ type: 'photo', media_url_https: `https://pbs.twimg.com/media/p${n}.jpg`, ext_alt_text: `alt ${n}` }));
  for (const media of [undefined, { video: false, maxDownloadBytes: 1 }, { video: true, maxDownloadBytes: 1 }]) {
    const { collector, timeline } = browserCollector(() => undefined, media);
    timeline(timelineOf(graphTweet('321', photos)));
    const resolved = await collector['resolveAllMedia']('321');
    assert.deepEqual(resolved?.map(item => [item.kind, item.alt]), [['image', 'alt 1'], ['image', 'alt 2'], ['image', 'alt 3']]);
    assert.match(resolved![0]!.url!, /^https:\/\/pbs\.twimg\.com\/media\/p1/);
    // The video-only lookup still declines a photo-only post.
    assert.equal(await collector['resolveMedia']('321'), undefined);
  }
  assert.equal(await browserCollector(id => detailOf(id, { result: graphTweet(id) })).collector['resolveAllMedia']('1'), undefined);
  assert.equal(await browserCollector(() => 'offline').collector['resolveAllMedia']('1'), undefined);
});

test('a quote card resolves to the quoted post, and an unreadable one is reported instead of vanishing silently', async () => {
  const { collector, timeline } = browserCollector(() => undefined);
  const legacy = (id: string, extra: object) => ({ legacy: { id_str: id, full_text: 'look', ...extra } });
  timeline(timelineOf(
    graphTweet('1', [], legacy('1', { quoted_status_id_str: '50', quoted_status_permalink: { expanded: 'https://twitter.com/saba_To_poro/status/50' } })),
    graphTweet('2', [], legacy('2', { quoted_status_id_str: '51', quoted_status_permalink: { expanded: 'https://evil.example/a/status/51' } })),
    graphTweet('3')));
  assert.equal(await collector['resolveQuote']('1'), 'https://x.com/saba_To_poro/status/50');
  assert.equal(await collector['resolveQuote']('2'), 'https://x.com/i/status/51', 'the id alone still links the post');
  assert.deepEqual(collector['notes'], []);
  assert.equal(await collector['resolveQuote']('3'), undefined);
  assert.deepEqual(collector['notes'], ['X post 3 quotes a post whose link could not be read']);
});

test('a post counts as deleted only on X\'s explicit empty answer for that very post', async () => {
  const state = (payload: unknown) => browserCollector(() => payload).collector.postState('100');
  assert.deepEqual(await state(detailOf('100', {})), { state: 'gone' });
  assert.deepEqual(await state(detailOf('100', { result: graphTweet('100') })), { state: 'live' });
  assert.deepEqual(await state(detailOf('100', { result: { __typename: 'TweetWithVisibilityResults', tweet: graphTweet('100') } })), { state: 'live' });
  // Either end of an edit may be the one X nests the version list in.
  assert.deepEqual(await state(detailOf('100', { result: graphTweet('100', [], { edit_control: { edit_tweet_ids: ['100', '105'] } }) })), { state: 'edited', latestId: '105' });
  assert.deepEqual(await state(detailOf('100', { result: graphTweet('100', [], { edit_control: { initial_tweet_id: '90', edit_control_initial: { edit_tweet_ids: ['90', '100'] } } }) })), { state: 'live' });
  // None of these prove a deletion, and removing copies is not something to guess at.
  for (const unclear of ['offline', undefined, {}, { data: {} }, detailOf('999', {}), { ...detailOf('100', {}), errors: [{ message: 'Timeout' }] },
    detailOf('100', { result: { __typename: 'TweetTombstone' } }), { data: { tweetResult: {} } }]) assert.equal(await state(unclear), undefined, JSON.stringify(unclear));

  // An answer remembered from an earlier read must not stand in for a fresh check.
  let deleted = false;
  const { collector, opened, timeline } = browserCollector(id => detailOf(id, deleted ? {} : { result: graphTweet(id) }));
  timeline(timelineOf(graphTweet('100')));
  assert.deepEqual(await collector.postState('100'), { state: 'live' });
  deleted = true;
  assert.deepEqual(await collector.postState('100'), { state: 'gone' });
  assert.equal(opened.length, 2);
});

// The real PDS answers an expired access token with HTTP 400 ExpiredToken; 401 is kept for other servers.
for (const expiredStatus of [400, 401]) test(`Bluesky retains rotated sessions without a persistence callback and retries with the refreshed token (HTTP ${expiredStatus})`, async () => {
  const requests: Array<{ method: string; token?: string }> = [];
  let loginCalls = 0, refreshCalls = 0, createCalls = 0;
  const transport: Transport = { async request(url, options) {
    const method = url.split('/xrpc/')[1];
    requests.push({ method: method ?? 'did', token: options?.headers?.authorization });
    if (!method) return json({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] });
    if (method === 'com.atproto.server.createSession') {
      loginCalls++;
      return json({ did, handle: 'author.example', accessJwt: 'first', refreshJwt: 'refresh-first' });
    }
    if (method === 'com.atproto.server.refreshSession') {
      refreshCalls++;
      assert.equal(options?.headers?.authorization, 'Bearer refresh-first');
      return json({ did, handle: 'author.example', accessJwt: 'second', refreshJwt: 'refresh-second' });
    }
    if (method === 'com.atproto.repo.createRecord') {
      if (++createCalls === 1) return json({ error: 'ExpiredToken', message: 'Token has expired' }, expiredStatus);
      assert.equal(options?.headers?.authorization, 'Bearer second');
      const request = JSON.parse(String(options?.body));
      return json({ uri: `at://${did}/app.bsky.feed.post/${request.rkey}`, cid: 'offline-cid', validationStatus: 'valid' });
    }
    throw new Error('Unexpected request');
  } };
  const client = new BlueskyClient(loadConfig({ BLUESKY_IDENTIFIER: did, BLUESKY_APP_PASSWORD: 'offline' }).bluesky, transport);
  for (const key of ['first-post', 'next-post']) {
    const ref = await client.publish({ key, sourcePostId: key, text: key, media: [] }, { idempotencyKey: key });
    // bsky.app rejects a percent-encoded DID ("Invalid DID or handle").
    assert.ok(ref.url?.startsWith(`https://bsky.app/profile/${did}/post/`), ref.url);
  }
  assert.equal(loginCalls, 1);
  assert.equal(refreshCalls, 1);
  assert.equal(createCalls, 3);
  assert.equal(requests.at(-1)!.token, 'Bearer second');
});

test('the Bluesky collector reads a gallery of photos like an images embed, alone or beside a quote', async () => {
  const photo = (i: number) => ({ $type: 'app.bsky.embed.gallery#image', alt: `alt ${i}`, aspectRatio: { width: 4, height: 3 },
    image: { $type: 'blob', ref: { $link: `bafy${i}` }, mimeType: 'image/jpeg', size: 100 + i } });
  const shown = (i: number) => ({ $type: 'app.bsky.embed.gallery#viewImage', alt: `alt ${i}`, aspectRatio: { width: 4, height: 3 },
    thumbnail: `https://cdn.example/thumb/${i}.jpg`, fullsize: `https://cdn.example/full/${i}.jpg` });
  const gallery = { $type: 'app.bsky.embed.gallery', items: Array.from({ length: 7 }, (_, i) => photo(i)) };
  const galleryView = { $type: 'app.bsky.embed.gallery#view', items: Array.from({ length: 7 }, (_, i) => shown(i)) };
  const quoted = { uri: `at://${did}/app.bsky.feed.post/older`, cid: 'older-cid' };
  const entry = (rkey: string, embed: unknown, view: unknown) => ({ post: { uri: `at://${did}/app.bsky.feed.post/${rkey}`, cid: 'offline-cid',
    author: { did, labels: [] }, labels: [], embed: view, record: { $type: 'app.bsky.feed.post', text: 'body', createdAt: instant, embed } } });
  const transport: Transport = { async request(url) {
    if (url.endsWith('/.well-known/did.json')) return json({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] });
    return json({ feed: [
      entry('plain', gallery, galleryView),
      entry('quote', { $type: 'app.bsky.embed.recordWithMedia', record: { $type: 'app.bsky.embed.record', record: quoted }, media: gallery },
        { $type: 'app.bsky.embed.recordWithMedia#view', record: { $type: 'app.bsky.embed.record#view', record: {} }, media: galleryView }),
      // An untyped gallery item is not the #image the lexicon allows, so the post is held as incomplete.
      entry('untyped', { ...gallery, items: gallery.items.map(({ $type, ...item }) => item) }, galleryView),
    ] });
  } };
  const snapshot = await new BlueskyClient(loadConfig({ BLUESKY_IDENTIFIER: did }).bluesky, transport).collect('2026-09-01T00:00:00.000Z');
  const byId = new Map(snapshot.posts.map(post => [post.id.split('/').at(-1)!, post]));
  for (const id of ['plain', 'quote']) {
    const post = byId.get(id)!;
    assert.equal(post.metadataComplete, true, id);
    assert.deepEqual(post.attachments.map(a => [a.kind, a.alt, a.url, a.width, a.height]),
      Array.from({ length: 7 }, (_, i) => ['image', `alt ${i}`, `https://cdn.example/full/${i}.jpg`, 4, 3]), id);
  }
  assert.ok(byId.get('quote')!.quoteUrl);
  assert.equal(byId.get('untyped')!.metadataComplete, false);
});

test('native collectors retain their three-page bound and refuse an uncovered backlog', async () => {
  for (const platform of ['bluesky', 'sharkey'] as const) {
    let pages = 0;
    const transport: Transport = { async request(url, options) {
      if (url.endsWith('/.well-known/did.json')) return json({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] });
      if (url.endsWith('/users/show')) return json({ id: 'owner', username: 'owner', host: null });
      pages++;
      if (platform === 'bluesky') {
        assert.equal(new URL(url).searchParams.get('cursor'), pages === 1 ? null : String(pages - 1));
        return json({ cursor: String(pages), feed: [{ post: { uri: `at://${did}/app.bsky.feed.post/post${pages}`, cid: 'offline-cid',
          author: { did, labels: [] }, labels: [], record: { $type: 'app.bsky.feed.post', text: 'body', createdAt: instant } } }] });
      }
      const body = JSON.parse(String(options?.body));
      assert.equal(body.untilId, pages === 1 ? undefined : `note${(pages - 1) * 100 - 1}`);
      assert.equal(body.sinceId, undefined);
      return json(Array.from({ length: 100 }, (_, i) => ({ id: `note${(pages - 1) * 100 + i}`, userId: 'owner', user: { id: 'owner', host: null },
        text: 'body', createdAt: instant, cw: null, replyId: null, renoteId: null, files: [], localOnly: false, visibility: 'public' })));
    } };
    const config = loadConfig({ BLUESKY_IDENTIFIER: did, SHARKEY_USERNAME: 'owner' });
    const client = platform === 'bluesky' ? new BlueskyClient(config.bluesky, transport) : new SharkeyClient(config.sharkey, transport);
    const snapshot = await client.collect('2026-09-23T00:00:00.000Z');
    assert.equal(pages, 3);
    assert.equal(snapshot.complete, false);
    assert.ok(snapshot.warnings.some(warning => /page budget/.test(warning)));
  }
});

test('native collectors only warn about incomplete posts newer than the last scan', async () => {
  const since = '2026-09-23T00:00:00.000Z';
  for (const platform of ['bluesky', 'sharkey'] as const) {
    const transport: Transport = { async request(url) {
      if (url.endsWith('/.well-known/did.json')) return json({ id: did, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] });
      if (url.endsWith('/users/show')) return json({ id: 'owner', username: 'owner', host: null });
      // Both posts are incomplete (unknown embed / fileIds pointing at a deleted drive file); only the new one should warn.
      if (platform === 'bluesky') return json({ feed: [instant, '2023-07-29T00:00:00.000Z'].map((createdAt, i) => ({ post: { uri: `at://${did}/app.bsky.feed.post/p${i}`, cid: 'offline-cid',
        author: { did, labels: [] }, labels: [], embed: {}, record: { $type: 'app.bsky.feed.post', text: 'body', createdAt } } })) });
      return json([instant, '2023-07-29T00:00:00.000Z'].map((createdAt, i) => ({ id: `note${i}`, userId: 'owner', user: { id: 'owner', host: null },
        text: 'body', createdAt, cw: null, replyId: null, renoteId: null, files: [], fileIds: ['gone'], localOnly: false, visibility: 'public' })));
    } };
    const config = loadConfig({ BLUESKY_IDENTIFIER: did, SHARKEY_USERNAME: 'owner' });
    const client = platform === 'bluesky' ? new BlueskyClient(config.bluesky, transport) : new SharkeyClient(config.sharkey, transport);
    assert.equal((await client.collect(since)).warnings.length, 1, platform);
    const old = await client.collect(instant);
    assert.deepEqual(old.warnings, [], platform);
    assert.equal(old.complete, true, platform);
  }
});

test('an X long post reads its full text once from its own status page, and fails loudly when it cannot', async () => {
  const visits: string[] = []; let closed = 0; let html = '<span>full long text</span>';
  const focal = { filter: () => focal, first: () => focal, async waitFor() {}, evaluate: async () => ({ html, truncated: false }) };
  const tab = { async route() {}, async goto(url: string) { visits.push(url); }, locator: () => focal, async close() { closed++; } };
  const article = { page: () => ({ context: () => ({ newPage: async () => tab }) }) };
  const collector = new XCollector(loadConfig({ X_HANDLE: 'TW527E' }).x);
  const read = (id: string): Promise<string> => collector['fullTextHtml'](article as never, id);
  assert.equal(await read('42'), '<span>full long text</span>');
  assert.equal(await read('42'), '<span>full long text</span>');
  assert.deepEqual(visits, ['https://x.com/TW527E/status/42'], 'cached after the first read');
  html = '';
  await assert.rejects(read('43'), /full text could not be read/);
  assert.equal(closed, 2, 'the extra tab is always closed');
});
