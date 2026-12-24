import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { Engine, Worker, collectCycle } from '../src/engine.js';
import { readableEvent } from '../src/labels.js';
import { renderNativeMentions } from '../src/mentions.js';
import { PlatformError } from '../src/platforms/parse.js';
import { Store } from '../src/store.js';
import { plainMfm, splitForX, xLength } from '../src/text.js';
import { PLATFORMS, type Collector, type Destination, type PublishPart, type Publisher, type SourcePost, type Transport } from '../src/types.js';

const start = Date.parse('2026-12-01T00:00:00.000Z');
const at = (seconds: number): string => new Date(start + seconds * 1000).toISOString();
const offline: Transport = { async request() { throw new Error('Network is unavailable in tests'); } };
const everything = {
  APP_MODE: 'live', SOURCES: PLATFORMS.join(','), DESTINATIONS: PLATFORMS.join(','), X_ENABLED: 'true', X_PUBLISH: 'true', X_HANDLE: 'me',
  BLUESKY_ENABLED: 'true', SHARKEY_ENABLED: 'true', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'offline', TELEGRAM_OWNER_ID: '1',
  TELEGRAM_PRIVATE_CHAT_ID: '1', TELEGRAM_PUBLIC_CHAT_ID: '-1001234567890', TELEGRAM_POLL_COMMANDS: 'true',
  ARGON_ENABLED: 'true', ARGON_URL: 'https://blog.example.com', ARGON_USERNAME: 'me', ARGON_APP_PASSWORD: 'offline',
};

/** Five pretend platforms. Whatever is delivered to one of them shows up there on the next scan, as on the real ones. */
function world(t: TestContext, env: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-sync-'));
  const config = loadConfig({ DATA_DIR: directory, THREAD_WINDOW_SECONDS: '60', THREAD_SETTLE_SECONDS: '30', ...everything, ...env });
  const store = new Store(':memory:');
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  const shown = new Map<Destination, SourcePost[]>(PLATFORMS.map(p => [p, []]));
  const sent: Array<{ to: Destination; part: PublishPart; parent?: string }> = [], removed: string[] = [];
  let serial = 1000, now = at(0), duringDelivery: ((to: Destination) => Promise<void>) | undefined, failWith: ((to: Destination) => Error | undefined) | undefined;

  const post = (platform: Destination, text: string, extra: Partial<SourcePost> = {}): SourcePost => {
    const n = ++serial;
    const made: SourcePost = {
      platform, id: platform === 'telegram' ? `-1001234567890:${n}` : platform === 'argon' ? `shuoshuo/${n}` : platform === 'bluesky' ? `at://did:plc:me/app.bsky.feed.post/${n}` : String(n),
      authorId: 'me', createdAt: now, text, url: `https://${platform}.example/${n}`, replyToId: null, replyToAuthorId: null, relationKnown: true, visibility: 'public', attachments: [], metadataComplete: true, ...extra,
    };
    shown.get(platform)!.push(made);
    return made;
  };
  const publishers = new Map<Destination, Publisher>(PLATFORMS.map(to => [to, {
    destination: to,
    async publish(part, context) {
      if (context.audience === 'private') return { id: 'notice', messageIds: [++serial], chatId: '1' };
      const error = failWith?.(to);
      if (error) throw error;
      sent.push({ to, part, ...(context.parent ? { parent: context.parent.id } : {}) });
      const copy = post(to, part.text, context.parent ? { replyToId: context.parent.id, replyToAuthorId: 'me' } : {});
      await duringDelivery?.(to);
      return to === 'telegram' ? { id: String(serial), messageIds: [serial], chatId: '-1001234567890' } : { id: to === 'argon' ? String(serial) : copy.id };
    },
    async retract(ref) { removed.push(to); shown.set(to, shown.get(to)!.filter(p => !p.id.endsWith(ref.id.split('/').at(-1)!))); },
  } satisfies Publisher]));
  const collectors = PLATFORMS.map((platform): Collector => ({
    platform,
    async collect() { return { platform, accountId: 'me', posts: [...shown.get(platform)!], fetchedAt: now, complete: true, warnings: [] }; },
    ...(platform === 'telegram' ? {} : { async postState(id: string) { return { state: shown.get(platform)!.some(p => p.id === id) ? 'live' as const : 'gone' as const }; } }),
  }));
  const engine = new Engine(store, config, offline, async (id, platform) => collectors.find(c => c.platform === platform)?.postState?.(id));
  const worker = new Worker(engine, publishers);
  const scan = () => collectCycle(engine, collectors, now);
  const cycle = async (seconds: number): Promise<void> => { now = at(seconds); await scan(); engine.sealReady(now); await worker.run(now); };
  return {
    config, store, engine, worker, shown, sent, removed, post, cycle, scan,
    when: (seconds: number) => { now = at(seconds); },
    onDelivery: (run: typeof duringDelivery) => { duringDelivery = run; },
    fail: (run: typeof failWith) => { failWith = run; },
    counts: () => Object.fromEntries(PLATFORMS.map(p => [p, shown.get(p)!.length])),
    to: (destination: Destination) => sent.filter(s => s.to === destination),
  };
}

test('a post made on any platform reaches every other one exactly once, and the copies never travel on', async t => {
  for (const origin of PLATFORMS) {
    const w = world(t);
    w.post('x', 'an old post so the deletion check has something live to look at');
    await w.cycle(0);
    w.when(10);
    w.post(origin, `written on ${origin}, long enough to be told apart`);
    for (let i = 1; i <= 12; i++) await w.cycle(i * 60);
    assert.deepEqual(w.sent.map(s => s.to).filter((to, i, all) => all.indexOf(to) === i).sort(), PLATFORMS.filter(p => p !== origin).sort(), `from ${origin}`);
    assert.equal(w.to(origin).length, 0, 'never sent back to where it came from');
    for (const destination of PLATFORMS) if (destination !== origin && destination !== 'bluesky') assert.equal(w.to(destination).length, 1, `${origin} to ${destination}`);
    assert.equal(w.store.jobs(100).filter(job => job.kind === 'publish').length, PLATFORMS.length - 1, 'one job per other platform and nothing from the copies');
    assert.deepEqual(w.store.jobs(100).filter(job => job.kind === 'reminder'), [], 'X is posted to, so there is nothing to remind about');
  }
});

test('threads stay threads on the way out of another platform', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  const root = w.post('sharkey', 'first part of a thread written on Sharkey');
  w.when(20);
  w.post('sharkey', 'second part of a thread written on Sharkey', { replyToId: root.id, replyToAuthorId: 'me' });
  for (let i = 1; i <= 5; i++) await w.cycle(i * 60);
  const onX = w.to('x');
  assert.deepEqual(onX.map(s => s.part.text), ['first part of a thread written on Sharkey', 'second part of a thread written on Sharkey']);
  assert.equal(onX[1]!.parent, w.shown.get('x')![0]!.id);
  assert.equal(w.to('argon').length, 1, 'a thread is one 說說');
});

test('copies say which platform the original is on, except on X', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  w.post('argon', 'a 說說 that goes everywhere else');
  for (let i = 1; i <= 4; i++) await w.cycle(i * 60);
  assert.match(w.to('sharkey')[0]!.part.text, /Argon 說說 原文/);
  assert.equal(w.to('telegram')[0]!.part.sourceName, 'Argon 說說');
  assert.match(w.to('bluesky').at(-1)!.part.text, /Argon 說說 原文/);
  assert.equal(w.to('x')[0]!.part.text, 'a 說說 that goes everywhere else');
});

test('a copy seen before its delivery has been recorded is left alone until it has', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  w.post('sharkey', 'seen while it is still going out');
  await w.cycle(60);
  w.onDelivery(async () => { await w.scan(); });
  for (let i = 2; i <= 6; i++) await w.cycle(i * 60);
  assert.equal(w.store.jobs(100).filter(job => job.kind === 'publish').length, 4);
  assert.equal(w.to('x').length, 1);
});

test('the same words posted by hand on two platforms go to the remaining ones once', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  w.post('bluesky', 'I pasted this very sentence into two apps myself');
  w.when(25);
  w.post('sharkey', 'I pasted this very sentence into two apps myself');
  for (let i = 1; i <= 8; i++) await w.cycle(i * 60);
  assert.deepEqual([w.to('bluesky').length, w.to('sharkey').length], [0, 0], 'both already have it');
  assert.deepEqual([w.to('x').length, w.to('telegram').length, w.to('argon').length], [1, 1, 1]);
});

test('deleting the original removes the copies, wherever it was written', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  const original = w.post('bluesky', 'a post I will regret and delete later on');
  for (let i = 1; i <= 4; i++) await w.cycle(i * 60);
  assert.equal(w.to('x').length, 1);
  w.shown.set('bluesky', w.shown.get('bluesky')!.filter(p => p.id !== original.id));
  for (let hour = 1; hour <= 30; hour++) await w.cycle(hour * 3600);
  assert.deepEqual([...new Set(w.removed)].sort(), ['argon', 'sharkey', 'telegram', 'x']);
  assert.deepEqual(w.counts(), { x: 0, bluesky: 0, sharkey: 0, telegram: 0, argon: 0 });
  const texts = w.store.events(500).map(e => readableEvent(e.message));
  assert.ok(texts.some(text => text?.startsWith('Bluesky 原文') && text.includes('已刪除')));
  assert.ok(texts.includes('X：已刪除 Bluesky 原文已刪的副本'));
});

test('without automatic posting, a post from elsewhere brings a reminder with a ready-made X compose link', async t => {
  const w = world(t, { DESTINATIONS: 'bluesky,sharkey,telegram', X_PUBLISH: 'false' });
  await w.cycle(0);
  w.when(10);
  w.post('sharkey', 'please also put this on X');
  for (let i = 1; i <= 3; i++) await w.cycle(i * 60);
  const reminder = w.store.jobs(100).find(job => job.kind === 'reminder')!;
  const [notice] = await w.engine.parts(reminder, at(190));
  assert.match(notice!.buttons!.find(b => b.url)!.url!, /^https:\/\/x\.com\/intent\/post\?text=please%20also/);
});

test('the default is what it always was: only X is synced', async t => {
  const w = world(t, { SOURCES: '', DESTINATIONS: 'bluesky,sharkey,telegram', X_PUBLISH: 'false' });
  await w.cycle(0);
  w.when(10);
  w.post('bluesky', 'written on Bluesky, stays there');
  w.post('x', 'written on X, goes everywhere');
  for (let i = 1; i <= 4; i++) await w.cycle(i * 60);
  assert.deepEqual(w.store.jobs(100).filter(job => job.kind === 'publish').map(job => job.aggregateId.split(':')[0]), ['x', 'x', 'x']);
});

test('past the daily limit posts to X wait; the other platforms do not', async t => {
  const w = world(t, { X_PUBLISH_DAILY_LIMIT: '1' });
  await w.cycle(0);
  w.when(10);
  w.post('bluesky', 'first of two unrelated posts about gardening');
  w.post('bluesky', 'second one, this time on railway timetables');
  for (let i = 1; i <= 5; i++) await w.cycle(i * 60);
  assert.deepEqual([w.to('x').length, w.to('sharkey').length], [1, 2]);
  assert.ok(w.store.jobs(100).some(job => job.destination === 'x' && job.error === 'x_daily_limit' && job.state === 'pending'));
  await w.cycle(26 * 3600);
  assert.equal(w.to('x').length, 2);
});

test('when X refuses, nothing more is posted there for a day', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  w.post('bluesky', 'first of two unrelated posts about gardening');
  w.post('bluesky', 'second one, this time on railway timetables');
  let asked = 0;
  w.fail(to => { if (to !== 'x') return undefined; asked++; return new PlatformError('X: the post was refused (226)', { status: 200, code: 'X_REFUSED', transient: true, retryAfter: 86400 }); });
  for (let i = 1; i <= 30; i++) await w.cycle(i * 60);
  assert.equal(asked, 1);
  assert.equal(w.to('sharkey').length, 2);
  assert.ok(w.store.events(200).some(e => e.level === 'error' && readableEvent(e.message)?.startsWith('X 拒絕了自動發文')));
  w.fail(undefined);
  await w.cycle(2 * 86400);
  assert.equal(w.to('x').length, 2);
});

test('sources and destinations are checked when the settings are read', () => {
  const load = (env: Record<string, string>) => loadConfig({ ...everything, ...env });
  assert.throws(() => load({ X_PUBLISH: 'false' }), /X_ENABLED and X_PUBLISH/);
  assert.throws(() => load({ SOURCES: 'argon', ARGON_ENABLED: 'false', DESTINATIONS: 'bluesky' }), /ARGON_ENABLED/);
  assert.throws(() => load({ TELEGRAM_POLL_COMMANDS: 'false' }), /TELEGRAM_POLL_COMMANDS/);
  assert.throws(() => load({ SOURCES: 'mastodon' }));
  assert.deepEqual(load({ SOURCES: 'x, bluesky,x' }).sources, ['x', 'bluesky']);
});

test('a name from one platform never tags a stranger on another', () => {
  const mappings = new Map([['alice_x', { bluesky: 'alice.bsky.social', sharkey: 'alice@dvd.chat' }]]);
  const render = (platform: Destination, text: string, to: Destination): string =>
    renderNativeMentions({ platform, text } as SourcePost, text, to, mappings, 'dvd.chat').text;
  assert.equal(render('bluesky', 'hi @alice.bsky.social and @bob.example.com', 'x'), 'hi @alice_x and bob.example.com');
  assert.equal(render('sharkey', 'hi @alice and @bob', 'bluesky'), 'hi @alice.bsky.social and bob@dvd.chat');
  assert.equal(render('telegram', 'hi @bobby_t', 'x'), 'hi t.me/bobby_t');
  assert.equal(render('bluesky', 'mail me@example.com', 'x'), 'mail me@example.com');
});

test('long text is split the way X counts, and markup from Sharkey is dropped', () => {
  for (const text of ['中文'.repeat(200), 'word '.repeat(150).trim(), `${'前言。'.repeat(60)}https://example.com/${'a'.repeat(300)} 結尾`]) {
    const chunks = splitForX(text);
    assert.ok(chunks.length > 1 && chunks.every(chunk => xLength(chunk) <= 280));
    assert.equal(chunks.join('').replace(/\s/g, ''), text.replace(/\s/g, ''));
  }
  assert.equal(plainMfm('**bold** $[x2 big] ?[label](https://example.com/a) <small>s</small>'), 'bold big label https://example.com/a s');
});

test('each X thread part uses a daily slot and resumes from the previous receipt', async t => {
  const w = world(t, { X_PUBLISH_DAILY_LIMIT: '1' });
  await w.cycle(0);
  w.when(10);
  const root = w.post('sharkey', 'first message');
  w.post('sharkey', 'a reply', { replyToId: root.id, replyToAuthorId: 'me' });
  await w.cycle(60);
  await w.cycle(120);
  assert.deepEqual(w.to('x').map(item => item.part.text), ['first message']);
  await w.cycle(26 * 3600);
  assert.deepEqual(w.to('x').map(item => item.part.text), ['first message', 'a reply']);
  assert.equal(w.to('x')[1]!.parent, w.shown.get('x')![0]!.id);
});

test('removing X from destinations also stops an old queued post', async t => {
  const w = world(t);
  w.engine.schedule({ text: 'do not send', destinations: ['x', 'telegram'], dueAt: at(120) }, at(0));
  w.config.destinations = ['sharkey'];
  await w.cycle(120);
  assert.equal(w.to('x').length, 0);
  assert.equal(w.to('telegram').length, 0);
  assert.equal(w.store.jobs()[0]!.state, 'failed');
});

test('a Telegram copy collected during delivery waits for its receipt, including when the source was scheduled', async t => {
  const w = world(t);
  await w.cycle(0);
  w.engine.schedule({ text: 'scheduled elsewhere', destinations: ['telegram'], dueAt: at(60) }, at(0));
  w.onDelivery(async () => { await w.scan(); });
  await w.cycle(60);
  const copy = w.shown.get('telegram')![0]!;
  assert.equal(w.store.getPost('telegram', copy.id), undefined);
  await w.cycle(120);
  assert.equal(w.store.getPost('telegram', copy.id)?.reason, 'outbound_known');
});

test('a manual copy cancels an automatic delivery still waiting for a free X slot', async t => {
  const w = world(t, { X_PUBLISH_DAILY_LIMIT: '1' });
  await w.cycle(0);
  w.when(10);
  w.post('bluesky', 'a long story about strawberries');
  const text = 'the second post about electric trains';
  w.post('bluesky', text);
  await w.cycle(60);
  await w.cycle(120);
  assert.equal(w.to('x').length, 1);
  w.when(130);
  w.post('x', text);
  await w.cycle(180);
  await w.cycle(240);
  await w.cycle(26 * 3600);
  assert.equal(w.to('x').length, 1);
});

test('a source made private before sealing never sends its earlier public version', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  const post = w.post('sharkey', 'shortly to be hidden');
  await w.cycle(60);
  post.visibility = 'restricted';
  await w.cycle(120);
  assert.equal(w.sent.length, 0);
  assert.throws(() => w.engine.action('approve', 'sharkey:' + post.id), /private/);
});

test('an edit before sealing also refreshes content warnings, even with unchanged text', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  const post = w.post('sharkey', 'spoiler for the last episode');
  await w.cycle(60);
  post.cw = 'spoiler';
  await w.cycle(120);
  assert.equal(w.to('telegram')[0]!.part.cw, 'spoiler');
});

test('late X edit history ties a new id back to a delivery receipt', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  w.post('sharkey', 'an original to be sent to X');
  await w.cycle(60);
  await w.cycle(120);
  const copy = w.shown.get('x')!.pop()!;
  w.when(130);
  const updated = w.post('x', 'rewritten by the owner on X');
  await w.cycle(180);
  updated.earlierVersions = [copy.id];
  await w.cycle(240);
  assert.equal(w.store.jobs(100).filter(j => j.aggregateId === 'x:' + updated.id && j.kind === 'publish').length, 0);
});

test('withdrawal cannot delete another source with the same external id', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  w.post('x', 'fresh water and flowers', { id: '772' });
  w.post('sharkey', 'planes and mountain ranges', { id: '772' });
  await w.cycle(60);
  await w.cycle(120);
  assert.equal(w.to('telegram').length, 2);
  w.engine.action('retract', 'x:772', at(130));
  await w.cycle(180);
  assert.equal(w.shown.get('telegram')!.length, 1);
  assert.equal(w.shown.get('telegram')![0]!.text, 'planes and mountain ranges');
});

test('an X refusal while deleting a copy also stops new X posts', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  const post = w.post('sharkey', 'first post to send to X');
  await w.cycle(60);
  await w.cycle(120);
  w.worker.publishers.get('x')!.retract = async () => { throw new PlatformError('refused', { code: 'X_REFUSED', transient: true, retryAfter: 86400 }); };
  w.engine.action('retract', 'sharkey:' + post.id, at(130));
  w.engine.schedule({ text: 'next post', destinations: ['x'], dueAt: at(150) }, at(130));
  await w.cycle(180);
  assert.equal(w.to('x').length, 1);
  assert.ok(w.store.jobs().some(job => job.error === 'x_refused'));
});

test('turning a source off stops the posts still waiting from there, and no others', async t => {
  const w = world(t);
  await w.cycle(0);
  w.when(10);
  const off = w.post('bluesky', 'written a moment too late'), stays = w.post('sharkey', 'still synced');
  await w.cycle(20);
  w.config.sources = w.config.sources.filter(source => source !== 'bluesky');
  await w.cycle(300);
  assert.deepEqual([w.store.getPost('bluesky', off.id)?.reason, w.store.getPost('sharkey', stays.id)?.classification], ['source_turned_off', 'ready']);
  assert.equal(w.sent.filter(s => s.part.text.includes('too late')).length, 0);
  assert.equal(w.sent.filter(s => s.part.text.includes('still synced')).length, 4);
  assert.equal(readableEvent(w.store.events(50).find(e => /batch dropped/.test(e.message))!.message), '你關掉了 Bluesky 的接收，還沒發出的貼文不發了');
});

test('a source that is turned on again starts from that moment, but an outage is caught up with', async t => {
  const w = world(t);
  w.engine.startSources(at(0));
  await w.cycle(0);
  w.config.sources = w.config.sources.filter(source => source !== 'argon');
  w.engine.startSources(at(10));
  w.when(20);
  const between = w.post('argon', 'only for my blog');
  w.config.sources = [...w.config.sources, 'argon'];
  w.engine.startSources(at(1000));
  w.when(1010);
  const after = w.post('argon', 'for everyone');
  await w.cycle(1020);
  assert.equal(w.store.getPost('argon', between.id)?.classification, 'baseline');
  assert.equal(w.store.getPost('argon', after.id)?.classification, 'collecting');

  w.when(2000);
  const down = w.post('bluesky', 'while the service was down');
  w.engine.startSources(at(3000));
  await w.cycle(3010);
  assert.equal(w.store.getPost('bluesky', down.id)?.classification, 'collecting', 'restarting is not turning on');
});

test('turning off a destination between thread parts stops at the last receipt', async t => {
  const w = world(t);
  w.engine.schedule({ text: 'first', thread: [{ text: 'second' }], destinations: ['telegram'], dueAt: at(1) }, at(0));
  w.onDelivery(async () => { w.config.destinations = []; });
  await w.cycle(2);
  assert.equal(w.sent.length, 1);
  const job = w.store.jobs()[0]!;
  assert.equal(job.state, 'failed');
  w.config.destinations = ['telegram'];
  w.engine.action('retry', job.id, at(3));
  await w.cycle(4);
  assert.deepEqual(w.sent.map(s => s.part.text), ['first', 'second']);
});

test('turning a source on before its first successful read keeps new posts', async t => {
  const w = world(t, { SOURCES: 'x' });
  w.engine.startSources(at(0));
  w.when(1); w.post('argon', 'before');
  w.config.sources.push('argon');
  w.engine.startSources(at(2));
  w.when(3); const post = w.post('argon', 'after');
  await w.cycle(4);
  assert.equal(w.store.getPost('argon', post.id)?.classification, 'collecting');
});

test('an interactive login waits for deliveries started by a control and holds new ones', async t => {
  const w = world(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), signedIn = Promise.withResolvers<void>();
  w.engine.schedule({ text: 'first', dueAt: at(0), destinations: ['x'] }, at(0));
  w.onDelivery(async () => { entered.resolve(); await release.promise; });
  const sending = w.worker.run(at(1));
  await entered.promise;
  let signingIn = false;
  const login = w.worker.duringLogin(async () => { signingIn = true; await signedIn.promise; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(signingIn, false);
  release.resolve();
  await sending;
  assert.equal(signingIn, true);
  w.engine.schedule({ text: 'next', dueAt: at(2), destinations: ['x'] }, at(2));
  assert.equal(await w.worker.run(at(3)), 0);
  signedIn.resolve(); await login;
  assert.equal(await w.worker.run(at(4)), 1);
});
