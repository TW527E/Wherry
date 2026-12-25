import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { PlatformError } from '../src/platforms/parse.js';
import { TelegramClient } from '../src/platforms/telegram.js';
import { SafeHttp } from '../src/security/http.js';
import { serve } from '../src/service.js';
import { SettingsPanel } from '../src/telegram-settings.js';
import type { HttpOptions } from '../src/types.js';

const BOT = { TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: '123:offline', TELEGRAM_OWNER_ID: '1', TELEGRAM_POLL_COMMANDS: 'true' };
function inside(t: TestContext, toml: string): void {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-service-')), before = process.cwd();
  process.chdir(directory);
  writeFileSync('wherry.toml', toml);
  t.after(() => { process.chdir(before); rmSync(directory, { recursive: true, force: true }); });
}
const until = async (condition: () => boolean): Promise<void> => {
  for (let i = 0; !condition(); i++) { if (i > 3000) assert.fail('timed out'); await new Promise(resolve => setTimeout(resolve, 10)); }
};
const freePort = (): Promise<number> => new Promise(resolve => {
  const server = createServer().listen(0, '127.0.0.1', () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); });
});

test('the service picks up changed settings by itself and still stops when told to', async t => {
  const port = await freePort();
  inside(t, `port = ${port}\ndata_dir = "./state"\n`);
  t.mock.method(console, 'log', () => {});
  const changes: Array<() => void> = [];
  const panel = { changed: () => new Promise<void>(resolve => { changes.push(resolve); }), started: async () => {} } as unknown as SettingsPanel;
  const running = serve({}, panel);
  const status = async (): Promise<{ sources: string[]; events: Array<{ message: string }> }> => {
    const response = await fetch(`http://127.0.0.1:${port}/api/status`);
    // While it changes over, a request can still reach the old one.
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.json() as never;
  };
  await until(() => changes.length === 1);
  let first: Awaited<ReturnType<typeof status>> | undefined;
  await until(() => { void status().then(s => { first = s; }, () => undefined); return first !== undefined; });
  assert.deepEqual(first!.sources, ['x']);
  writeFileSync('wherry.toml', readFileSync('wherry.toml', 'utf8') + 'sources = []\n');
  changes[0]!();
  let second: typeof first;
  await until(() => { void status().then(s => { if (!s.sources.length) second = s; }, () => undefined); return second !== undefined; });
  assert.ok(second!.events.some(e => /新設定已套用|New settings are in use/.test(e.message)));
  assert.equal(changes.length, 2, 'it listens for the next change');
  process.emit('SIGTERM');
  await running;
  await assert.rejects(fetch(`http://127.0.0.1:${port}/healthz`));
});

test('a preview answers its owner only when it has the settings menu', async t => {
  inside(t, Object.entries({ enabled: true, bot_token: '123:offline', owner_id: '1', poll_commands: true }).reduce((toml, [k, v]) => `${toml}${k} = ${JSON.stringify(v)}\n`, '[telegram]\n'));
  for (const panel of [undefined, new SettingsPanel({})]) {
    const runtime = createRuntime(loadConfig({ ...BOT, DATA_DIR: `./${panel ? 'with' : 'without'}` }), panel), telegram = runtime.telegram!, sent: string[] = [];
    let polls = 0;
    telegram.setMyCommands = async () => {};
    telegram.sendPlain = async text => { sent.push(text); return { id: '1', messageIds: [sent.length], chatId: '1' }; };
    telegram.getUpdates = async () => polls++ ? new Promise(() => {}) : [{ update_id: 1, message: { message_id: 1, chat: { id: 1, type: 'private' }, from: { id: 1 }, text: '/settings' } }];
    runtime.start();
    if (panel) await until(() => sent.length === 2); else await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(polls > 0, Boolean(panel));
    assert.deepEqual(sent.map(text => /⚙️ 設定/.test(text)), panel ? [true, true] : [], 'once as a greeting, once because it was asked for');
    await runtime.stop();
  }
});

test('a preview leaves the bot to a live instance, which itself keeps trying', async t => {
  t.mock.method(console, 'log', () => {});
  inside(t, '');
  for (const mode of ['preview', 'live']) {
    const runtime = createRuntime(loadConfig({ ...BOT, APP_MODE: mode, DATA_DIR: `./${mode}` }), new SettingsPanel({})), telegram = runtime.telegram!;
    let polls = 0;
    telegram.setMyCommands = async () => {};
    telegram.sendPlain = async () => ({ id: '1', messageIds: [1], chatId: '1' });
    telegram.getUpdates = async () => { polls++; throw new PlatformError('Telegram getUpdates rejected (TELEGRAM_409); HTTP 409', { status: 409 }); };
    runtime.start();
    await new Promise(resolve => setTimeout(resolve, mode === 'live' ? 1300 : 700));
    assert.equal(polls > 1, mode === 'live', mode);
    await runtime.stop();
  }
});

test('stopping does not wait for a long poll to end', async t => {
  inside(t, '');
  const runtime = createRuntime(loadConfig({ ...BOT, APP_MODE: 'live', DATA_DIR: './state' }));
  let signal: AbortSignal | undefined;
  runtime.telegram!.setMyCommands = async () => {};
  runtime.telegram!.getUpdates = async (_offset, given) => { signal = given; return new Promise(() => {}); };
  runtime.start();
  await until(() => signal !== undefined);
  const began = Date.now();
  await runtime.stop();
  assert.ok(Date.now() - began < 1000 && signal!.aborted, 'the request itself is given up as well');
});

test('an aborted request ends at once, before and after it was sent', async t => {
  const server = createServer(() => { /* never answers */ });
  await new Promise<void>(resolve => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const { port } = server.address() as { port: number };
  // The address check wants a public address; the connection is redirected to the local server underneath it.
  const { default: http } = await import('node:http'), real = http.request;
  t.mock.method(http, 'request', ((_url: URL, options: object, done: never) => real({ ...options, host: '127.0.0.1', port, path: '/', lookup: undefined } as never, done)) as never);
  const client = new SafeHttp(async () => [{ address: '93.184.216.34', family: 4 }]);
  for (const wait of [0, 50]) {
    const stop = new AbortController(), began = Date.now();
    const request = client.request('http://slow.example/', { signal: stop.signal, timeoutMs: 5000 });
    if (wait) setTimeout(() => stop.abort(), wait); else stop.abort();
    await assert.rejects(request, /External request stopped/);
    assert.ok(Date.now() - began < 1000);
  }
});

test('buttons can share a row, and the channel button asks for no more rights than posting', async () => {
  const calls: Array<{ method: string; body: Record<string, any> }> = [];
  let member: object = { status: 'administrator', can_post_messages: true };
  const client = new TelegramClient(loadConfig(BOT).telegram, { async request(url: string, options: HttpOptions = {}) {
    const method = url.split('/').at(-1)!;
    calls.push({ method, body: JSON.parse(String(options.body)) });
    const result = method === 'getChatMember' ? member : method === 'getChat' ? { title: 'News' } : { message_id: 1, chat: { id: 1 } };
    return { status: 200, headers: {}, body: Buffer.from(JSON.stringify({ ok: true, result })) };
  } });
  await client.sendPlain('menu', 'private', [[{ text: 'a', data: '1' }, { text: 'b', data: '2' }], { text: 'c', data: '3' }]);
  assert.deepEqual(calls[0]!.body.reply_markup.inline_keyboard, [[{ text: 'a', callback_data: '1' }, { text: 'b', callback_data: '2' }], [{ text: 'c', callback_data: '3' }]]);
  await client.askForChannel('pick');
  const { request_chat: pick } = calls[1]!.body.reply_markup.keyboard[0][0], granted = (rights: Record<string, boolean>) => Object.keys(rights).filter(name => rights[name]);
  assert.deepEqual([pick.chat_is_channel, granted(pick.bot_administrator_rights)], [true, ['can_manage_chat', 'can_post_messages']]);
  assert.ok(granted(pick.bot_administrator_rights).every(right => pick.user_administrator_rights[right]), 'Telegram wants the owner to hold every right the bot gets');
  assert.equal(await client.channelName('-1005'), 'News');
  assert.deepEqual(calls[2]!.body, { chat_id: '-1005', user_id: 123 });
  for (const refused of [{ status: 'member' }, { status: 'administrator', can_post_messages: false }]) {
    member = refused;
    await assert.rejects(client.channelName('-1005'), /not an administrator/);
  }
});

test('a failed restart releases the database, port and signal handlers', async t => {
  const port = await freePort();
  inside(t, `port = ${port}\ndata_dir = "./state"\n`);
  const count = () => ['SIGINT', 'SIGTERM'].map(name => process.listenerCount(name));
  const original = count();
  const trigger = Promise.withResolvers<void>();
  const panel = { changed: () => trigger.promise } as SettingsPanel;
  t.mock.method(console, 'log', () => { writeFileSync('wherry.toml', 'not valid TOML'); trigger.resolve(); });
  await assert.rejects(serve({}, panel), /line 1/);
  assert.deepEqual(count(), original);
  const runtime = createRuntime(loadConfig({ DATA_DIR: './state' }));
  await runtime.stop();
  const busy = createServer();
  await new Promise<void>(resolve => busy.listen(port, '127.0.0.1', resolve));
  t.after(() => busy.close());
  writeFileSync('wherry.toml', `port = ${port}\ndata_dir = "./state"\n`);
  await assert.rejects(serve({}), /EADDRINUSE/);
  assert.deepEqual(count(), original);
  await createRuntime(loadConfig({ DATA_DIR: './state' })).stop();
});

test('the first channel post in the same update batch as enablement survives the restart', async t => {
  inside(t, 'sources = []\n[telegram]\npublic_chat_id = "-1001"\n');
  const env = { ...BOT, DATA_DIR: './state' };
  const panel = new SettingsPanel(env), runtime = createRuntime(loadConfig({ ...env, SOURCES: '', TELEGRAM_PUBLIC_CHAT_ID: '-1001' }), panel);
  const telegram = runtime.telegram!;
  telegram.setMyCommands = async () => {};
  telegram.sendPlain = async () => ({ id: '1' });
  telegram.editMessageText = async () => {};
  telegram.answerCallbackQuery = async () => {};
  telegram.getUpdates = async () => [
    { update_id: 1, callback_query: { id: 'enable', data: 'set:in:telegram:1', from: { id: 1 }, message: { message_id: 42, chat: { id: 1, type: 'private' } } } },
    { update_id: 2, channel_post: { date: Math.ceil(Date.now() / 1000) + 1, message_id: 31, chat: { id: -1001, type: 'channel' }, text: 'first' } },
    { update_id: 3, message: { message_id: 32, chat: { id: 1, type: 'private' }, from: { id: 1 }, forward_origin: {}, text: '/pause' } },
  ];
  try {
    runtime.start();
    await until(() => runtime.store.setting<number>('telegram:update_offset', 0) === 4);
    assert.equal(runtime.store.setting<unknown[]>('telegram:inbox', []).length, 1);
    assert.equal(runtime.store.setting('paused', false), false);
  } finally { await runtime.stop(); }
});

test('replacing a bot forgets the previous bot offset and upload invitation but token rotation keeps them', async t => {
  inside(t, '');
  for (const [token, expected] of [['123:offline', undefined], ['123:changed', 100], ['456:offline', undefined]] as const) {
    const runtime = createRuntime(loadConfig({ ...BOT, APP_MODE: 'live', TELEGRAM_BOT_TOKEN: token }));
    const telegram = runtime.telegram!;
    telegram.setMyCommands = async () => {};
    const found = Promise.withResolvers<number | undefined>();
    telegram.getUpdates = async offset => { found.resolve(offset); return new Promise(() => {}); };
    try {
      runtime.start();
      assert.equal(await found.promise, expected);
      if (!expected) assert.equal(runtime.store.setting('telegram:session_until', 0), 0);
      runtime.store.setSetting('telegram:update_offset', 100);
      runtime.store.setSetting('telegram:session_until', Date.now() + 1000);
    } finally { await runtime.stop(); }
  }
});

test('shutdown during an interactive sign-in releases the serial lane', async t => {
  inside(t, '[x]\nhandle = "me"\n');
  const env = { ...BOT, X_HANDLE: 'me' };
  const entered = Promise.withResolvers<void>();
  const panel = new SettingsPanel(env, {
    loginToX: async (_x, { waitForEnter }) => { entered.resolve(); await waitForEnter(); return { authenticated: true }; },
    signIn: async () => 'me', hasVideoTools: () => true, hasScreen: true, delayMs: 1,
  });
  const runtime = createRuntime(loadConfig(env), panel), telegram = runtime.telegram!;
  telegram.setMyCommands = async () => {};
  telegram.sendPlain = async () => ({ id: '1', messageIds: [1] });
  telegram.answerCallbackQuery = async () => {};
  telegram.getUpdates = async () => [{ update_id: 1, callback_query: { id: 'login', data: 'set:login', from: { id: 1 }, message: { message_id: 2, chat: { id: 1, type: 'private' } } } }];
  runtime.start();
  await entered.promise;
  const began = Date.now();
  await runtime.stop();
  assert.ok(Date.now() - began < 1000);
  assert.equal(runtime.store.isOpen, false);
});

test('a failed database replacement leaves the original record usable and the cutover retryable', async t => {
  inside(t, '');
  const { default: fs } = await import('node:fs');
  const { syncBuiltinESMExports } = await import('node:module');
  const { Store } = await import('../src/store.js');
  const { startOver } = await import('../src/service.js');
  const config = loadConfig({ DATA_DIR: './state', APP_MODE: 'live' });
  const preview = new Store(config.databasePath);
  preview.setSetting('start_over', true);
  preview.setSetting('telegram:update_offset', 101);
  preview.close();
  const original = fs.renameSync;
  const move = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === config.databasePath) throw new Error('interrupted');
    original(from, to);
  });
  syncBuiltinESMExports();
  try { assert.throws(() => startOver(config), /interrupted/); }
  finally { move.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(fs.existsSync(config.databasePath));
  const kept = new Store(config.databasePath);
  assert.equal(kept.setting('start_over', false), true);
  kept.close();
  assert.ok(startOver(config));
  const fresh = new Store(config.databasePath);
  assert.equal(fresh.setting('telegram:update_offset', 0), 101);
  fresh.close();
});
