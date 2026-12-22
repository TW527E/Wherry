import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime, createWeb } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { Store } from '../src/store.js';

test('runtime shutdown drains an owner-triggered worker before releasing the database', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-stop-'));
  const config = loadConfig({ DATA_DIR: directory, DESTINATIONS: 'telegram' });
  const runtime = createRuntime(config);
  t.after(async () => { await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  runtime.publishers.set('telegram', { destination: 'telegram', async publish() {
    started.resolve();
    await release.promise;
    return { id: 'offline', messageIds: [1], chatId: '1' };
  } });
  const instant = new Date().toISOString();
  const batchId = runtime.engine.schedule({ text: 'offline body', dueAt: instant }, instant);
  const job = runtime.store.jobsForAggregate(batchId).find(job => job.kind === 'publish')!;
  const running = runtime.worker.run(instant);
  await started.promise;
  let stopped = false;
  const stopping = runtime.stop().then(() => { stopped = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(stopped, false, 'shutdown must wait for the active publication receipt');
  release.resolve();
  await Promise.all([running, stopping]);
  const store = new Store(config.databasePath);
  try {
    assert.equal(store.getJob(job.id)!.state, 'succeeded');
    assert.ok(store.hasDeliveryEvidence(job.id));
    const unlock = store.acquireRuntimeLock();
    unlock();
  } finally { store.close(); }
});

test('command polling retains only live timer handles between polls', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const clear = t.mock.method(globalThis, 'clearInterval');
  const directory = mkdtempSync(join(tmpdir(), 'wherry-timers-'));
  const runtime = createRuntime(loadConfig({ DATA_DIR: directory, APP_MODE: 'live', TELEGRAM_ENABLED: 'true',
    TELEGRAM_BOT_TOKEN: 'offline', TELEGRAM_OWNER_ID: '1', TELEGRAM_POLL_COMMANDS: 'true' }));
  t.after(async () => { await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  let polls = 0;
  runtime.telegram!.getUpdates = async () => { polls++; return []; };
  runtime.telegram!.setMyCommands = async () => {};
  runtime.start();
  await new Promise(resolve => setImmediate(resolve));
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(500);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(polls, 6);
  await runtime.stop();
  assert.equal(clear.mock.callCount(), 4, 'only three intervals (poll, flush, housekeeping) and the next pending poll require cleanup');
});

test('web UI: held batches say whether approve can publish, and a schedule without dueAt means now', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-web-'));
  const runtime = createRuntime(loadConfig({ DATA_DIR: directory, DESTINATIONS: 'telegram' }));
  const app = await createWeb(runtime);
  t.after(async () => { await app.close(); await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  const now = new Date().toISOString();
  const post = (id: string, extra: object) => ({ platform: 'x' as const, id, authorId: 'owner', createdAt: now, text: `post ${id}`, url: `https://x.com/owner/status/${id}`,
    relationKnown: true, visibility: 'public' as const, attachments: [], metadataComplete: true, replyToId: null, ...extra });
  for (const [id, reason, extra] of [['1', 'possible_manual_mirror', {}], ['2', 'poll_details_unavailable', { poll: true }]] as const) {
    runtime.store.addBatch({ id: `x:${id}`, platform: 'x', rootId: id, rootCreatedAt: now, cutoffAt: now, settleAt: now, state: 'review', reason });
    runtime.store.addPost(post(id, extra), 'mirror_review', reason, now, `x:${id}`);
  }
  const status = (await app.inject({ method: 'GET', url: '/api/status' })).json();
  assert.deepEqual(Object.fromEntries(status.held.map((b: { id: string; approvable: boolean }) => [b.id, b.approvable])), { 'x:1': true, 'x:2': false });
  assert.equal(status.held.find((b: { id: string }) => b.id === 'x:1').text, 'post 1');
  const scheduled = await app.inject({ method: 'POST', url: '/api/schedule', headers: { 'content-type': 'application/json' }, payload: { text: 'right now' } });
  assert.equal(scheduled.statusCode, 200, scheduled.body);
  // A job that can never deliver (an expired poll) can be given up; the reason it failed is kept.
  const action = (id: string) => app.inject({ method: 'POST', url: '/api/action', headers: { 'content-type': 'application/json' }, payload: { action: 'cancel', id } });
  const stuck = runtime.store.enqueue('publish', 'x:2', 'telegram', now);
  runtime.store.updateJob(stuck, 'review', 'The X poll expired before delivery; it will not be reopened');
  assert.equal((await action(stuck)).statusCode, 200);
  assert.deepEqual([runtime.store.getJob(stuck)!.state, runtime.store.getJob(stuck)!.error], ['cancelled', 'The X poll expired before delivery; it will not be reopened']);
  assert.equal((await action(stuck)).statusCode, 400, 'only failed/review/unknown jobs can be cancelled');
});

function liveTelegram(t: { after(fn: () => Promise<void>): void }, extra: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-commands-'));
  const runtime = createRuntime(loadConfig({ DATA_DIR: directory, APP_MODE: 'live', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'offline', TELEGRAM_OWNER_ID: '1', TELEGRAM_POLL_COMMANDS: 'true', ...extra }));
  t.after(async () => { await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  const said: string[] = [];
  const telegram = runtime.telegram!;
  telegram.setMyCommands = async () => {};
  telegram.sendPlain = (async (text: string) => { said.push(text); return { message_id: said.length }; }) as never;
  telegram.deleteMessage = (async () => true) as never;
  return { runtime, telegram, said };
}
const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 500 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(done(), 'timed out');
};
const message = (id: number, extra: object) => ({ update_id: id, message: { message_id: id, chat: { id: 1, type: 'private' }, from: { id: 1 }, ...extra } });

test('a Telegram outage is logged once, retried ever more slowly, and its end is noted', async t => {
  const { runtime, telegram } = liveTelegram(t);
  let polls = 0, down = true;
  telegram.getUpdates = (async () => { polls++; if (down) throw new Error('network down'); await new Promise(resolve => setTimeout(resolve, 20)); return []; }) as never;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
  runtime.start();
  await settle();
  assert.equal(polls, 1);
  t.mock.timers.tick(500); await settle();
  assert.equal(polls, 1, 'half a second is no longer enough');
  t.mock.timers.tick(500); await settle();
  assert.equal(polls, 2);
  t.mock.timers.tick(2000); await settle();
  assert.equal(polls, 3);
  const failures = () => runtime.store.events(50).filter(e => /polling failed/.test(e.message)).length;
  assert.equal(failures(), 1);
  down = false;
  t.mock.timers.tick(4000); await settle(); t.mock.timers.tick(20); await settle();
  assert.ok(runtime.store.events(50).some(e => e.message === 'Telegram command polling recovered after 3 failures'));
  t.mock.timers.tick(500); await settle();
  assert.equal(polls, 5, 'back to the normal pace');
  t.mock.timers.tick(20); t.mock.timers.reset();
});

test('installing an uploaded X session waits for the scan without blocking other commands', async t => {
  const { runtime, telegram, said } = liveTelegram(t, { X_ENABLED: 'true', X_HANDLE: 'owner' });
  const scan = Promise.withResolvers<void>();
  const order: string[] = [];
  runtime.collectors.splice(0, runtime.collectors.length, { platform: 'x', async collect() {
    order.push('scan'); await scan.promise; order.push('scanned');
    return { platform: 'x', accountId: 'owner', posts: [], fetchedAt: new Date().toISOString(), complete: true, warnings: [] };
  }, async close() { order.push('closed'); } } as never);
  // A session for someone else is refused before a browser would open, which is all this test needs.
  telegram.downloadFile = (async () => Buffer.from(JSON.stringify({ kind: 'crosspost-x-session', version: 1, handle: 'other', exportedAt: '', state: { cookies: [{ name: 'auth_token', value: 'v', domain: '.x.com' }] } }))) as never;
  let updates: unknown[] = [message(1, { document: { file_id: 'f', file_name: 'x-session.json' }, caption: '/session' }), message(2, { text: '/pause' }), message(3, { text: '/status' }), message(4, { text: '/resume' })];
  telegram.getUpdates = (async () => { const batch = updates; updates = []; if (!batch.length) await new Promise(resolve => setTimeout(resolve, 20)); return batch; }) as never;
  void runtime.once();
  await until(() => order.includes('scan'));
  runtime.start();
  await until(() => said.some(text => text.includes('已恢復發布')));
  assert.ok(said.some(text => text.includes('等目前這次檢查結束就安裝')));
  assert.ok(said.some(text => text.includes('發布已暫停')), '/status shows the pause');
  assert.deepEqual(order, ['scan'], 'the running scan keeps its browser');
  scan.resolve();
  await until(() => said.some(text => text.includes('session 安裝失敗')));
  assert.deepEqual(order.slice(0, 3), ['scan', 'scanned', 'closed']);
});
