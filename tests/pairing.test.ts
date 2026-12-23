import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { botReady, pairBot } from '../src/pairing.js';
import { currentConfig } from '../src/settings.js';
import { pendingSetup } from '../src/setup.js';
import type { HttpOptions, Transport } from '../src/types.js';

const TOKEN = '123456:abcdefghijklmnopqrstuvwxyz', OTHER = '654321:zyxwvutsrqponmlkjihgfedcba';
const reply = (result: unknown, status = 200) => ({ status, headers: {}, body: Buffer.from(JSON.stringify(status === 200 ? { ok: true, result } : { ok: false, error_code: status, description: String(result) })) });

/** Telegram as the setup sees it. `arrives` is what people write to the bot once the code is on the screen. */
function world(t: TestContext, arrives: (code: string) => object[], files: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-pair-')), before = process.cwd();
  process.chdir(directory);
  t.after(() => { process.chdir(before); rmSync(directory, { recursive: true, force: true }); });
  for (const [name, content] of Object.entries(files)) writeFileSync(name, content);
  const said: string[] = [], hidden: boolean[] = [], calls: Array<{ method: string; body: { offset?: number; chat_id?: string } }> = [];
  let answers: string[] = [], status = 200, pending: object[] | undefined;
  const transport: Transport = { async request(url: string, options: HttpOptions = {}) {
    const [, token, method] = /bot([^/]+)\/(\w+)$/.exec(url)!, body = JSON.parse(String(options.body));
    calls.push({ method: method!, body });
    if (token !== TOKEN) return reply('Unauthorized', 401);
    if (method === 'getMe') return reply({ id: 123456, username: 'my_wherry_bot' });
    if (method === 'sendMessage') return reply({ message_id: 1, chat: { id: 7 } });
    if (status !== 200) return reply('Conflict', status);
    pending ??= arrives(/start=(\w+)/.exec(said.join('\n'))![1]!).map((message, i) => ({ update_id: 10 + i, message: { message_id: i, ...message } }));
    return reply(pending.filter(update => (update as { update_id: number }).update_id >= (body.offset ?? 0)));
  } };
  return {
    said, hidden, calls, transport, conflict: () => { status = 409; },
    terminal: { say: (text: string) => { said.push(text); }, ask: async (question: string, secret = false) => { said.push(question); hidden.push(secret); return answers.shift() ?? assert.fail(`unexpected question: ${said.at(-1)}`); } },
    answer: (...list: string[]) => { answers = list; },
  };
}
const from = (id: number, text: string, chat: object = { id, type: 'private' }) => ({ from: { id }, chat, text });

test('the bot belongs to whoever shows the code, not to whoever writes first', async t => {
  let code = '';
  const w = world(t, shown => { code = shown; return [from(666, '/start'), from(666, '/start aaaaaaaaaaaa'), from(5, `/start ${shown}`, { id: -100, type: 'supergroup' }), from(7, `/start ${shown}`), from(666, `/start ${shown}`)]; });
  w.answer('not a token', OTHER, TOKEN);
  assert.equal(await pairBot(w.terminal, {}, { transport: w.transport }), true);
  assert.deepEqual(w.hidden, [true, true, true], 'the token stays off the screen');
  assert.ok(w.said.some(text => /不像 bot token/.test(text)) && w.said.some(text => /token 不對/.test(text)));
  assert.match(code, /^[a-z2-9]{12}$/);
  const { config } = currentConfig({});
  assert.deepEqual(config.telegram, { enabled: true, token: TOKEN, ownerId: '7', privateChatId: '7', publicChatId: '', pollCommands: true });
  assert.deepEqual([config.mode, config.destinations], ['preview', []]);
  assert.ok(!w.said.join('\n').includes(TOKEN));
  assert.deepEqual(w.calls.slice(-2).map(c => [c.method, c.body.offset ?? c.body.chat_id]), [['getUpdates', 14], ['sendMessage', '7']], 'the code is not left for the service to find');
  assert.equal(botReady({}), true);
  assert.deepEqual(pendingSetup({}), { questions: [], convertible: 0 }, 'nothing is asked in the terminal afterwards');
});

test('nothing is written when nobody shows the code, or another program has the bot', async t => {
  const w = world(t, () => [from(666, 'hello')]);
  w.answer(TOKEN);
  await assert.rejects(pairBot(w.terminal, {}, { transport: w.transport, waitMs: 20 }), /Nobody opened the link in time/);
  w.answer(TOKEN);
  w.conflict();
  await assert.rejects(pairBot(w.terminal, {}, { transport: w.transport }), /Another program or a webhook/);
  assert.ok(!existsSync('wherry.toml'));
});

test('connecting a bot to an existing setup keeps the rest, and the previous owner loses access', async t => {
  const w = world(t, code => [from(7, code.toUpperCase())], { '.env': `X_ENABLED=true\nX_HANDLE=me\nTELEGRAM_BOT_TOKEN=${TOKEN}\nTELEGRAM_OWNER_ID=1\nTELEGRAM_PRIVATE_CHAT_ID=1\n` });
  w.answer('y', '');
  assert.equal(await pairBot(w.terminal, {}, { transport: w.transport }), true);
  const { config } = currentConfig({});
  assert.deepEqual([config.x.handle, config.telegram.ownerId, config.telegram.privateChatId, config.telegram.token], ['me', '7', '7', TOKEN]);
  assert.ok(existsSync('.env.bak') && !existsSync('.env'));
  await assert.rejects(pairBot(w.terminal, { TELEGRAM_OWNER_ID: '1' }, { transport: w.transport }), /Set in the environment: TELEGRAM_OWNER_ID\./);
});

test('a pinned private chat cannot redirect a new owner', async t => {
  const w = world(t, code => [{ ...from(6, code), forward_origin: {} }, from(7, code)]);
  w.answer(TOKEN);
  await assert.rejects(pairBot(w.terminal, { TELEGRAM_PRIVATE_CHAT_ID: '6' }, { transport: w.transport }), /TELEGRAM_PRIVATE_CHAT_ID/);
  assert.ok(!existsSync('wherry.toml'));
});

test('forwarded codes cannot pair', async t => {
  const valid = world(t, code => [{ ...from(6, code), forward_origin: {} }, from(7, code)]);
  valid.answer(TOKEN);
  await pairBot(valid.terminal, {}, { transport: valid.transport });
  assert.equal(currentConfig({}).config.telegram.ownerId, '7');
});

test('a code returned after the deadline does not pair', async t => {
  t.mock.timers.enable({ apis: ['Date'] });
  const w = world(t, code => { t.mock.timers.tick(1001); return [from(7, code)]; });
  w.answer(TOKEN);
  await assert.rejects(pairBot(w.terminal, {}, { transport: w.transport, waitMs: 1000 }), /in time/);
  assert.ok(!existsSync('wherry.toml'));
});
