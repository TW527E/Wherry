import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createRuntime, createWeb } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Engine, Worker, collectCycle } from '../src/engine.js';
import { readableEvent } from '../src/labels.js';
import { hash, saveUpload } from '../src/media.js';
import { ArgonClient } from '../src/platforms/argon.js';
import { SharkeyClient } from '../src/platforms/sharkey.js';
import { readPageTweets } from '../src/platforms/x-page-data.js';
import { XCollector } from '../src/platforms/x.js';
import { Store } from '../src/store.js';
import { TelegramNotifications, handleCallback } from '../src/telegram-notifications.js';
import type { Attachment, Collector, Destination, PublishContext, PublishPart, Publisher, RemoteRef, SourcePost, SourceSnapshot, Transport, XPostState } from '../src/types.js';

const base = Date.parse('2026-12-01T01:00:00.000Z');
const at = (seconds: number): string => new Date(base + seconds * 1000).toISOString();
const idAt = (seconds: number): string => String((BigInt(base + seconds * 1000) - 1288834974657n) << 22n);
const post = (seconds: number, text: string, extra: Partial<SourcePost> = {}): SourcePost => ({
  platform: 'x', id: idAt(seconds), authorId: 'owner', createdAt: at(seconds), text, url: `https://x.com/owner/status/${idAt(seconds)}`,
  replyToId: null, relationKnown: true, visibility: 'public', attachments: [], metadataComplete: true, ...extra });
const replyTo = (parent: SourcePost): Partial<SourcePost> => ({ replyToId: parent.id, replyToAuthorId: 'owner' });
const edit = (seconds: number, text: string, from: SourcePost, extra: Partial<SourcePost> = {}): SourcePost =>
  post(seconds, text, { earlierVersions: [...from.earlierVersions ?? [], from.id], replyToId: from.replyToId, replyToAuthorId: from.replyToAuthorId, ...extra });
const key = (of: SourcePost): string => `x:${of.id}`;
const snapshot = (posts: SourcePost[], seconds: number, platform: SourceSnapshot['platform'] = 'x'): SourceSnapshot =>
  ({ platform, accountId: 'owner', posts, fetchedAt: at(seconds), warnings: [], complete: true });
const json = (body: unknown, status = 200) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(body)) });
const jpg = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#f00' } }).jpeg().toBuffer();
const picture: Attachment = { kind: 'image', alt: 'red', url: 'https://pbs.twimg.com/media/red.jpg' };
const transport: Transport = { async request(url) { if (url === picture.url) return { status: 200, headers: {}, body: jpg }; throw new Error('offline'); } };
const scratch = mkdtempSync(join(tmpdir(), 'wherry-review-'));
test.after(() => rmSync(scratch, { recursive: true, force: true }));
let cases = 0;
const settings = (destinations: string) => loadConfig({ DATA_DIR: join(scratch, String(++cases)), APP_MODE: 'live', DESTINATIONS: destinations, X_HANDLE: 'owner', X_ENABLED: 'true',
  TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'offline', TELEGRAM_OWNER_ID: '1', TELEGRAM_PUBLIC_CHAT_ID: '-100123',
  BLUESKY_ENABLED: 'true', SHARKEY_ENABLED: 'true', SHARKEY_TOKEN: 'offline', ARGON_ENABLED: 'true', ARGON_URL: 'https://blog.example' });

/** One destination whose wall holds what readers can currently see. */
function setup(destination: Destination = 'telegram', destinations: string = destination) {
  const config = settings(destinations), store = new Store(':memory:');
  const states = new Map<string, XPostState | undefined>(), wall = new Map<string, string>();
  const engine = new Engine(store, config, transport, async id => states.has(id) ? states.get(id) : { state: 'live' });
  engine.ingest(snapshot([], -100), at(-100));
  let sent = 0;
  const publisher: Publisher = { destination,
    async publish(part: PublishPart, _context: PublishContext): Promise<RemoteRef> {
      const ref = { id: `r${++sent}`, chatId: '-100123', messageIds: [sent], sentAt: at(900) };
      if (!part.isFooter) wall.set(ref.id, part.text);
      return ref;
    },
    async retract(ref) { wall.delete(ref.id); },
    async edit(ref, part) { wall.set(ref.id, part.text); return ref; } };
  const worker = new Worker(engine, new Map([[destination, publisher]]));
  const scan = async (posts: SourcePost[], seconds: number) => {
    await collectCycle(engine, [{ platform: 'x', async collect() { return snapshot(posts, seconds); } } as unknown as Collector], at(seconds));
    for (const platform of ['bluesky', 'sharkey'] as const) engine.ingest(snapshot([], seconds, platform), at(seconds));
    engine.sealReady(at(seconds));
  };
  const cycle = async (posts: SourcePost[], seconds: number) => { await scan(posts, seconds); await worker.run(at(seconds + 1)); };
  return { config, store, states, wall, engine, publisher, worker, scan, cycle, shown: () => [...wall.values()] };
}
const a = post(0, 'A');

test('the text from before an edit is never published when a stale timeline shows it late', async () => {
  const b = edit(50, 'B', a), c = edit(100, 'C', b);
  const first = setup();
  await first.cycle([b], 60); await first.cycle([b, a], 100); await first.cycle([b], 900);
  assert.deepEqual(first.shown(), ['B']);
  const middle = setup();
  await middle.cycle([a], 20); await middle.cycle([c], 130); await middle.cycle([b, c], 200); await middle.cycle([c], 900);
  assert.deepEqual(middle.shown(), ['C']);
});

test('what the owner decided about any version holds for the last one', async () => {
  const between = setup();
  await between.scan([a], 20);
  between.engine.action('skip', key(a), at(30));
  const b = post(50, 'B');
  await between.scan([b], 60);
  await between.scan([edit(100, 'C', { ...b, earlierVersions: [a.id] })], 130); await between.cycle([], 900);
  assert.deepEqual(between.shown(), []);
  const late = setup();
  await late.scan([a], 10);
  late.engine.action('skip', key(a), at(20));
  await late.scan([post(900, 'B')], 930); await late.scan([post(900, 'B')], 1750);
  await late.scan([edit(900, 'B', a)], 1800); await late.worker.run(at(1900));
  assert.deepEqual(late.shown(), [], 'queued, but not out yet');
});

test('a reply collected before the post above it joins the thread once that post appears', async () => {
  const q = setup(), reply = post(50, 'R', replyTo(a));
  await q.cycle([reply], 60); await q.cycle([a, reply], 80); await q.cycle([a, reply], 900);
  assert.deepEqual(q.shown(), ['A', 'R']);
});

test('approving is all or nothing', async () => {
  const q = setup('telegram', 'bluesky,sharkey,telegram,argon');
  await q.scan([a], 10);
  q.store.db.exec("CREATE TRIGGER stop BEFORE INSERT ON jobs WHEN NEW.destination='sharkey' BEGIN SELECT RAISE(ABORT,'stop'); END;");
  assert.throws(() => q.engine.action('approve', key(a), at(30)));
  assert.equal(q.store.getBatch(key(a))!.state, 'open');
  assert.equal(q.store.jobs().length, 0);
});

test('the published copy stays up until the edited version is out', async () => {
  const q = setup('bluesky'), long = post(900, 'L'.repeat(400));
  await q.cycle([a], 15); await q.cycle([a], 890);
  q.states.set(a.id, { state: 'edited', latestId: long.id });
  await q.cycle([long], 950);
  q.engine.setPaused(true);
  q.engine.action('approve', key(long), at(1000));
  await q.cycle([long], 1500);
  assert.deepEqual(q.shown(), ['A']);
  q.engine.setPaused(false);
  await q.worker.run(at(1600));
  for (const seconds of [2500, 4000]) await q.cycle([long], seconds);
  assert.ok(!q.shown().includes('A') && q.shown().join('').includes('LLL'));
});

test('a reply deleted on X while the thread is going out is not sent', async () => {
  const q = setup(), reply = post(10, 'R', replyTo(a)), publish = q.publisher.publish;
  await q.scan([a, reply], 20); await q.scan([a, reply], 890);
  q.publisher.publish = async (part, context) => {
    const ref = await publish(part, context);
    if (part.text === 'A') { q.states.set(reply.id, { state: 'gone' }); await q.engine.retractDeleted(snapshot([a], 1290), at(1290)); }
    return ref;
  };
  await q.worker.run(at(900));
  assert.deepEqual(q.shown(), ['A']);
});

test('a wait asked for late in a long run counts from when it was asked', async () => {
  const q = setup(), RealDate = Date;
  await q.scan([a], 20); await q.scan([a], 890);
  let time = Date.parse(at(900));
  globalThis.Date = class extends RealDate {
    static override now() { return time; }
    constructor(...args: [] | [number | string]) { if (args.length) super(args[0]); else super(time); }
  } as DateConstructor;
  try {
    q.publisher.publish = async () => { time += 180_000; throw Object.assign(new Error('limited'), { status: 429, retryAfter: 120, uncertain: false }); };
    await q.worker.run();
    assert.equal(q.store.jobs()[0]!.dueAt, at(1200));
  } finally { globalThis.Date = RealDate; }
});

test('a Telegram copy whose edit failed still gets its last check before the deletion window closes', async () => {
  const q = setup();
  await q.cycle([a], 15); await q.cycle([a], 890);
  const b = edit(910, 'B', a);
  q.publisher.edit = async () => { throw Object.assign(new Error('refused'), { status: 400 }); };
  await q.cycle([b], 950);
  assert.deepEqual(q.store.telegramPostsToRecheck(at(900 + 47 * 3600)).map(p => p.post.id), [b.id]);
  assert.equal(q.store.telegramDeleteBy(b.id), at(900 + 48 * 3600));
});

test('posts X never answers for do not keep the others from being checked for deletion', async () => {
  const q = setup(), all = Array.from({ length: 6 }, (_, i) => post(i, `post ${i}`)), other = post(3100, 'other');
  await q.cycle(all, 15); await q.cycle(all, 890);
  const due = q.store.xPostsToRecheck(at(1300)).map(p => p.post.id);
  for (const id of due) q.states.set(id, undefined);
  const sixth = all.find(p => !due.includes(p.id))!;
  q.states.set(sixth.id, { state: 'gone' });
  for (const seconds of [1300, 2500, 3900, 5000]) await q.engine.retractDeleted(snapshot([other], seconds), at(seconds));
  assert.equal(q.store.getPost('x', sixth.id)!.classification, 'deleted');
});

test('a held post edited on X is shown to the owner as it would be published', async () => {
  const runtime = createRuntime(settings('telegram')), app = await createWeb(runtime), { store, engine, config, worker } = runtime;
  const now = Date.now(), iso = (ms: number) => new Date(now + ms).toISOString();
  const own = (ms: number, text: string, extra = {}) => { const id = String((BigInt(now + ms) - 1288834974657n) << 22n); return post(0, text, { id, createdAt: iso(ms), url: `https://x.com/owner/status/${id}`, ...extra }); };
  const take = (posts: SourcePost[], ms: number) => engine.ingest({ ...snapshot(posts, 0), fetchedAt: iso(ms) }, iso(ms));
  const old = own(-50_000, 'OLD'.repeat(150)), next = own(-30_000, 'NEW'.repeat(150), { earlierVersions: [old.id] });
  take([], -100_000); take([old], -40_000);
  store.armReviewNotice(key(old), '1', 1, iso(-40_000));
  take([next], -20_000);
  const held = (await app.inject({ url: '/api/status' })).json().held;
  assert.deepEqual(held.map((h: { text: string; url: string; count: number }) => [h.text, h.url, h.count]), [[next.text, next.url, 1]]);
  const shown: Array<{ text: string; buttons: string }> = [];
  let refuse = false;
  const telegram = { async answerCallbackQuery() {}, async editMessageText(_chat: string, _id: number, text: string, buttons: unknown) { if (refuse) throw new Error('offline'); shown.push({ text, buttons: JSON.stringify(buttons) }); } };
  const context = { config: { ...config, telegram: { ...config.telegram, ownerId: '1', privateChatId: '1' } }, store, engine, worker, telegram } as unknown as ConstructorParameters<typeof TelegramNotifications>[0];
  const notifications = new TelegramNotifications(context);
  await notifications.flush();
  assert.equal(shown.length, 1);
  assert.ok(shown[0]!.text.includes('NEWNEW') && !shown[0]!.text.includes('OLDOLD'));
  assert.match(shown[0]!.buttons, /rev:a/, 'the choices stay');
  await notifications.flush();
  assert.equal(shown.length, 1, 'shown again only when something changed');
  // Going back from the list of candidates is retried when Telegram refuses.
  store.setReviewNoticeState(store.getReviewNotice(1, '1')!.batchId, 'awaiting_link');
  refuse = true;
  await handleCallback({ id: 'tap', data: 'rev:c:back', from: { id: 1 }, message: { message_id: 1, chat: { id: 1, type: 'private' } } }, context);
  await notifications.flush();
  assert.equal(shown.length, 1);
  assert.equal(store.reviewNoticesNeedingEdit(new Date(Date.now() + 3600_000).toISOString()).length, 1);
  await app.close(); await runtime.stop();
});

test('sending the same schedule again after a lost answer returns the first one', async () => {
  const runtime = createRuntime(settings('telegram')), app = await createWeb(runtime);
  runtime.engine.setPaused(true);
  const send = (submission?: string) => app.inject({ method: 'POST', url: '/api/schedule', payload: { text: 'once', submission } });
  const first = (await send('a'.repeat(32))).json().id;
  assert.equal((await send('a'.repeat(32))).json().id, first);
  assert.equal(runtime.store.scheduledBatches().length, 1);
  assert.notEqual((await send('b'.repeat(32))).json().id, first, 'a new press is a new post');
  assert.notEqual((await send()).json().id, first);
  assert.equal((await send('x:1')).statusCode, 400);
  await app.close(); await runtime.stop();
});

test('uploading an image again repairs a file cut short by a crash', async () => {
  const config = settings('telegram'), directory = join(config.dataDir, 'media', 'uploads');
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${hash(jpg)}.jpg`), jpg.subarray(0, 16));
  const saved = await saveUpload(jpg, 'photo', config);
  assert.deepEqual(readFileSync(saved.path!), jpg);
});

/** The parts of a rendered tweet the collector reads. */
const page = (extra: object = {}) => ({ permalink: `/owner/status/${a.id}`, links: [a.url], time: a.createdAt, bodyHtml: 'text', articleText: 'text', truncated: false,
  pictures: [] as unknown[], linked: 0, hasVideoNode: false, protectedAccount: false, chromeText: '', pollDetected: false, ...extra });
const shot = (name: string) => ({ url: `https://pbs.twimg.com/media/${name}.jpg`, alt: '', poster: false });
const parse = async (reads: object[], collector = new XCollector(settings('telegram').x)) => {
  let turn = 0;
  const article = { evaluate: async () => reads[Math.min(turn++, reads.length - 1)], async scrollIntoViewIfNeeded() {}, page: () => ({ async waitForTimeout() {} }) };
  return (await collector['parseArticle'](article as never, { own: a.id, authorId: 'owner' } as never)).parsed;
};

test('photos come from the post they belong to, and all of them', async () => {
  const growing = await parse([page({ linked: 1 }), page({ linked: 2, pictures: [shot('one')] }), page({ linked: 2, pictures: [shot('one'), shot('two')] })]);
  assert.equal(growing.attachments.length, 2, 'links that mount later count too');
  assert.equal(growing.metadataComplete, true);
  await assert.rejects(parse([page({ linked: 1 }), page({ permalink: '/owner/status/444', pictures: [shot('wrong')] }), page({ linked: 1, pictures: [shot('one')] })]), /timeline changed/);
});

test('short links are followed one at a time', async () => {
  let active = 0, peak = 0;
  const collector = new XCollector(settings('telegram').x, { async request(url) {
    peak = Math.max(peak, ++active); await new Promise(resolve => setTimeout(resolve, 2)); active--;
    return { status: 302, headers: { location: `https://example.com/${url.at(-1)}` }, body: Buffer.alloc(0) };
  } });
  const body = await collector['resolveShortLinks']({ text: 'https://t.co/a https://t.co/b', mentions: [] });
  assert.equal(body.text, 'https://example.com/a https://example.com/b');
  assert.equal(peak, 1);
});

const node = (privacy?: object, extra: object = {}) => ({ rest_id: a.id, legacy: { id_str: a.id, quoted_status_id_str: '50' }, quoted_status_result: { result: { tweet: {
  rest_id: '50', core: { user_results: { result: { core: { screen_name: 'locked' }, privacy } } }, legacy: { id_str: '50', full_text: 'not for everyone' }, ...extra } } } });

test('a quoted post marked private once is never copied, and no version of an edit is lost', () => {
  for (const marked of [node({ protected: true }), node(undefined, { exclusivity_info: {} })]) {
    for (const order of [[node(), marked], [marked, node()]]) {
      const tweets = new Map();
      for (const payload of order) readPageTweets(payload, tweets);
      assert.equal(tweets.get(a.id).quoted, null);
    }
  }
  const row = { rest_id: '9', legacy: { id_str: '9' } }, tweets = readPageTweets({ ...row, edit_control: { edit_tweet_ids: ['8', '9'] } });
  readPageTweets({ ...row, edit_control: { edit_tweet_ids: ['9'] } }, tweets);
  assert.deepEqual(tweets.get('9')!.versions, ['8', '9']);
});

test('a quoted picture the blog refuses does not stop the post', async () => {
  const q = setup('argon'), bodies: string[] = [];
  q.worker.publishers.set('argon', new ArgonClient(q.config.argon, { async request(url, options) {
    if (url.endsWith('/media')) return json({ message: 'File too large' }, 413);
    bodies.push(String(options?.body)); return json({ id: 1, link: 'https://blog.example/1', type: 'shuoshuo' });
  } }));
  const quoting = post(0, 'mine', { quoteUrl: 'https://x.com/someone/status/50', quoted: { author: 'someone', text: 'theirs', attachments: [picture] } });
  await q.cycle([quoting], 10); await q.cycle([quoting], 900);
  assert.equal(q.store.jobs()[0]!.state, 'succeeded');
  const { content } = JSON.parse(bodies[0]!) as { content: string };
  assert.ok(content.includes('mine') && content.includes('theirs') && content.includes('有圖片或影片沒收錄'));
});

test('quoting a reply or an edited post of your own finds its current copy; a deleted one is not shown', async () => {
  const quote = async (q: ReturnType<typeof setup>, of: SourcePost) => {
    const comment = post(1200, 'comment', { quoteUrl: of.url });
    await q.scan([comment], 1400); await q.scan([comment], 2100);
    return (await q.engine.parts(q.store.jobsForAggregate(key(comment))[0]!, at(2150)))[0]!;
  };
  const thread = setup(), reply = post(10, 'R', replyTo(a));
  await thread.cycle([a, reply], 20); await thread.cycle([a, reply], 890);
  assert.equal((await quote(thread, reply)).quote?.id, 'r2');
  const changed = setup(), b = edit(900, 'B', a);
  await changed.cycle([a], 20); await changed.cycle([a], 890); await changed.cycle([b], 950);
  assert.equal((await quote(changed, a)).quote?.id, 'r1', 'the copy was edited in place');
  const gone = setup('argon');
  await gone.cycle([a], 20); await gone.cycle([a], 890); await gone.cycle([b], 950);
  gone.states.set(b.id, { state: 'gone' });
  assert.equal((await quote(gone, a)).sections![0]!.quote, undefined);
});

test('a poll that ends while Sharkey is being asked for its limits is not opened', async () => {
  let now = 0; const calls: string[] = [];
  const client = new SharkeyClient({ ...settings('sharkey').sharkey, userId: 'me' }, { async request(url) {
    const call = url.split('/').at(-1)!; calls.push(call);
    if (call === 'meta') { now = 700; return json({ maxNoteTextLength: 3000 }); }
    return json({ id: 'me', username: 'me', host: null });
  } }, { now: () => new Date(at(now)) });
  await assert.rejects(client.publish({ text: 'q', media: [], poll: { status: 'open', capturedAt: at(0), expiresAt: at(600), options: [{ text: 'a' }, { text: 'b' }] } } as never, { idempotencyKey: 'k' } as never));
  assert.ok(!calls.includes('create'));
});

test('every message these paths can log has a translation', () => {
  for (const message of ['Telegram deletion notice update failed: offline', 'Removed a video poster the X collector had stored as a photo; the held post is a plain video again',
    'x:1 is still unpublished 37 min after it should have sealed: no fresh enough x scan (last never, SOURCE_FRESHNESS_SECONDS=300). Send /approve x:1 to publish it now']) assert.ok(readableEvent(message), message);
});
