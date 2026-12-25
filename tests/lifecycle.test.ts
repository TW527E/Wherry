import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import https from 'node:https';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { Engine, Worker, collectCycle } from '../src/engine.js';
import { readableEvent } from '../src/labels.js';
import { hashDistance, photoHash } from '../src/media.js';
import { TelegramClient } from '../src/platforms/telegram.js';
import { HttpError, SafeHttp } from '../src/security/http.js';
import { Store } from '../src/store.js';
import { TelegramNotifications } from '../src/telegram-notifications.js';
import { splitText } from '../src/text.js';
import type { Collector, Destination, PublishContext, PublishPart, Publisher, RemoteRef, SourcePost, SourceSnapshot, Transport, XPostState } from '../src/types.js';

const base = Date.parse('2026-11-01T00:00:00.000Z');
const at = (seconds: number): string => new Date(base + seconds * 1000).toISOString();
const offline: Transport = { async request() { throw new Error('network is not available in tests'); } };

const post = (id: string, seconds: number, extra: Partial<SourcePost> = {}): SourcePost => ({
  platform: 'x', id, authorId: 'owner', text: `post ${id}`, createdAt: at(seconds), replyToId: null, replyToAuthorId: null,
  relationKnown: true, visibility: 'public', attachments: [], metadataComplete: true, ...extra,
});
const reply = (id: string, seconds: number, to: string, extra: Partial<SourcePost> = {}): SourcePost => post(id, seconds, { replyToId: to, replyToAuthorId: 'owner', ...extra });
const snapshot = (posts: SourcePost[], fetched: number, platform: 'x' | 'bluesky' = 'x'): SourceSnapshot =>
  ({ platform, accountId: platform === 'x' ? 'owner' : 'did:owner', posts: posts.map(p => ({ ...p, platform, authorId: platform === 'x' ? 'owner' : 'did:owner' })), fetchedAt: at(fetched), complete: true, warnings: [] });

const directories: string[] = [];
after(() => { for (const directory of directories) rmSync(directory, { recursive: true, force: true }); });

function setup(postState?: (id: string) => Promise<XPostState | undefined>, env: Record<string, string> = {}, transport = offline) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-life-')); directories.push(directory);
  const config = loadConfig({ DATA_DIR: directory, DESTINATIONS: 'bluesky', BLUESKY_ENABLED: 'true', X_ENABLED: 'true', X_HANDLE: 'owner', ...env });
  const store = new Store(':memory:');
  const engine = new Engine(store, config, transport, postState);
  engine.ingest(snapshot([], -1000), at(-1000));
  engine.ingest(snapshot([], -900, 'bluesky'), at(-900));
  return { config, store, engine };
}

class Recorder implements Publisher {
  readonly texts: string[] = []; readonly removed: string[] = [];
  constructor(readonly destination: Destination, private readonly before: (part: PublishPart) => void = () => undefined) {}
  async publish(part: PublishPart, _context: PublishContext): Promise<RemoteRef> {
    this.before(part);
    this.texts.push(part.text);
    return { id: `${this.destination}-${this.texts.length}`, chatId: '1', messageIds: [this.texts.length] };
  }
  async retract(ref: RemoteRef): Promise<void> { this.removed.push(ref.id); }
}
const workerFor = (engine: Engine, ...publishers: Publisher[]) => new Worker(engine, new Map(publishers.map(p => [p.destination, p])));
const poll = (engine: Engine, posts: SourcePost[], seconds: number) => {
  const collector = { platform: 'x', async collect() { return snapshot(posts, seconds); } } as unknown as Collector;
  return collectCycle(engine, [collector], at(seconds));
};

test('a held thread keeps collecting its replies, and approving it publishes all of them', async () => {
  const { store, engine } = setup();
  const root = post('1', 0, { text: '長'.repeat(400) });
  engine.ingest(snapshot([root], 5), at(5));
  assert.equal(store.getBatch('x:1')!.state, 'review');
  assert.match(engine.reviewNoticeText(store.getBatch('x:1')!, at(6)), /還在收集中（目前讀到 1 則）/);
  engine.ingest(snapshot([root, reply('2', 30, '1'), reply('3', 40, '2')], 60), at(60));
  assert.deepEqual(store.batchPosts('x:1').map(p => p.classification), ['unsupported', 'mirror_review', 'mirror_review']);
  assert.equal(store.getBatch('x:1')!.reason, 'long_x_post_requires_manual_review', 'the question to the owner does not change');
  engine.action('approve', 'x:1', at(700));
  const publisher = new Recorder('bluesky');
  await workerFor(engine, publisher).run(at(701));
  assert.ok(publisher.texts.includes('post 2') && publisher.texts.includes('post 3'), publisher.texts.join('|'));
});

test('a reply that cannot be published makes the whole held thread unapprovable', () => {
  const { store, engine } = setup();
  const root = post('1', 0, { text: '長'.repeat(400) });
  engine.ingest(snapshot([root], 5), at(5));
  engine.ingest(snapshot([root, reply('2', 30, '1', { metadataComplete: false })], 60), at(60));
  assert.equal(engine.holdReason('x:1'), 'incomplete_metadata');
  assert.throws(() => engine.action('approve', 'x:1', at(700)));
});

test('a post deleted inside its thread window is never published', async () => {
  const state = new Map<string, XPostState>([['2', { state: 'live' }]]);
  const { store, engine } = setup(async id => state.get(id));
  await poll(engine, [post('1', 0)], 5);
  assert.equal(store.getBatch('x:1')!.state, 'open');
  // X confirms it is gone, with a newer live post proving the answer can be trusted.
  state.set('1', { state: 'gone' });
  await poll(engine, [post('2', 100)], 120);
  assert.equal(store.getBatch('x:1')!.state, 'ignored');
  assert.equal(store.getBatch('x:1')!.reason, 'x_post_deleted');
  engine.ingest(snapshot([], 890), at(890));
  engine.ingest(snapshot([], 900, 'bluesky'), at(900));
  engine.sealReady(at(901));
  assert.deepEqual(store.jobs(20).filter(job => job.kind === 'publish').map(job => job.aggregateId), ['x:2']);
});

test('a deleted reply leaves the thread, and the rest still publishes', async () => {
  const state = new Map<string, XPostState>([['1', { state: 'live' }], ['2', { state: 'gone' }], ['3', { state: 'live' }]]);
  const { store, engine } = setup(async id => state.get(id));
  await poll(engine, [post('1', 0), reply('2', 10, '1')], 20);
  await poll(engine, [post('1', 0), reply('3', 40, '1')], 60);
  assert.deepEqual(store.batchPosts('x:1').map(p => [p.post.id, p.classification]), [['1', 'collecting'], ['2', 'deleted'], ['3', 'collecting']]);
  engine.ingest(snapshot([], 890), at(890));
  engine.ingest(snapshot([], 900, 'bluesky'), at(900));
  assert.equal(engine.sealReady(at(901)), 1);
  const publisher = new Recorder('bluesky');
  await workerFor(engine, publisher).run(at(902));
  assert.ok(!publisher.texts.includes('post 2'));
  assert.ok(publisher.texts.includes('post 3'));
});

test('a post missing from a scan stays when X gives no clear answer', async () => {
  const { store, engine } = setup(async () => undefined);
  await poll(engine, [post('1', 0)], 5);
  await poll(engine, [post('2', 100)], 120);
  assert.equal(store.getBatch('x:1')!.state, 'open');
});

function sealed(env: Record<string, string> = {}) {
  const context = setup(undefined, env);
  context.engine.ingest(snapshot([post('1', 0), reply('2', 10, '1')], 20), at(20));
  context.engine.ingest(snapshot([], 890), at(890));
  context.engine.ingest(snapshot([], 900, 'bluesky'), at(900));
  assert.equal(context.engine.sealReady(at(901)), 1);
  const job = context.store.jobs(10).find(j => j.kind === 'publish')!;
  return { ...context, job };
}

test('a lost connection before anything was sent is retried by itself and pages nobody until it gives up', async () => {
  const { store, engine, job } = sealed();
  const parts = engine.parts.bind(engine);
  let down = true;
  engine.parts = async (...args) => { if (down) throw new HttpError('Media download failed', undefined, undefined, false, true); return parts(...args); };
  const publisher = new Recorder('bluesky');
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  assert.equal(store.getJob(job.id)!.state, 'pending');
  assert.equal(store.events(5).find(e => e.entityId === job.id)!.level, 'warn');
  assert.match(readableEvent(store.events(5).find(e => e.entityId === job.id)!.message)!, /會再重試/);
  down = false;
  await worker.run(at(2000));
  assert.equal(store.getJob(job.id)!.state, 'succeeded');
  // Out of attempts: it stops and says so.
  const second = sealed();
  second.engine.parts = async () => { throw new HttpError('timed out', undefined, undefined, false, true); };
  for (let i = 0; i < second.config.maxAttempts; i++) await workerFor(second.engine, new Recorder('bluesky')).run(at(10_000 * (i + 1)));
  assert.equal(second.store.getJob(second.job.id)!.state, 'review');
  assert.equal(second.store.events(5).find(e => e.entityId === second.job.id)!.level, 'error');
  // The owner's retry gets the automatic retries back.
  second.engine.action('retry', second.job.id, at(90_000));
  assert.equal(second.store.getJob(second.job.id)!.attempts, 0);
});

test('an answer lost after sending is never retried by itself', async () => {
  const { store, engine, job } = sealed();
  await workerFor(engine, new Recorder('bluesky', () => { throw Object.assign(new HttpError('timed out', undefined, undefined, true, true)); })).run(at(910));
  assert.equal(store.getJob(job.id)!.state, 'unknown');
});

test('pausing holds publishing but not deletions, and resuming delivers what waited', async () => {
  const { store, engine, job } = sealed();
  const publisher = new Recorder('bluesky');
  const worker = workerFor(engine, publisher);
  engine.setPaused(true);
  assert.throws(() => engine.setPaused('yes' as never));
  await worker.run(at(910));
  assert.equal(store.getJob(job.id)!.state, 'pending');
  engine.setPaused(false);
  await worker.run(at(920));
  assert.equal(store.getJob(job.id)!.state, 'succeeded');
  engine.action('retract', 'x:1', at(930));
  engine.setPaused(true);
  await worker.run(at(940));
  assert.equal(publisher.removed.length, publisher.texts.length, 'a withdrawal goes through while paused');
  assert.deepEqual(store.events(20).map(e => readableEvent(e.message)).filter(text => text === undefined), []);
});

test('withdrawing a published thread removes every copy, once', async () => {
  const { store, engine, job } = sealed();
  assert.throws(() => engine.action('retract', 'x:1', at(905)), /Nothing of this batch is published/);
  const publisher = new Recorder('bluesky');
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  assert.ok(store.batchesWithCopies().has('x:1'));
  engine.action('retract', 'x:1', at(920));
  await worker.run(at(921));
  assert.equal(publisher.removed.length, publisher.texts.length);
  assert.ok(!store.batchesWithCopies().has('x:1'));
  assert.deepEqual(store.batchPosts('x:1').map(p => [p.classification, p.reason]), [['deleted', 'owner_retracted'], ['deleted', 'owner_retracted']]);
  assert.throws(() => engine.action('retract', 'x:1', at(930)), /Nothing of this batch is published/);
  // A later scan still shows the X original; it must not come back.
  engine.ingest(snapshot([post('1', 0), reply('2', 10, '1')], 1000), at(1000));
  assert.equal(engine.sealReady(at(5000)), 0);
  assert.equal(engine.backfillCandidates().length, 0);
  assert.throws(() => engine.action('retry', job.id, at(5001)));
});

test('withdrawing during a delivery stops it and removes the part that was in flight', async () => {
  const { store, engine } = sealed();
  let sent = 0;
  const publisher = new Recorder('bluesky', () => { if (++sent === 1) engine.action('retract', 'x:1', at(911)); });
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  await worker.run(at(920));
  assert.equal(publisher.texts.length, 1, 'nothing more is sent');
  assert.deepEqual(publisher.removed, ['bluesky-1']);
  assert.ok(!store.batchesWithCopies().size);
});

test('a delivery of a batch that is no longer published cannot be queued again', () => {
  const { store, engine, job } = sealed();
  store.updateJob(job.id, 'failed', 'HTTP 400');
  store.updateBatch('x:1', 'mirror', 'manual_mirror_registered');
  assert.throws(() => engine.action('retry', job.id, at(950)), /no longer being published/);
  assert.equal(store.getJob(job.id)!.state, 'failed');
});

test('posts a scan could not reach are reported to the owner', () => {
  const { store, engine } = setup();
  engine.ingest(snapshot([post('1', 0)], 20), at(20));
  engine.ingest({ ...snapshot([post('9', 9000)], 9100), complete: false, watermark: at(9000) }, at(9100));
  const event = store.events(10).find(e => e.level === 'error')!;
  assert.match(readableEvent(event.message)!, /沒能全部讀到/);
});

test('only one process holds the runtime lock, and status and doctor work without it', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-lock-'));
  try {
    const path = join(directory, 'bridge.sqlite');
    const store = new Store(path), other = new Store(path);
    const release = store.acquireRuntimeLock();
    assert.throws(() => other.acquireRuntimeLock(), /already in use/);
    const run = (command: string) => execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), fileURLToPath(new URL('../src/cli.ts', import.meta.url)), command], { cwd: directory, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: directory, DATA_DIR: directory, DATABASE_PATH: path, X_ENABLED: 'false', VIDEO_ENABLED: 'true', FFMPEG_PATH: '/missing/ffmpeg' } });
    assert.match(run('status'), /mode=preview/);
    const doctor = JSON.parse(run('doctor'));
    assert.match(doctor.video.ffmpeg, /problem/);
    assert.equal(doctor.xSession, 'disabled');
    release();
    other.acquireRuntimeLock()();
    store.close(); other.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

async function picture(seed: number): Promise<Buffer> {
  const pixels = Buffer.alloc(16 * 16);
  let value = seed;
  for (let i = 0; i < pixels.length; i++) { value = (value * 1103515245 + 12345) % 2147483648; pixels[i] = (value >> 16) & 255; }
  return sharp(pixels, { raw: { width: 16, height: 16, channels: 1 } }).resize(800, 800, { kernel: 'cubic' }).jpeg({ quality: 92 }).toBuffer();
}

test('a photo keeps its fingerprint through re-encoding, and unrelated photos do not share one', async () => {
  const [a, b] = [await picture(1), await picture(99)];
  const smaller = await sharp(a).resize(320).webp({ quality: 60 }).toBuffer();
  assert.ok(hashDistance(await photoHash(a), await photoHash(smaller)) <= 6);
  assert.ok(hashDistance(await photoHash(a), await photoHash(b)) > 16);
  const icon = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><circle cx="70" cy="90" r="50" fill="#777"/></svg>')).png().toBuffer();
  await assert.rejects(photoHash(icon), /transparent/, 'its look depends on the background, so it can rule nothing out');
});

test('a photo with no words is held only when a recent downstream photo could be the same one', async () => {
  const solid = (from: string, to: string) => sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><defs><linearGradient id="g"><stop offset="0" stop-color="${from}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs><rect width="400" height="400" fill="url(#g)"/></svg>`)).png().toBuffer();
  const photos: Record<string, Buffer | undefined> = {
    'https://pbs.twimg.com/media/a.png': await solid('#fff', '#000'), 'https://pbs.twimg.com/media/b.png': await sharp(await solid('#000', '#fff')).resize(200).jpeg().toBuffer(),
    'https://cdn.bsky.app/native.png': await solid('#000', '#fff'),
  };
  const transport: Transport = { async request(url) { const body = photos[url]; return { status: body ? 200 : 404, headers: {}, body: body ?? Buffer.alloc(0) }; } };
  const image = (url: string) => ({ text: '', attachments: [{ kind: 'image' as const, url, alt: '' }] });
  const outcome = async (url: string, lost = false) => {
    const { store, engine } = setup(undefined, {}, lost ? offline : transport);
    engine.ingest(snapshot([post('n1', 5, image('https://cdn.bsky.app/native.png'))], 10, 'bluesky'), at(10));
    engine.ingest(snapshot([post('1', 20, image(url))], 30), at(30));
    engine.ingest(snapshot([], 890), at(890));
    engine.ingest(snapshot([], 900, 'bluesky'), at(900));
    await engine.comparePhotos(at(901));
    engine.sealReady(at(901));
    return store.getBatch('x:1')!.state;
  };
  assert.equal(await outcome('https://pbs.twimg.com/media/a.png'), 'sealed', 'clearly another photo');
  assert.equal(await outcome('https://pbs.twimg.com/media/b.png'), 'review', 'the same photo re-encoded');
  assert.equal(await outcome('https://pbs.twimg.com/media/a.png', true), 'review', 'unreadable photos leave the question with the owner');
});

test('long text is split between words, never inside one', () => {
  const text = Array.from({ length: 120 }, (_, i) => `word${i}posting`).join(' ');
  const chunks = splitText(text, { utf16: 300 });
  assert.ok(chunks.length > 1);
  assert.equal(chunks.join(''), text);
  for (const chunk of chunks.slice(1)) assert.match(chunk, /^\s*word\d+posting/);
});

test('a notice decided elsewhere closes, and a long candidate list still fits in one message', async () => {
  const edits: Array<{ text: string; reply_markup?: unknown }> = [];
  const transport: Transport = { async request(url, options) {
    if (url.endsWith('/editMessageText')) edits.push(JSON.parse(String(options?.body)));
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ok: true, result: { message_id: 1 } })) };
  } };
  const { config, store, engine } = setup(undefined, { APP_MODE: 'live', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'token', TELEGRAM_OWNER_ID: '1', BLUESKY_IDENTIFIER: 'did:owner', BLUESKY_APP_PASSWORD: 'x' }, transport);
  const now = Date.now();
  for (let i = 0; i < 40; i++) store.addMirror({ ...post(`${'n'.repeat(60)}${i}`, 0), platform: 'bluesky', text: `某一則下游貼文內容 ${i} ${'字'.repeat(40)}`, createdAt: new Date(now - i * 60_000).toISOString() }, new Date(now - i * 60_000).toISOString());
  store.addBatch({ id: 'x:1', platform: 'x', rootId: '1', rootCreatedAt: at(0), cutoffAt: at(1), settleAt: at(1), state: 'review', reason: 'possible_manual_mirror' });
  store.addPost(post('1', 0), 'mirror_review', 'possible_manual_mirror', at(0), 'x:1');
  store.armReviewNotice('x:1', '1', 7, at(0));
  store.setReviewNoticeState('x:1', 'awaiting_link');
  const telegram = new TelegramClient(config.telegram, transport);
  const notifications = new TelegramNotifications({ config, store, engine, telegram, worker: new Worker(engine, new Map()) });
  await notifications.flush();
  assert.ok(edits[0]!.text.length <= 4096);
  assert.match(edits[0]!.text, /還有 \d+ 則/);
  engine.action('skip', 'x:1');
  await notifications.flush();
  assert.match(edits.at(-1)!.text, /已略過/);
});

test('a post nobody can vouch for waits instead of publishing, and ends up with the owner', async () => {
  const state = new Map<string, XPostState>([['2', { state: 'live' }]]);
  const { config, store, engine } = setup(async id => state.get(id));
  await poll(engine, [post('1', 0)], 5);
  // Gone from the timeline, its window over, and its own page gives no answer.
  await poll(engine, [post('2', 100)], 120);
  await poll(engine, [post('2', 100)], 1000);
  engine.ingest(snapshot([], 1000, 'bluesky'), at(1000));
  assert.equal(engine.sealReady(at(1001)), 1);
  assert.equal(store.getBatch('x:1')!.state, 'open');
  assert.equal(store.getBatch('x:2')!.state, 'sealed', 'other posts are not held up');
  // A restart whose first scan fails still remembers the open question.
  assert.equal(new Engine(store, config, offline).sealReady(at(1060)), 0);
  // An answer settles it either way.
  state.set('1', { state: 'live' });
  await poll(engine, [post('2', 100)], 1100);
  assert.equal(engine.sealReady(at(1101)), 1);
  // With no answer for long, the owner decides.
  const other = setup(async id => state.get(id));
  state.delete('1');
  await poll(other.engine, [post('1', 0)], 5);
  await poll(other.engine, [post('2', 100)], 3000);
  other.engine.ingest(snapshot([], 3000, 'bluesky'), at(3000));
  other.engine.sealReady(at(3001));
  assert.equal(other.store.getBatch('x:1')!.reason, 'x_post_unconfirmed');
  other.engine.action('approve', 'x:1', at(3002));
  assert.equal(other.store.getBatch('x:1')!.state, 'sealed');
});

test('earlier posts of a thread held by a later one are still checked for deletion', async () => {
  const state = new Map<string, XPostState>(['1', '3', '9'].map(id => [id, { state: 'live' }]));
  state.set('2', { state: 'gone' });
  const { store, engine } = setup(async id => state.get(id));
  const thread = [post('1', 0), reply('2', 10, '1')];
  await poll(engine, thread, 15);
  await poll(engine, [...thread, reply('3', 20, '2', { text: '長'.repeat(400) })], 30);
  assert.equal(store.getBatch('x:1')!.state, 'review');
  await poll(engine, [post('9', 1000)], 1100);
  assert.equal(store.getPost('x', '2')!.classification, 'deleted');
});

test('pausing stops a thread between two posts, and resuming finishes it without repeating any', async () => {
  const { store, engine, job } = sealed();
  let sent = 0;
  const publisher = new Recorder('bluesky', () => { if (++sent === 1) engine.setPaused(true); });
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  assert.equal(publisher.texts.length, 1);
  assert.equal(store.getJob(job.id)!.state, 'pending');
  engine.setPaused(false);
  await worker.run(at(920));
  assert.equal(store.getJob(job.id)!.state, 'succeeded');
  assert.equal(new Set(publisher.texts).size, publisher.texts.length);
});

test('a delivery withdrawn while it fails is over, not queued forever', async () => {
  const { store, engine, job } = sealed();
  let sent = 0;
  const publisher = new Recorder('bluesky', () => { if (++sent === 2) { engine.action('retract', 'x:1', at(911)); throw Object.assign(new Error('busy'), { status: 429, uncertain: false }); } });
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  await worker.run(at(920));
  assert.equal(store.getJob(job.id)!.state, 'cancelled');
  assert.deepEqual(publisher.removed, ['bluesky-1']);
  assert.ok(!store.jobs(20).some(j => j.state === 'pending'));
});

test('the X link under a thread belongs to the post it points at, not to a deleted root', async () => {
  const state = new Map<string, XPostState>([['1', { state: 'gone' }], ['2', { state: 'live' }]]);
  const { store, engine } = setup(async id => state.get(id));
  await poll(engine, [post('1', 0), reply('2', 10, '1')], 20);
  await poll(engine, [reply('2', 10, '1')], 890);
  engine.ingest(snapshot([], 900, 'bluesky'), at(900));
  assert.equal(engine.sealReady(at(901)), 1);
  const publisher = new Recorder('bluesky');
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  await worker.run(at(920));
  assert.equal(publisher.texts.length, 2);
  assert.match(publisher.texts[1]!, /status\/2/);
  assert.deepEqual(publisher.removed, []);
});

test('a manual X copy of a withdrawn scheduled post does not bring it back', async () => {
  const { store, engine } = setup();
  const text = '這是一則排程貼文，內容夠長，可以用文字認出手動複製到 X 的那一份';
  const id = engine.schedule({ text, dueAt: at(0) }, at(0));
  const publisher = new Recorder('bluesky');
  const worker = workerFor(engine, publisher);
  await worker.run(at(1));
  engine.ingest(snapshot([post('5', 20, { text })], 30), at(30));
  engine.action('retract', id, at(40));
  await worker.run(at(41));
  engine.ingest(snapshot([], 890), at(890));
  engine.ingest(snapshot([], 900, 'bluesky'), at(900));
  engine.sealReady(at(901));
  assert.equal(store.getBatch('x:5')!.state, 'mirror');
  await worker.run(at(902));
  assert.equal(publisher.texts.length, 1);
});

test('withdrawing or editing a scheduled post retires its X reminder', async () => {
  const live = { APP_MODE: 'live', DESTINATIONS: 'bluesky,telegram', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'token', TELEGRAM_OWNER_ID: '1', TELEGRAM_PUBLIC_CHAT_ID: '-1001', BLUESKY_IDENTIFIER: 'did:owner', BLUESKY_APP_PASSWORD: 'x' };
  const { store, engine } = setup(undefined, live);
  const id = engine.schedule({ text: '排程內容', dueAt: at(0) }, at(0));
  assert.ok(store.jobsForAggregate(id).some(job => job.kind === 'reminder'));
  let down = true;
  const bluesky = new Recorder('bluesky', () => { if (down) throw Object.assign(new Error('busy'), { status: 429, uncertain: false }); });
  const telegram = new Recorder('telegram', part => { if (part.key !== 'notice' && down && !part.text.includes('要不要')) throw Object.assign(new Error('busy'), { status: 429, uncertain: false }); });
  const worker = workerFor(engine, bluesky, telegram);
  store.armReminder(7, '1', id, `mirror:${id}`, at(1));
  await worker.run(at(1));
  const next = engine.schedule({ text: '改過的內容', dueAt: at(100), replace: id }, at(50));
  assert.equal(store.pendingReminders('1').filter(r => r.aggregateId === id).length, 0);
  assert.ok(store.jobsForAggregate(id).every(job => !['pending', 'review'].includes(job.state)));
  down = false;
  store.armReminder(8, '1', next, `mirror:${next}`, at(101));
  await worker.run(at(101));
  engine.action('retract', next, at(110));
  assert.equal(store.pendingReminders('1').length, 0);
});

test('a request that never got a connection is a plain failure; one that did may have arrived', async t => {
  const attempt = async (connects: boolean) => {
    const mock = t.mock.method(https, 'request', () => {
      const request = new EventEmitter() as EventEmitter & { end(): void; destroy(): void };
      request.destroy = () => undefined;
      request.end = () => setImmediate(() => {
        const socket = new EventEmitter();
        request.emit('socket', socket);
        if (connects) socket.emit('secureConnect');
        request.emit('error', new Error('ECONNREFUSED')); request.emit('close');
      });
      return request;
    });
    const http = new SafeHttp(async () => [{ address: '1.1.1.1', family: 4 }]);
    const error = await http.request('https://api.example.com/post', { method: 'POST', body: Buffer.from('{}') }).then(() => undefined, value => value as HttpError);
    mock.mock.restore();
    return { uncertain: error!.uncertain, transient: error!.transient };
  };
  assert.deepEqual(await attempt(false), { uncertain: false, transient: true });
  assert.deepEqual(await attempt(true), { uncertain: true, transient: true });
});

test('opening the store again keeps recent baseline posts as mirror candidates', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-reopen-'));
  try {
    const path = join(directory, 'crosspost.sqlite');
    const now = new Date();
    const native = (id: string, hours: number): SourcePost => ({ ...post(id, 0), platform: 'bluesky', createdAt: new Date(now.getTime() - hours * 3600_000).toISOString() });
    const store = new Store(path);
    const engine = new Engine(store, loadConfig({ DATA_DIR: directory, DESTINATIONS: 'bluesky', BLUESKY_ENABLED: 'true', X_ENABLED: 'true', X_HANDLE: 'owner' }), offline);
    engine.ingest({ platform: 'bluesky', accountId: 'owner', posts: [native('new', 2), native('old', 100)], fetchedAt: now.toISOString(), complete: true, warnings: [] }, now.toISOString());
    store.close();
    const again = new Store(path);
    assert.deepEqual(again.mirrors(now.toISOString()).map(m => m.post.id), ['new']);
    again.close();
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('a held post that vanishes from the timeline is checked at once, not at its next turn', async () => {
  const state = new Map<string, XPostState>(['1', '2', '3', '9'].map(id => [id, { state: 'live' }]));
  const { store, engine } = setup(async id => state.get(id));
  const thread = [post('1', 0), reply('2', 10, '1'), reply('3', 20, '2', { text: '長'.repeat(400) })];
  await poll(engine, thread, 30);
  await poll(engine, thread, 450);
  state.set('2', { state: 'gone' });
  await poll(engine, [thread[0]!, thread[2]!], 570);
  engine.action('approve', 'x:1', at(580));
  const publisher = new Recorder('bluesky');
  await workerFor(engine, publisher).run(at(581));
  assert.ok(!publisher.texts.includes('post 2'));
});

test('a reminder confirmed only after its post was withdrawn arrives closed', async () => {
  const { store, engine } = setup(undefined, { APP_MODE: 'live', DESTINATIONS: 'bluesky', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'token', TELEGRAM_OWNER_ID: '1', BLUESKY_IDENTIFIER: 'did:owner', BLUESKY_APP_PASSWORD: 'x' });
  const id = engine.schedule({ text: '排程內容', dueAt: at(0) }, at(0));
  const telegram = new Recorder('telegram', part => { if (part.key === 'notice') engine.action('retract', id, at(2)); });
  await workerFor(engine, new Recorder('bluesky'), telegram).run(at(1));
  assert.equal(telegram.texts.length, 1);
  assert.equal(store.pendingReminders('1').length, 0);
});

test('a link refused once and rebuilt for another post is recorded under that post', async () => {
  const state = new Map<string, XPostState>([['1', { state: 'live' }], ['2', { state: 'live' }]]);
  const { store, engine } = setup(async id => state.get(id));
  const thread = [post('1', 0), reply('2', 10, '1')];
  await poll(engine, thread, 20);
  await poll(engine, thread, 890);
  engine.ingest(snapshot([], 900, 'bluesky'), at(900));
  engine.sealReady(at(901));
  let refuse = true;
  const publisher = new Recorder('bluesky', part => { if (part.isFooter && refuse) { refuse = false; throw Object.assign(new Error('busy'), { status: 429, uncertain: false }); } });
  const worker = workerFor(engine, publisher);
  await worker.run(at(910));
  state.set('1', { state: 'gone' });
  await poll(engine, [thread[1]!], 1300);
  await worker.run(at(1301));
  assert.match(publisher.texts.at(-1)!, /status\/2/);
  engine.action('retract', 'x:1', at(1400));
  await worker.run(at(1401));
  assert.equal(publisher.removed.length, publisher.texts.length, 'the link goes too');
  assert.ok(!store.batchesWithCopies().size);
});
