import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { Engine, Worker, collectCycle } from '../src/engine.js';
import { readableEvent } from '../src/labels.js';
import { Store } from '../src/store.js';
import type { Collector, Destination, PublishContext, PublishPart, Publisher, RemoteRef, SourcePost, SourceSnapshot, Transport, XPostState } from '../src/types.js';

const base = Date.parse('2026-11-01T00:00:00.000Z');
const at = (seconds: number): string => new Date(base + seconds * 1000).toISOString();
/** A real-looking X id: its upper bits are the time it was made, which is how an unseen original is dated. */
const id = (seconds: number): string => String((BigInt(base + seconds * 1000) - 1288834974657n) << 22n);
const offline: Transport = { async request() { throw new Error('network is not available in tests'); } };

const post = (seconds: number, text: string, extra: Partial<SourcePost> = {}): SourcePost => ({
  platform: 'x', id: id(seconds), authorId: 'owner', text, createdAt: at(seconds), replyToId: null, replyToAuthorId: null,
  relationKnown: true, visibility: 'public', attachments: [], metadataComplete: true, ...extra,
});
const reply = (seconds: number, text: string, to: SourcePost, extra: Partial<SourcePost> = {}) => post(seconds, text, { replyToId: to.id, replyToAuthorId: 'owner', ...extra });
const edited = (seconds: number, text: string, from: SourcePost, extra: Partial<SourcePost> = {}) => post(seconds, text, { earlierVersions: [...from.earlierVersions ?? [], from.id], ...extra });
const snapshot = (posts: SourcePost[], fetched: number, platform: 'x' | 'bluesky' = 'x'): SourceSnapshot =>
  ({ platform, accountId: platform === 'x' ? 'owner' : 'did:owner', posts, fetchedAt: at(fetched), complete: true, warnings: [] });

function setup() {
  const config = loadConfig({ DATA_DIR: join(tmpdir(), 'wherry-edits-unused'), DESTINATIONS: 'bluesky', BLUESKY_ENABLED: 'true', X_ENABLED: 'true', X_HANDLE: 'owner' });
  const store = new Store(':memory:');
  const states = new Map<string, XPostState>();
  const engine = new Engine(store, config, offline, async key => states.get(key) ?? { state: 'live' });
  engine.ingest(snapshot([], -1000), at(-1000));
  engine.ingest(snapshot([], -900, 'bluesky'), at(-900));
  const sent: PublishPart[] = [], removed: string[] = [];
  const publisher: Publisher = { destination: 'bluesky',
    async publish(part: PublishPart, _context: PublishContext): Promise<RemoteRef> { sent.push(part); return { id: part.text }; },
    async retract(ref: RemoteRef) { removed.push(ref.id); } };
  const worker = new Worker(engine, new Map([['bluesky', publisher]]));
  const scan = (posts: SourcePost[], seconds: number) => collectCycle(engine, [{ platform: 'x', async collect() { return snapshot(posts, seconds); } } as unknown as Collector], at(seconds));
  const publish = async (posts: SourcePost[], seconds: number) => {
    await scan(posts, seconds);
    engine.ingest(snapshot([], seconds + 1, 'bluesky'), at(seconds + 1));
    engine.sealReady(at(seconds + 2));
    await worker.run(at(seconds + 3));
  };
  const texts = () => sent.filter(part => !part.isFooter).map(part => part.text);
  return { store, engine, worker, states, sent, removed, scan, publish, texts };
}

test('editing the first post of a thread before it goes out keeps the thread in one piece', async () => {
  for (const linked of ['new', 'old', 'alone'] as const) {
    const { store, sent, scan, publish, texts, removed } = setup();
    const a = post(0, '開頭（有錯字）'), b = reply(30, '接續', a);
    await scan([a, b], 40);
    const fixed = edited(60, '開頭', a);
    // X may show the reply under the new version, still pointing at the old one, or on its own.
    const seen = { ...b, replyToId: linked === 'new' ? fixed.id : linked === 'old' ? a.id : null };
    const c = reply(90, '最後', b);
    await scan([fixed, seen, c], 100);
    assert.equal(store.batches(9).length, 1, linked);
    assert.equal(store.batches(9)[0]!.rootId, fixed.id);
    await publish([fixed, seen, c], 890);
    assert.deepEqual(texts(), ['開頭', '接續', '最後'], linked);
    assert.match(sent.at(-1)!.text, new RegExp(fixed.id), 'the X link leads to the current version');
    assert.deepEqual(removed, []);
    assert.deepEqual(store.events(50).map(e => readableEvent(e.message)).filter(text => text === undefined), []);
  }
});

test('a first post edited before anything was collected does not lose its replies', async () => {
  for (const linked of ['new', 'old'] as const) {
    const { publish, scan, texts } = setup();
    const a = post(0, '舊'), fixed = edited(60, '新', a);
    const b = reply(30, '接續', linked === 'new' ? fixed : a);
    await scan([fixed, b], 100);
    await publish([fixed, b], 890);
    assert.deepEqual(texts(), ['新', '接續'], linked);
  }
});

test('an edited reply takes the old one\'s place in the thread, twice over', async () => {
  const { scan, publish, texts, store } = setup();
  const a = post(0, '一'), b = reply(10, '二（錯）', a), c = reply(20, '三', b);
  await scan([a, b, c], 30);
  const b2 = edited(50, '二（還是錯）', b, { replyToId: a.id, replyToAuthorId: 'owner' });
  await scan([a, b2, c], 60);
  const b3 = edited(70, '二', b2, { replyToId: a.id, replyToAuthorId: 'owner' });
  await publish([a, b3, c], 890);
  assert.equal(store.batches(9).length, 1);
  assert.deepEqual(texts(), ['一', '二', '三']);
});

test('without edit details in the timeline, the old post\'s own page is enough', async () => {
  const { scan, publish, states, texts } = setup();
  const a = post(0, '舊'), b = reply(30, '接續', a), fixed = post(60, '新');
  await scan([a, b], 40);
  states.set(a.id, { state: 'edited', latestId: fixed.id });
  await scan([fixed, b], 100);
  await publish([fixed, b], 890);
  assert.deepEqual(texts(), ['新', '接續']);
});

test('editing a held thread keeps it held, under the same question', async () => {
  const { store, engine, scan, worker, texts } = setup();
  const a = post(0, '長'.repeat(400)), b = reply(10, '接續', a);
  await scan([a, b], 20);
  store.armReviewNotice(`x:${a.id}`, '1', 7, at(21));
  const fixed = edited(40, '長'.repeat(390), a);
  await scan([fixed, b], 60);
  assert.equal(store.getBatch(`x:${fixed.id}`)!.state, 'review');
  assert.equal(store.getReviewNotice(7, '1')!.batchId, `x:${fixed.id}`, 'the buttons already sent keep working');
  engine.action('approve', `x:${fixed.id}`, at(70));
  await worker.run(at(71));
  assert.equal(texts().join('').replaceAll(/[^長]/g, '').length, 390);
  assert.equal(texts().at(-1), '接續');
});

test('editing a post the owner decided on does not reopen the decision', async () => {
  for (const decision of ['skip', 'mirror', 'retract'] as const) {
    const { engine, publish, sent, worker, scan } = setup();
    const a = post(0, '內容');
    if (decision === 'retract') { await scan([a], 20); await publish([a], 890); } else await scan([a], 20);
    const before = sent.length;
    engine.action(decision, `x:${a.id}`, at(900));
    await worker.run(at(901));
    const fixed = edited(950, '內容。', a);
    await scan([fixed], 960);
    await publish([fixed], 2000);
    assert.equal(sent.length, before, decision);
  }
});

test('editing an X post registered as a manual copy does not send it back', async () => {
  const { store, scan, publish, sent } = setup();
  const a = post(0, '搬過來的');
  const native: SourcePost = { ...post(-50, '搬過來的'), platform: 'bluesky', id: 'n1', authorId: 'did:owner' };
  store.addPost(native, 'ready', 'manual_x_reminder', at(-50)); store.addMirror(native, at(-50));
  store.db.prepare('INSERT INTO manual_x_links VALUES(?,?)').run('mirror:bluesky:n1', a.id);
  const fixed = edited(60, '完全改寫過的另一段文字', a);
  await scan([fixed], 100);
  assert.equal(store.getPost('x', fixed.id)!.reason, 'manual_mirror_registered');
  await publish([fixed], 890);
  assert.equal(sent.length, 0);
});

/** Platforms that remember what is standing on them, so a test can compare the end result with X. */
function live(destinations: Destination[] = ['bluesky'], env: Record<string, string> = {}) {
  const config = loadConfig({ DATA_DIR: join(tmpdir(), 'wherry-edits-unused'), DESTINATIONS: destinations.join(','), BLUESKY_ENABLED: 'true', X_ENABLED: 'true', X_HANDLE: 'owner', ...env });
  const store = new Store(':memory:');
  const states = new Map<string, XPostState>();
  const engine = new Engine(store, config, offline, async key => states.get(key) ?? { state: 'live' });
  engine.ingest(snapshot([], -1000), at(-1000));
  for (const platform of ['bluesky', 'sharkey'] as const) engine.ingest({ ...snapshot([], -900), platform, accountId: `did:${platform}` }, at(-900));
  const standing = new Map<string, { text: string; parent?: string; destination: Destination }>();
  const keys: string[] = [];
  const hooks: { beforePublish?: (part: PublishPart) => Promise<void> | void; afterPublish?: (part: PublishPart) => Promise<void> | void; onRetract?: (ref: RemoteRef) => void; onEdit?: (ref: RemoteRef, part: PublishPart) => Promise<void> | void } = {};
  let count = 0;
  const publishers = new Map(destinations.map(destination => [destination, { destination,
    async publish(part: PublishPart, context: PublishContext): Promise<RemoteRef> {
      await hooks.beforePublish?.(part);
      assert.ok(!keys.includes(context.idempotencyKey), 'every copy has its own idempotency key'); keys.push(context.idempotencyKey);
      assert.ok(!context.parent || standing.has(context.parent.id), 'never replies to a removed copy');
      const ref = { id: `${destination}-${++count}` };
      standing.set(ref.id, { text: part.text, parent: context.parent?.id, destination });
      await hooks.afterPublish?.(part);
      return ref;
    },
    async retract(ref: RemoteRef) { hooks.onRetract?.(ref); standing.delete(ref.id); },
    // Bluesky has no editing; the others change a copy where it stands.
    ...(destination === 'bluesky' ? {} : { async edit(ref: RemoteRef, part: PublishPart) {
      await hooks.onEdit?.(ref, part);
      const copy = standing.get(ref.id); if (copy) copy.text = part.text;
      return ref;
    }, editable: (_ref: RemoteRef, part: PublishPart) => !part.poll }) } satisfies Publisher] as const));
  const worker = new Worker(engine, publishers as unknown as Map<Destination, Publisher>);
  const scan = async (posts: SourcePost[], seconds: number) => {
    await collectCycle(engine, [{ platform: 'x', async collect() { return snapshot(posts, seconds); } } as unknown as Collector], at(seconds));
    for (const platform of ['bluesky', 'sharkey'] as const) engine.ingest({ ...snapshot([], seconds), platform, accountId: `did:${platform}` }, at(seconds));
    engine.sealReady(at(seconds));
  };
  const cycle = async (posts: SourcePost[], seconds: number) => { await scan(posts, seconds); await worker.run(at(seconds + 1)); };
  const wall = (destination: Destination = 'bluesky') => [...standing.values()].filter(copy => copy.destination === destination && !/^(🔗|⚠️)/u.test(copy.text)).map(copy => copy.text);
  const clean = () => {
    assert.deepEqual(store.events(200).filter(e => readableEvent(e.message) === undefined).map(e => e.message), []);
    assert.equal([...standing.keys()].filter(ref => !store.db.prepare("SELECT 1 FROM steps WHERE state='succeeded' AND json_extract(result,'$.id')=?").get(ref)).length, 0, 'every standing copy is on record');
  };
  return { store, engine, worker, states, standing, hooks, scan, cycle, wall, clean };
}
const toA = (a: SourcePost) => ({ replyToId: a.id, replyToAuthorId: 'owner' });

test('an edit after publication changes the copies in place, and replaces them only on Bluesky', async () => {
  for (const target of [0, 1, 2]) {
    const { store, cycle, wall, standing, clean } = live(['bluesky', 'sharkey', 'argon', 'telegram'], { TELEGRAM_ENABLED: 'true', SHARKEY_ENABLED: 'true', SHARKEY_URL: 'https://sharkey.example', ARGON_ENABLED: 'true', ARGON_URL: 'https://blog.example' });
    const thread = [post(0, '一')]; thread.push(reply(10, '二', thread[0]!)); thread.push(reply(20, '三', thread[1]!));
    await cycle(thread, 30); await cycle(thread, 890);
    assert.deepEqual(wall(), ['一', '二', '三']);
    const kept = [...standing].filter(([, copy]) => copy.destination === 'bluesky').slice(0, target).map(([ref]) => ref);
    const editable = [...standing].filter(([, copy]) => copy.destination !== 'bluesky').map(([ref]) => ref);
    assert.equal(editable.length, 7);
    const now = [...thread]; now[target] = edited(1500, '改過', thread[target]!, target ? toA(thread[target - 1]!) : {});
    for (const time of [1510, 1700, 3000, 6000]) await cycle(now, time);
    const wanted = ['一', '二', '三'].with(target, '改過');
    assert.deepEqual(wall(), wanted);
    assert.deepEqual([...standing].filter(([, copy]) => copy.destination !== 'bluesky').map(([ref]) => ref), editable, 'nothing deleted or sent anew where it can be edited');
    assert.deepEqual(wall('sharkey').map(text => text.split('\n')[0]), wanted);
    assert.deepEqual(wall('telegram'), wanted);
    assert.deepEqual(wall('argon'), [wanted.join('\n\n')], 'one 說說, whole');
    assert.ok(kept.every(ref => standing.has(ref)), 'earlier posts keep their copies, replies and likes');
    assert.equal(store.batches(9).length, 1);
    assert.equal(store.batches(9)[0]!.id, `x:${now[0]!.id}`);
    assert.match([...standing.values()].find(copy => copy.text.startsWith('🔗'))!.text, new RegExp(now[0]!.id));
    assert.ok(store.jobs(20).every(job => job.state === 'succeeded'));
    clean();
  }
});

test('two quick edits after publication leave only the last version, which can still be withdrawn or deleted', async () => {
  for (const end of ['withdraw', 'delete'] as const) {
    const { engine, worker, cycle, wall, standing, states, clean } = live();
    const a = post(0, '一'), b = reply(10, '二', a);
    await cycle([a, b], 20); await cycle([a, b], 890);
    const a2 = edited(900, '一改', a), a3 = edited(1000, '一再改', a2);
    await cycle([a2, b], 950); await cycle([a3, b], 1070);
    assert.deepEqual(wall(), ['一再改', '二']);
    if (end === 'withdraw') { engine.action('retract', `x:${a3.id}`, at(1100)); await worker.run(at(1101)); } else {
      for (const gone of [a3, b]) states.set(gone.id, { state: 'gone' });
      const other = post(5000, '另一則');
      await cycle([other], 5010); await cycle([other], 9000);
    }
    assert.deepEqual([...standing.values()].filter(copy => /一|二/.test(copy.text) && copy.text !== '另一則'), [], end);
    clean();
  }
});

test('an edit while its thread is being sent, or waiting to be tried again, still ends in one correct thread', async () => {
  for (const target of [0, 1]) for (const moment of ['before', 'after', 'last', 'rejected'] as const) {
    const { cycle, scan, worker, wall, hooks, clean, store } = live();
    const a = post(0, '一'), b = reply(10, '二', a), c = reply(20, '三', b);
    const now = target ? [a, edited(895, '二改', b, toA(a)), c] : [edited(895, '一改', a), b, c];
    await cycle([a, b, c], 30); await scan([a, b, c], 890);
    assert.deepEqual(wall(), []);
    const act = async (part: PublishPart) => {
      if (part.text !== (moment === 'last' ? '三' : '二')) return;
      delete hooks.beforePublish; delete hooks.afterPublish;
      await scan(now, 900);
      if (moment === 'rejected') throw Object.assign(new Error('Too many requests'), { status: 429, uncertain: false });
    };
    if (moment === 'before' || moment === 'rejected') hooks.beforePublish = act; else hooks.afterPublish = act;
    await worker.run(at(891));
    for (const time of [1000, 1200, 2500]) await cycle(now, time);
    assert.deepEqual(wall(), target ? ['一', '二改', '三'] : ['一改', '二', '三'], `${target} ${moment}`);
    assert.equal(store.jobs(9).filter(job => job.state !== 'succeeded').length, 0);
    clean();
  }
});

test('a delivery that has not succeeded yet goes out with the edited reply', async () => {
  const { cycle, wall, hooks } = live();
  const a = post(0, '一'), b = reply(10, '二', a);
  hooks.beforePublish = () => { throw Object.assign(new Error('Too many requests'), { status: 429, uncertain: false }); };
  await cycle([a, b], 20); await cycle([a, b], 890);
  const b2 = edited(900, '二改', b, toA(a));
  await cycle([a, b2], 905);
  delete hooks.beforePublish;
  await cycle([a, b2], 1200);
  assert.deepEqual(wall(), ['一', '二改']);
});

test('when an outdated copy cannot be deleted nothing is posted twice, and a retry finishes the job', async () => {
  const { store, engine, worker, cycle, wall, hooks, clean } = live();
  const a = post(0, '一'), b = reply(10, '二', a);
  await cycle([a, b], 20); await cycle([a, b], 890);
  hooks.onRetract = () => { throw Object.assign(new Error('message can\'t be deleted'), { status: 400 }); };
  const a2 = edited(900, '一改', a);
  await cycle([a2, b], 950); await cycle([a2, b], 1200);
  assert.deepEqual(wall(), ['一', '二'], 'the old thread stands rather than two');
  const job = store.jobs(9).find(each => each.kind === 'publish')!;
  assert.equal(job.state, 'failed');
  assert.match(store.events(9).map(e => readableEvent(e.message)).join('\n'), /新版還沒發/);
  delete hooks.onRetract;
  engine.action('retry', job.id, at(1300)); await worker.run(at(1301));
  assert.deepEqual(wall(), ['一改', '二']);
  clean();
});

test('withdrawing a thread whose outdated copies are still being removed takes everything down', async () => {
  const { engine, worker, cycle, standing, hooks } = live();
  const a = post(0, '一'), b = reply(10, '二', a);
  await cycle([a, b], 20); await cycle([a, b], 890);
  hooks.onRetract = () => { throw Object.assign(new Error('busy'), { status: 503 }); };
  const a2 = edited(900, '一改', a);
  await cycle([a2, b], 950);
  delete hooks.onRetract;
  engine.action('retract', `x:${a2.id}`, at(960));
  await worker.run(at(961)); await worker.run(at(2000));
  assert.equal(standing.size, 0);
});

test('an edited version that needs the owner leaves the published copies alone and says so once', async () => {
  const { store, cycle, wall, states, clean } = live();
  const a = post(0, '一'), b = reply(10, '二', a);
  await cycle([a, b], 20); await cycle([a, b], 890);
  const a2 = edited(900, '長'.repeat(400), a);
  states.set(a.id, { state: 'edited', latestId: a2.id });
  for (const time of [950, 1500, 4000]) await cycle([a2, b], time);
  assert.deepEqual(wall(), ['一', '二']);
  assert.equal(store.events(99).filter(e => e.level === 'error').length, 1);
  clean();
  const a3 = edited(4100, '一改', a2);
  await cycle([a3, b], 4200);
  assert.deepEqual(wall(), ['一改', '二'], 'a later version that can go out does');
});

test('an approved long post stays approved through a typo fix', async () => {
  const { engine, worker, cycle, wall } = live();
  const a = post(0, '長'.repeat(400));
  await cycle([a], 20);
  engine.action('approve', `x:${a.id}`, at(30)); await worker.run(at(31));
  await cycle([edited(60, '短'.repeat(400), a)], 70);
  assert.equal(wall().join('').replaceAll(/[^長]/g, ''), '');
  assert.equal(wall().join('').replaceAll(/[^短]/g, '').length, 400);
});

test('an edit that settles the question lets a held thread go out by itself', async () => {
  const { store, cycle, wall, clean } = live();
  const a = post(0, '長'.repeat(400)), b = reply(10, '接續', a);
  await cycle([a, b], 20);
  assert.equal(store.batches(9)[0]!.state, 'review');
  const a2 = edited(40, '改短了', a), c = reply(50, '最後', b);
  await cycle([a2, b, c], 60);
  assert.equal(store.batches(9)[0]!.state, 'open');
  await cycle([a2, b, c], 890);
  assert.deepEqual(wall(), ['改短了', '接續', '最後']);
  clean();
});

test('a held post the owner was told to post by hand waits for a yes even once it could go out', async () => {
  const { store, engine, worker, cycle, wall, clean } = live();
  const a = post(0, '影片', { attachments: [{ kind: 'video', url: 'https://video.twimg.com/a.mp4', alt: '' }] });
  await cycle([a], 20);
  const a2 = edited(40, '改成文字', a);
  await cycle([a2], 60); await cycle([a2], 890);
  assert.deepEqual(wall(), []);
  assert.equal(store.events(50).filter(e => e.level === 'error' && /can be published now/.test(e.message)).length, 1);
  engine.action('approve', `x:${a2.id}`, at(900)); await worker.run(at(901));
  assert.deepEqual(wall(), ['改成文字']);
  clean();
});

test('a decision holds through any number of edits', async () => {
  for (const decision of ['skip', 'mirror', 'retract'] as const) {
    const { engine, worker, cycle, standing } = live();
    const a = post(0, '內容');
    await cycle([a], 20);
    if (decision === 'retract') await cycle([a], 890);
    engine.action(decision, `x:${a.id}`, at(891)); await worker.run(at(892));
    const b = edited(900, '內容二', a), c = edited(1000, '內容三', b);
    await cycle([b], 910);
    for (const time of [1010, 2500, 5000]) await cycle([c], time);
    assert.equal(standing.size, 0, decision);
  }
});

test('registering any version of a manual copy blocks all of them', async () => {
  for (const [stored, registered] of [['old', 'new'], ['new', 'old']] as const) {
    const { store, engine, cycle, standing } = live();
    const a = post(0, '搬過來的'), a2 = edited(30, '完全改寫過的另一段文字', a);
    const native: SourcePost = { ...post(-50, '搬過來的'), platform: 'bluesky', id: 'n1', authorId: 'did:bluesky' };
    store.addPost(native, 'ready', 'manual_x_reminder', at(-50)); store.addMirror(native, at(-50));
    await cycle([stored === 'old' ? a : a2], 40);
    engine.registerManualMirror('bluesky:n1', (registered === 'new' ? a2 : a).id, at(50));
    for (const time of [60, 890, 2000]) await cycle([a2], time);
    assert.equal(standing.size, 0, `${stored} stored, ${registered} registered`);
  }
});

test('posts of one second stay in the order they were written after an edit', async () => {
  for (const seen of ['never', 'before'] as const) for (const linked of ['new', 'old'] as const) {
    const { cycle, wall } = live();
    // One second on X's clock, a few milliseconds apart in their ids.
    const near = (ms: number) => String((BigInt(base + ms) - 1288834974657n) << 22n);
    const a = { ...post(0, '一'), id: near(300) }, b = { ...reply(0, '二', a), id: near(400) }, c = { ...reply(0, '三', b), id: near(500) };
    if (seen === 'before') await cycle([a, b, c], 20);
    const a2 = edited(30, '一改', a);
    const now = [a2, { ...b, replyToId: linked === 'new' ? a2.id : a.id }, c];
    await cycle(now, 60); await cycle(now, 890);
    assert.deepEqual(wall(), ['一改', '二', '三'], `${seen} ${linked}`);
  }
});

test('an edit only the old post\'s own page reveals is treated like any other', async () => {
  const held = live();
  const long = post(0, '長'.repeat(400)), short = post(30, '長'.repeat(390));
  await held.cycle([long], 20);
  held.states.set(long.id, { state: 'edited', latestId: short.id });
  await held.cycle([short], 60); await held.cycle([short], 890);
  assert.equal(held.store.getBatch(`x:${short.id}`)!.state, 'review', 'still the owner\'s question');
  assert.deepEqual(held.wall(), []);

  // Published, and the new version was already taken in as a post of its own.
  const sent = live();
  const a = post(0, '一'), b = reply(10, '二', a), a2 = post(900, '一改');
  await sent.cycle([a, b], 20); await sent.cycle([a, b], 890);
  sent.states.set(a.id, { state: 'edited', latestId: a2.id });
  for (const time of [950, 1400, 2500, 4000]) await sent.cycle([a2, b], time);
  assert.deepEqual(sent.wall(), ['一改', '二']);
  assert.equal(sent.store.batches(9).length, 1);
  sent.clean();
});

test('a link between versions that arrives a scan late still leaves one of them', async () => {
  const { cycle, wall, store, engine } = live();
  const a = post(0, '一'), b = reply(10, '二', a);
  await cycle([a, b], 20);
  const plain = post(30, '一改');
  (engine as unknown as { xPostState: () => Promise<undefined> }).xPostState = async () => undefined;
  await cycle([plain, b], 60);
  assert.equal(store.batches(9).length, 2, 'nothing says they are one post yet');
  await cycle([{ ...plain, earlierVersions: [a.id] }, b], 120);
  await cycle([{ ...plain, earlierVersions: [a.id] }, b], 940);
  assert.deepEqual(wall(), ['一改', '二']);
});

test('mentions in an edited post are still mapped', async () => {
  const { store, cycle, wall } = live(['telegram'], { TELEGRAM_ENABLED: 'true' });
  store.setMentionMapping('friend', { telegram: '@pal_name' });
  const mention = (text: string) => ({ mentions: [{ handle: 'friend', start: text.indexOf('@'), end: text.length }] });
  const a = post(0, '一'), b = reply(10, '嗨 @friend', a, mention('嗨 @friend'));
  await cycle([a, b], 20); await cycle([a, b], 890);
  const before = wall('telegram');
  store.prune(at(900));
  await cycle([a, edited(900, '你好 @friend', b, { ...toA(a), ...mention('你好 @friend') })], 950);
  assert.match(before[1]!, /pal/); assert.match(wall('telegram')[1]!, /^你好 .*pal/);
  assert.equal(wall('telegram').length, 2);
});

const TELEGRAM = { TELEGRAM_ENABLED: 'true' };

test('an edit in place that fails for now is repeated, and one refused for good leaves the old copy and says so', async () => {
  const { store, engine, worker, cycle, wall, standing, hooks, clean } = live(['telegram'], TELEGRAM);
  const a = post(0, '一'), b = reply(10, '二', a);
  await cycle([a, b], 20); await cycle([a, b], 890);
  const ids = [...standing.keys()];
  // A lost answer says nothing about whether it arrived, but editing twice does no harm.
  hooks.onEdit = () => { delete hooks.onEdit; throw Object.assign(new Error('timeout'), { uncertain: true }); };
  const a2 = edited(900, '一改', a);
  await cycle([a2, b], 950);
  assert.equal(store.jobs(9)[0]!.state, 'pending');
  await cycle([a2, b], 1100);
  assert.deepEqual(wall('telegram'), ['一改', '二']);
  hooks.onEdit = () => { throw Object.assign(new Error('message can\'t be edited'), { status: 400 }); };
  const a3 = edited(1200, '一再改', a2);
  await cycle([a3, b], 1250);
  assert.deepEqual(wall('telegram'), ['一改', '二']);
  assert.equal(store.jobs(9)[0]!.state, 'failed');
  assert.match(store.events(9).map(e => readableEvent(e.message)).join('\n'), /仍是舊版/);
  delete hooks.onEdit;
  engine.action('retry', store.jobs(9)[0]!.id, at(1300)); await worker.run(at(1301));
  assert.deepEqual(wall('telegram'), ['一再改', '二']);
  assert.deepEqual([...standing.keys()], ids);
  engine.action('retract', `x:${a3.id}`, at(1400)); await worker.run(at(1401));
  assert.equal(standing.size, 0, 'an edited copy can still be withdrawn');
  clean();
});

test('a second edit while the first is being made ends on the last version', async () => {
  const { cycle, scan, wall, standing, hooks, clean } = live(['telegram'], TELEGRAM);
  const a = post(0, '一'), b = reply(10, '二', a);
  await cycle([a, b], 20); await cycle([a, b], 890);
  const ids = [...standing.keys()], a2 = edited(900, '一改', a), a3 = edited(940, '一再改', a2);
  hooks.onEdit = async () => { delete hooks.onEdit; await scan([a3, b], 951); };
  await cycle([a2, b], 950); await cycle([a3, b], 1100);
  assert.deepEqual(wall('telegram'), ['一再改', '二']);
  assert.deepEqual([...standing.keys()], ids);
  clean();
});

test('a long post that changes its number of parts keeps what it can and re-sends the rest in order', async () => {
  for (const [before, after] of [[2, 3], [3, 2], [2, 2]] as const) {
    const { engine, worker, cycle, wall, standing, clean } = live(['telegram'], TELEGRAM);
    const long = (parts: number, mark: string) => mark.repeat(4000 * (parts - 1) + 1000);
    const a = post(0, long(before, '長')), b = reply(10, '接續', a);
    await cycle([a, b], 20);
    engine.action('approve', `x:${a.id}`, at(30)); await worker.run(at(31));
    assert.equal(wall('telegram').length, before + 1);
    const copies = () => [...standing].filter(([, copy]) => !copy.text.startsWith('⚠️')).map(([ref]) => ref), ids = copies();
    await cycle([edited(60, long(after, '短'), a), b], 70); await cycle([b], 200);
    assert.equal(wall('telegram').length, after + 1);
    assert.equal(wall('telegram').slice(0, -1).join('').replaceAll(/[^短]/g, '').length, long(after, '短').length);
    assert.equal(wall('telegram').at(-1), '接續');
    assert.deepEqual(copies().filter(ref => ids.includes(ref)), before === after ? ids : ids.slice(0, Math.min(before, after)));
    clean();
  }
});

test('what the owner decided also holds when the link between versions arrives late', async () => {
  for (const decision of ['skip', 'mirror', 'retract', 'registered'] as const) {
    const { store, engine, worker, cycle, standing } = live();
    const a = post(0, '內容');
    if (decision === 'registered') {
      const native: SourcePost = { ...post(-50, '內容'), platform: 'bluesky', id: 'n1', authorId: 'did:bluesky' };
      store.addPost(native, 'ready', 'manual_x_reminder', at(-50)); store.addMirror(native, at(-50));
      engine.registerManualMirror('bluesky:n1', a.id, at(10));
    } else {
      await cycle([a], 20); if (decision === 'retract') await cycle([a], 890);
      engine.action(decision, `x:${a.id}`, at(891)); await worker.run(at(892));
    }
    const b = post(900, '完全改寫過的另一段文字');
    await cycle([b], 910);
    for (const time of [1000, 2000, 3000]) await cycle([{ ...b, earlierVersions: [a.id] }], time);
    assert.equal(standing.size, 0, decision);
  }
});

test('published copies stay up while an edited version waits for a yes, however the edit came to light', async () => {
  const { store, engine, worker, cycle, wall, states } = live(['bluesky', 'telegram'], TELEGRAM);
  const a = post(0, '一'), b = reply(10, '二', a), long = post(900, '長'.repeat(400));
  await cycle([a, b], 20); await cycle([a, b], 890);
  states.set(a.id, { state: 'edited', latestId: long.id });
  for (const time of [950, 1500, 4000]) await cycle([long, b], time);
  assert.deepEqual([wall(), wall('telegram')], [['一', '二'], ['一', '二']]);
  assert.equal(store.getBatch(`x:${long.id}`)!.state, 'review');
  engine.action('approve', `x:${long.id}`, at(4100)); await worker.run(at(4101));
  await cycle([long, b], 9000);
  assert.ok(!wall('telegram').includes('一'), 'the old version goes once the new one is out');
});

test('a version waiting to be sent and then outdone by one that needs a yes does not take the copy down', async () => {
  const { store, engine, cycle, wall, states } = live(['bluesky', 'telegram'], TELEGRAM);
  const a = post(0, '一');
  await cycle([a], 20); await cycle([a], 890);
  engine.setPaused(true);
  const b = edited(900, '一改', a), c = edited(1000, '長'.repeat(400), b);
  await cycle([b], 950);
  states.set(b.id, { state: 'edited', latestId: c.id });
  for (const time of [1050, 1500, 4000]) await cycle([c], time);
  assert.deepEqual([wall(), wall('telegram')], [['一'], ['一']]);
  assert.equal(store.events(99).filter(e => e.level === 'error').length, 1);
  engine.setPaused(false);
  await cycle([c], 4200);
  assert.deepEqual([wall(), wall('telegram')], [['一改'], ['一改']]);
});

test('a post edited and then deleted while paused is taken down, and only that one', async () => {
  for (const target of [0, 1]) {
    const { engine, cycle, wall, states } = live(['bluesky', 'telegram'], TELEGRAM);
    const a = post(0, '一'), b = reply(10, '二', a);
    await cycle([a, b], 20); await cycle([a, b], 890);
    engine.setPaused(true);
    const changed = target ? edited(900, '二改', b, toA(a)) : edited(900, '一改', a);
    await cycle(target ? [a, changed] : [changed, b], 950);
    states.set(changed.id, { state: 'gone' });
    const other = post(5000, '另一則'), rest = [target ? a : b, other];
    await cycle(rest, 5010);
    const left = [target ? '一' : '二'];
    assert.deepEqual([wall(), wall('telegram')], [left, left], 'deletions go on during a pause');
    engine.setPaused(false);
    await cycle(rest, 5100);
    assert.deepEqual([wall(), wall('telegram')], [left, left]);
  }
});

test('a question about something else than length survives an edit that is merely too long', async () => {
  for (const kind of ['by hand', 'branch'] as const) {
    const { store, cycle, wall } = live();
    const a = post(0, '一', kind === 'by hand' ? { metadataComplete: false } : {});
    const more = kind === 'branch' ? [reply(10, '二', a), reply(20, '另一支', a)] : [];
    await cycle([a, ...more], 30);
    assert.equal(store.batches(9)[0]!.state, 'review');
    const b = edited(40, '長'.repeat(400), a), c = edited(60, '短', b);
    await cycle([b, ...more], 50); await cycle([c, ...more], 70); await cycle([c, ...more], 890);
    assert.equal(store.batches(9)[0]!.state, 'review', kind);
    assert.deepEqual(wall(), []);
  }
});

test('a pause in the middle of a replacement removes nothing more', async () => {
  const { engine, cycle, wall, hooks } = live();
  const a = post(0, '一'), b = reply(10, '二', a), a2 = edited(900, '一改', a);
  await cycle([a, b], 20); await cycle([a, b], 890);
  hooks.onRetract = () => { delete hooks.onRetract; engine.setPaused(true); };
  await cycle([a2, b], 950); await cycle([a2, b], 1200);
  assert.equal(wall().length, 2, 'only the copy already being deleted (the link at the end) is gone');
  engine.setPaused(false);
  await cycle([a2, b], 1300);
  assert.deepEqual(wall(), ['一改', '二']);
});

test('an edit arriving just before a rate limit does not shorten the wait', async () => {
  const { store, cycle, scan, wall, hooks } = live(['telegram'], TELEGRAM);
  const a = post(0, '一'), b = reply(10, '二', a), a2 = edited(880, '一改', a);
  await cycle([a, b], 20);
  hooks.beforePublish = async part => {
    if (part.text !== '二') return;
    delete hooks.beforePublish;
    await scan([a2, b], 891);
    throw Object.assign(new Error('Too many requests'), { status: 429, retryAfter: 600, uncertain: false });
  };
  await cycle([a, b], 890);
  assert.ok(store.jobs(9)[0]!.dueAt >= at(1490));
  await cycle([a2, b], 1600);
  assert.deepEqual(wall('telegram'), ['一改', '二']);
});
