import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRuntime } from '../src/app.js';
import { startOver } from '../src/service.js';
import { currentConfig, SETTINGS } from '../src/settings.js';
import { loadConfig, settingKinds } from '../src/config.js';
import { Store } from '../src/store.js';
import { SettingsPanel, signIn, why, type PanelContext } from '../src/telegram-settings.js';
import type { InlineButton, Transport } from '../src/types.js';

type Tools = NonNullable<ConstructorParameters<typeof SettingsPanel>[1]>;
const ROOT = process.cwd();
interface Shown { id: number; text: string; buttons: InlineButton[] }

const BOT = `app_mode = "preview"
sources = ["x"]
destinations = []
[telegram]
enabled = true
bot_token = "123:secret-of-the-bot"
owner_id = "1"
poll_commands = true
`;

/** The owner's side of the chat, with Telegram and the platforms played by the test. */
function chat(t: TestContext, options: { toml?: string; dotenv?: string; env?: NodeJS.ProcessEnv; tools?: Partial<Tools> } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-panel-'));
  process.chdir(directory);
  writeFileSync('wherry.toml', options.toml ?? BOT);
  if (options.dotenv) writeFileSync('.env', options.dotenv);
  const env = options.env ?? {}, signedIn: string[] = [];
  const panel = new SettingsPanel(env, {
    signIn: async (platform, config) => { signedIn.push(`${platform}:${JSON.stringify(config[platform])}`); return `account-of-${platform}`; },
    loginToX: async (_config, { waitForEnter }) => { await waitForEnter(); return { authenticated: true }; },
    hasScreen: true, hasVideoTools: () => true, delayMs: 0, ...options.tools,
  });
  let runtime = createRuntime(currentConfig(env).config, panel), nextId = 100, updates = 0;
  t.after(async () => { await runtime.stop(); process.chdir(ROOT); rmSync(directory, { recursive: true, force: true }); });
  const messages: Shown[] = [], toasts: string[] = [], deleted: number[] = [], channels: string[] = [];
  let channelName = async (_id: string): Promise<string> => 'My channel';
  const flat = (rows: Parameters<NonNullable<typeof runtime.telegram>['sendPlain']>[2] = []): InlineButton[] => rows.flat();
  let context!: PanelContext;
  const wire = (): void => {
    const telegram = runtime.telegram!;
    telegram.sendPlain = async (text, _audience, rows) => { messages.push({ id: ++nextId, text, buttons: flat(rows) }); return { id: String(nextId), messageIds: [nextId], chatId: '1' }; };
    telegram.editMessageText = async (_chat, id, text, rows) => { Object.assign(messages.find(m => m.id === id) ?? assert.fail('no such message'), { text, buttons: flat(rows) }); };
    telegram.answerCallbackQuery = async (_id, text) => { if (text) toasts.push(text); };
    telegram.deleteMessage = async (_chat, id) => { deleted.push(id); };
    telegram.askForChannel = async text => { messages.push({ id: ++nextId, text, buttons: [] }); };
    telegram.putKeyboardAway = async text => { messages.push({ id: ++nextId, text, buttons: [] }); };
    telegram.channelName = async id => { channels.push(id); return channelName(id); };
    context = { config: runtime.config, telegram, store: runtime.store, engine: runtime.engine, worker: runtime.worker, exclusive: task => task(), stopping: new AbortController().signal };
  };
  wire();
  const last = (): Shown => messages.at(-1)!;
  return {
    panel, messages, toasts, deleted, channels, signedIn, last,
    get context() { return context; },
    get store() { return runtime.store; },
    get runtime() { return runtime; },
    channel: (answer: typeof channelName) => { channelName = answer; },
    open: () => panel.open(context),
    tap: async (label: string | RegExp, message = last(), from = 1) => {
      const button = message.buttons.find(b => typeof label === 'string' ? b.text === label : label.test(b.text));
      assert.ok(button?.data, `no button ${label} among: ${message.buttons.map(b => b.text).join(' | ')}`);
      assert.ok(Buffer.byteLength(button.data) <= 64, 'Telegram refuses longer button data');
      await panel.press({ id: String(++updates), from: { id: from }, data: button.data, message: { message_id: message.id, chat: { id: from, type: 'private' } } }, context);
    },
    say: async (text: string, extra: object = {}) => panel.receive({ message_id: ++nextId, chat: { id: 1, type: 'private' }, from: { id: 1 }, text, ...extra }, context),
    /** What the service does after a change. */
    restart: async () => { await runtime.stop(); const { config } = currentConfig(env); startOver(config); runtime = createRuntime(config, panel); wire(); },
  };
}
const saved = (env: NodeJS.ProcessEnv = {}) => currentConfig(env).config;
const on = (shown: Shown): string[] => shown.buttons.filter(b => b.text.includes('✅')).map(b => b.text.replace(' ✅', ''));

test('one tap per platform turns receiving or sending on, asking only for the account it still needs', async t => {
  const c = chat(t);
  await c.open();
  assert.deepEqual(c.last().buttons.slice(0, 10).map(b => b.text), ['📥 X ⬜', '📤 X ⬜', '📥 Bluesky ⬜', '📤 Bluesky ⬜', '📥 Sharkey ⬜', '📤 Sharkey ⬜',
    '📥 Telegram ⬜', '📤 Telegram ⬜', '📥 Argon 說說 ⬜', '📤 Argon 說說 ⬜']);
  await c.tap('📥 Bluesky ⬜');
  assert.match(c.last().text, /你的 Bluesky 帳號/);
  assert.deepEqual(saved().sources, ['x'], 'nothing is saved before the last answer');
  await c.say('@me.bsky.social');
  assert.match(c.last().text, /應用程式密碼[\s\S]*馬上刪掉那則訊息/);
  await c.say(' hunter2-hunter2 ');
  assert.equal(c.deleted.length, 1, 'only the message with the password is deleted');
  assert.match(c.signedIn[0]!, /me\.bsky\.social.*hunter2-hunter2/);
  assert.deepEqual([saved().sources, saved().destinations, saved().bluesky.enabled, saved().bluesky.appPassword], [['bluesky'], [], true, 'hunter2-hunter2']);
  assert.match(c.last().text, /已打開 Bluesky 的接收/);
  assert.deepEqual(on(c.last()), ['📥 Bluesky']);

  await c.tap('📤 Bluesky ⬜');
  assert.deepEqual(saved().destinations, ['bluesky'], 'the account is known now, so the other switch is a single tap');
  await c.tap('📥 Bluesky ✅');
  assert.deepEqual([saved().sources, saved().destinations, saved().bluesky.enabled], [[], ['bluesky'], true]);
  await c.tap('📤 Bluesky ✅');
  assert.deepEqual([saved().sources, saved().destinations, saved().bluesky.enabled], [[], [], false], 'with both off the platform is left alone');
  assert.equal(saved().bluesky.appPassword, 'hunter2-hunter2');
  await c.tap('📤 Bluesky ⬜');
  assert.deepEqual(saved().destinations, ['bluesky']);
  assert.equal(c.signedIn.length, 1);

  const everything = JSON.stringify([c.messages, c.toasts, c.store.events(100)]);
  assert.ok(!everything.includes('hunter2') && !everything.includes('secret-of-the-bot'), 'no secret is repeated in the chat or the log');
});

test('turning something off counts at once, and an old menu never does the opposite of what it shows', async t => {
  const c = chat(t, { toml: BOT.replace('sources = ["x"]', 'sources = ["bluesky", "sharkey"]').replace('destinations = []', 'destinations = ["bluesky", "sharkey"]')
    + '[bluesky]\nenabled = true\nidentifier = "me.bsky.social"\napp_password = "p"\n[sharkey]\nenabled = true\ntoken = "t"\n' });
  await c.open();
  const old = structuredClone(c.last());
  await c.tap('📤 Sharkey ✅');
  assert.deepEqual(c.context.config.destinations, ['bluesky'], 'the running service stops sending there without waiting for a restart');
  await c.tap('📥 Sharkey ✅');
  assert.deepEqual(c.context.config.sources, ['bluesky']);
  c.messages.push(old);
  await c.tap('📤 Sharkey ✅', old);
  assert.deepEqual(saved().destinations, ['bluesky'], 'the old button still means off');
});

test('several taps cause one restart', async t => {
  const c = chat(t, { tools: { delayMs: 20 }, toml: `${BOT}[bluesky]\nidentifier = "me"\napp_password = "p"\n[sharkey]\ntoken = "t"\n` });
  let restarts = 0;
  void c.panel.changed().then(() => { restarts++; });
  await c.open();
  for (const button of ['📥 Bluesky ⬜', '📤 Sharkey ⬜', '📥 Sharkey ⬜']) await c.tap(button);
  assert.equal(restarts, 0);
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(restarts, 1);
  const next = c.panel.changed();
  assert.equal(await Promise.race([next.then(() => 'again'), new Promise(resolve => setTimeout(resolve, 40, 'quiet'))]), 'quiet', 'nothing new, no further restart');
});

test('a wrong password is noticed before it is saved, and the answers so far are kept for the next try', async t => {
  let right = false;
  const c = chat(t, { tools: { signIn: async () => { if (!right) throw new Error('Argon account lookup rejected (incorrect_password); HTTP 401'); return '7'; } } });
  await c.open();
  await c.tap('📤 Argon 說說 ⬜');
  await c.say('http://blog.example');
  assert.match(c.last().text, /❌ 要填 https/);
  await c.say('https://blog.example/');
  await c.say('writer');
  await c.say('wrong');
  assert.ok(c.messages.some(m => /登入失敗，還沒儲存：帳號或密碼不對/.test(m.text)));
  assert.deepEqual([saved().argon.baseUrl, saved().destinations], ['', []], 'a platform that cannot be read would hold up all the others');
  right = true;
  await c.tap('用 https://blog.example');
  await c.tap('用 writer');
  assert.ok(!c.last().buttons.some(b => b.text === '用原本的'), 'the password that failed is not offered');
  await c.say('right');
  assert.deepEqual([saved().argon.baseUrl, saved().argon.appPassword, saved().destinations], ['https://blog.example', 'right', ['argon']]);
  assert.equal(c.deleted.length, 2);
});

test('a password is never handed to another server than the one it was given for', async t => {
  const c = chat(t, { toml: BOT + '[sharkey]\nenabled = true\nurl = "https://mine.example"\nusername = "me"\ntoken = "mine"\n' });
  await c.open();
  await c.tap('🔧 帳號與其他設定'); await c.tap('Sharkey');
  assert.match(c.last().text, /網站：https:\/\/mine\.example\n帳號：me\n存取權杖：已填/);
  await c.tap('網站');
  await c.say('https://other.example');
  assert.match(c.last().text, /存取權杖/);
  assert.deepEqual(c.last().buttons.map(b => b.text), ['取消'], 'keeping the old token is not offered');
  await c.tap('取消');
  assert.deepEqual([saved().sharkey.baseUrl, c.signedIn.length], ['https://mine.example', 0]);

  await c.tap('🔧 帳號與其他設定'); await c.tap('Sharkey'); await c.tap('網站');
  await c.tap('用 https://mine.example');
  await c.tap('用原本的');
  assert.equal(saved().sharkey.token, 'mine');

  const locked = chat(t, { toml: BOT + '[sharkey]\nurl = "https://mine.example"\n', env: { SHARKEY_TOKEN: 'from the server' } });
  await locked.open();
  await locked.tap('🔧 帳號與其他設定'); await locked.tap('Sharkey'); await locked.tap('網站');
  assert.match(locked.toasts.at(-1)!, /SHARKEY_TOKEN 寫在環境變數裡/);
});

test('the channel is picked with a button, and only one the bot can post to is accepted', async t => {
  const c = chat(t);
  await c.open();
  await c.tap('📤 Telegram ⬜');
  assert.match(c.last().text, /選擇頻道/);
  c.channel(async () => { throw new Error('Bad Request: chat not found'); });
  await c.say('', { text: undefined, chat_shared: { request_id: 1, chat_id: -100555 } });
  assert.ok(c.messages.some(m => /還不是那個頻道的管理員/.test(m.text)));
  assert.deepEqual(saved().destinations, []);
  c.channel(async () => 'My channel');
  await c.say('@mychannel');
  assert.match(c.last().text, /❌|要填數字 ID/);
  await c.say('', { text: undefined, chat_shared: { request_id: 1, chat_id: -100555 } });
  assert.deepEqual([saved().telegram.publicChatId, saved().destinations], ['-100555', ['telegram']]);
  await c.tap('📥 Telegram ⬜');
  assert.deepEqual(saved().sources, ['telegram']);
  await c.tap('📤 Telegram ✅'); await c.tap('📥 Telegram ✅');
  assert.equal(saved().telegram.enabled, true, 'the bot is needed for this menu');
});

test('posting to X takes an explicit yes, an account and a sign-in, in that order', async t => {
  const done = Promise.withResolvers<void>();
  const c = chat(t, { tools: { loginToX: async (config, { waitForEnter }) => { assert.equal(config.handle, 'owner'); await waitForEnter(); done.resolve(); return { authenticated: true }; } } });
  await c.open();
  await c.tap('📤 X ⬜');
  assert.match(c.last().text, /永久停用[\s\S]*一天最多 20 則/);
  await c.tap('不要');
  assert.deepEqual([saved().x.enabled, saved().x.publish], [false, false]);
  await c.tap('📤 X ⬜'); await c.tap('我了解風險，打開');
  await c.say('@owner');
  assert.match(c.last().text, /還要登入 X（@owner）/);
  assert.deepEqual([saved().x.handle, saved().x.enabled, saved().destinations], ['owner', false, []], 'X without a sign-in would hold up everything else');
  assert.ok(c.store.setting('telegram:session_until', 0) > Date.now(), 'the session file may be sent right away');
  await c.tap('🖥 在那台電腦上登入');
  await new Promise(resolve => setImmediate(resolve));
  await c.tap('✅ 登入好了');
  await done.promise;
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual([saved().x.enabled, saved().x.publish, saved().sources, saved().destinations], [true, true, [], ['x']], 'receiving from X stays off');
  assert.match(c.last().text, /X 登入成功。\n✅ 已打開 X 的發送/);
  await c.tap('📤 X ✅');
  assert.deepEqual([saved().x.enabled, saved().x.publish, saved().destinations], [false, false, []]);
  await c.tap('📥 X ⬜');
  assert.deepEqual([saved().x.enabled, saved().x.publish, saved().sources], [true, false, ['x']], 'reading needs no warning, and no second sign-in');
});

test('an uploaded X session turns on the switch that was waiting for it, and calling the browser off leaves it off', async t => {
  let opened = 0;
  const c = chat(t, { toml: `${BOT}[x]\nhandle = "owner"\n`, tools: { loginToX: async (_config, { waitForEnter }) => { opened++; await waitForEnter(); return { authenticated: true }; } } });
  await c.open();
  await c.tap('📥 X ⬜');
  const menu = c.last();
  await c.tap('🖥 在那台電腦上登入');
  await new Promise(resolve => setImmediate(resolve));
  await c.tap('取消');
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(c.messages.some(m => /X 登入沒有完成：你取消了登入/.test(m.text)));
  assert.deepEqual([opened, saved().x.enabled], [1, false]);
  assert.ok(menu.buttons.length);
  await c.panel.finishXSwitch(c.context);
  assert.deepEqual([saved().x.enabled, saved().sources], [true, ['x']]);

  const server = chat(t, { toml: `${BOT}[x]\nhandle = "owner"\n`, tools: { hasScreen: false } });
  await server.open();
  await server.tap('📥 X ⬜');
  assert.ok(!server.last().buttons.some(b => b.text.includes('電腦')) && /export-session/.test(server.last().text));
});

test('an account that posts were already read from cannot be swapped for another', async t => {
  const c = chat(t, { toml: BOT + '[x]\nhandle = "owner"\n[bluesky]\nenabled = true\nidentifier = "me.bsky.social"\napp_password = "p"\n' });
  c.store.setSetting('account:x', 'owner'); c.store.setSetting('account:bluesky', 'did:plc:mine');
  await c.open();
  await c.tap('🔧 帳號與其他設定'); await c.tap('X'); await c.tap('帳號');
  await c.say('somebody');
  assert.match(c.last().text, /已經和另一個 X 帳號同步過/);
  assert.equal(saved().x.handle, 'owner');
  await c.tap('🔧 帳號與其他設定'); await c.tap('X'); await c.tap('帳號');
  await c.say('OWNER');
  assert.equal(saved().x.handle, 'owner', 'another spelling of the same name would be refused by the next scan');
  await c.tap('← 返回'); await c.tap('Bluesky'); await c.tap('帳號');
  await c.say('other.bsky.social'); await c.say('pw');
  assert.match(c.last().text, /已經和另一個 Bluesky 帳號同步過/);
  assert.equal(saved().bluesky.identifier, 'me.bsky.social');
});

test('every other setting is on a page, and the few that belong to the machine are not', async t => {
  const fileOnly = ['APP_MODE', 'BLUESKY_ENABLED', 'X_ENABLED', 'SHARKEY_ENABLED', 'ARGON_ENABLED', 'TELEGRAM_ENABLED', 'X_PUBLISH', 'SOURCES', 'DESTINATIONS', // the switches and the go-live button
    'DATA_DIR', 'HOST', 'PORT', 'WEB_TOKEN', 'X_PROFILE_DIR', 'X_SESSION_FILE', 'X_BROWSER', 'CHROMIUM_PATH', 'X_HEADLESS', 'X_SANDBOX', 'FFMPEG_PATH', 'FFPROBE_PATH',
    'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'TELEGRAM_PRIVATE_CHAT_ID', 'TELEGRAM_POLL_COMMANDS'];
  const c = chat(t);
  await c.open();
  await c.tap('🔧 帳號與其他設定');
  const offered: string[] = [], groups = structuredClone(c.last()).buttons;
  for (const group of groups.filter(b => b.data!.startsWith('set:page:'))) {
    await c.tap(group.text);
    offered.push(...c.last().buttons.flatMap(b => b.data!.startsWith('set:edit:') ? [b.data!.slice('set:edit:'.length)] : b.data!.startsWith('set:video') ? ['VIDEO_ENABLED'] : []));
    await c.tap('← 返回');
  }
  assert.deepEqual([...offered, ...fileOnly].sort(), [...settingKinds().keys()].sort());
  assert.equal(new Set(offered).size, offered.length);
  // The defaults shown are the real ones.
  for (const { name, fallback, extra } of SETTINGS) if (extra && fallback !== undefined) assert.deepEqual(loadConfig({ [name]: fallback }), loadConfig({}), name);
});

test('numbers, choices, empty values and defaults', async t => {
  const c = chat(t);
  const edit = async (group: string, item: string) => { await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap(group); await c.tap(item); };
  await edit('時間、影片與限制', '多久檢查一次');
  await c.say('5');
  assert.match(c.last().text, /30–86400/);
  await c.say('300');
  assert.equal(saved().pollSeconds, 300);
  assert.match(c.last().text, /已儲存[\s\S]*多久檢查一次：300\n/);
  await edit('時間、影片與限制', '多久檢查一次'); await c.tap('恢復預設');
  assert.equal(saved().pollSeconds, 120);
  await c.tap('🎬 同步影片 ⬜');
  assert.equal(saved().media.video, true);
  await edit('Bluesky', '敏感內容標籤'); await c.tap('裸露');
  assert.equal(saved().bluesky.sensitiveLabel, 'nudity');
  await edit('Sharkey', '署名'); await c.say('  from [{platform}]({url}) "x"');
  assert.equal(saved().sharkey.signature, '  from [{platform}]({url}) "x"', 'kept exactly as typed');
  await edit('Sharkey', '署名'); await c.tap('留空白');
  assert.equal(saved().sharkey.signature, '');
  await edit('Sharkey', '圖片檔名'); await c.say('../{index}');
  assert.match(c.last().text, /❌ 只能用英數字/);
});

test('questions give way to commands and to replies to other messages, and expire', async t => {
  const c = chat(t);
  await c.open(); await c.tap('📥 X ⬜');
  const question = structuredClone(c.last());
  assert.equal(await c.say('https://x.com/owner/status/1', { reply_to_message: { message_id: 5 } }), false, 'an answer to a reminder is not an account name');
  assert.equal(await c.say('/status'), false);
  assert.equal(await c.say('owner'), false, 'the command ended the question');
  assert.equal(saved().x.handle, '');

  await c.open(); await c.tap('📥 X ⬜');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 16 * 60_000 });
  assert.equal(await c.say('owner'), false);
  c.messages.push(question);
  await c.tap('取消', question);
  assert.equal(saved().x.handle, '');
});

test('what stands in the way is named for what it is', async t => {
  const answers = ['Bluesky session creation rejected (AuthenticationRequired); HTTP 401: Invalid identifier or password', 'Bluesky author feed rejected (UpstreamFailure); HTTP 502',
    'Bluesky handle resolution: transport did not return a confirmed response'];
  const c = chat(t, { tools: { hasVideoTools: () => false, signIn: async () => { throw new Error(answers.shift()); } } });
  await c.open(); await c.tap('📤 Bluesky ⬜');
  const told: string[] = [];
  while (answers.length) { await c.say('me.bsky.social'); await c.say('pw'); told.push(c.messages.filter(m => /登入失敗/.test(m.text)).at(-1)!.text); }
  assert.match(told[0]!, /帳號或密碼不對/);
  assert.doesNotMatch(told[1]!, /密碼不對/);
  assert.match(told[2]!, /連不上那個網站/);
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('時間、影片與限制'); await c.tap('🎬 同步影片 ⬜');
  assert.match(c.toasts.at(-1)!, /找不到 ffmpeg/);
  assert.equal(saved().media.video, false);
});

test('signing in is really tried with the password, and only reads', async () => {
  const config = loadConfig({ BLUESKY_IDENTIFIER: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', BLUESKY_APP_PASSWORD: 'pw', SHARKEY_URL: 'https://social.example', SHARKEY_USERNAME: 'me', SHARKEY_TOKEN: 'tk',
    ARGON_URL: 'https://blog.example', ARGON_USERNAME: 'u', ARGON_APP_PASSWORD: 'pw' });
  const asked: string[] = [];
  const answering = (reply: (url: string) => [number, unknown]): Transport => ({ async request(url, options) {
    asked.push(`${options?.method ?? 'GET'} ${new URL(url).pathname}`);
    const [status, body] = reply(url);
    return { status, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  } });
  assert.equal(await signIn('argon', config, answering(url => [200, url.includes('users/me') ? { id: 7 } : []])), '7');
  assert.deepEqual(asked.splice(0), ['GET /wp-json/wp/v2/users/me', 'GET /wp-json/wp/v2/shuoshuo']);
  const refused = async (platform: Parameters<typeof signIn>[0], reply: (url: string) => [number, unknown]): Promise<string> =>
    signIn(platform, config, answering(reply)).then(() => assert.fail('signed in'), why);
  assert.match(await refused('argon', () => [401, { code: 'rest_not_logged_in', message: 'You are not currently logged in.' }]), /密碼不對/);
  assert.match(await refused('sharkey', () => [401, { error: { code: 'AUTHENTICATION_FAILED', message: 'Authentication failed.' } }]), /密碼不對/);
  assert.match(await refused('bluesky', url => url.includes('plc.directory')
    ? [200, { id: 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa', alsoKnownAs: ['at://me.example'], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example' }] }]
    : [401, { error: 'AuthenticationRequired', message: 'Invalid identifier or password' }]), /密碼不對/);
  assert.ok(asked.every(line => line.startsWith('GET') || /createSession|\/api\/(users\/show|users\/notes|i)$/.test(line)), asked.join('\n'));
});

test('only the owner can press anything', async t => {
  const c = chat(t, { toml: BOT + '[bluesky]\nidentifier = "me"\napp_password = "p"\n' });
  await c.open();
  await c.tap('📤 Bluesky ⬜', c.last(), 2);
  assert.deepEqual([saved().destinations, c.toasts], [[], ['僅限擁有者操作']]);
});

test('what the environment decides is marked, and the bot does not pretend to change it', async t => {
  const env = { DESTINATIONS: 'bluesky', BLUESKY_ENABLED: 'true', APP_MODE: 'preview' };
  const c = chat(t, { env, toml: BOT.replace('destinations = []\n', '') + '[bluesky]\nidentifier = "me"\napp_password = "p"\n' });
  await c.open();
  assert.ok(c.last().buttons.some(b => b.text === '📤 Bluesky ✅🔒') && /環境變數/.test(c.last().text));
  await c.tap('📤 Bluesky ✅🔒');
  assert.match(c.toasts.at(-1)!, /DESTINATIONS 寫在環境變數裡/);
  assert.deepEqual([saved(env).destinations, c.context.config.destinations], [['bluesky'], ['bluesky']]);
  await c.tap('📥 Bluesky ⬜');
  assert.deepEqual(saved(env).sources, ['bluesky'], 'the rest can still be changed');
  await c.tap('🚀 開始正式發布'); await c.tap('開始');
  assert.match(c.toasts.at(-1)!, /APP_MODE 寫在環境變數裡/);
  await c.restart();
  assert.equal(c.runtime.config.mode, 'preview');
});

test('settings still in .env are moved over first, and only with a yes', async t => {
  const dotenv = 'BLUESKY_IDENTIFIER=me\nBLUESKY_APP_PASSWORD=p\nTZ=Asia/Taipei\n';
  const c = chat(t, { dotenv });
  await c.open();
  assert.deepEqual(c.last().buttons.map(b => b.text), ['搬過去']);
  assert.ok(existsSync('.env') && !existsSync('.env.bak'));
  await c.tap('搬過去');
  assert.equal(readFileSync('.env.bak', 'utf8'), dotenv);
  await c.tap('📤 Bluesky ⬜');
  assert.deepEqual([saved().destinations, saved().bluesky.appPassword], [['bluesky'], 'p']);
});

test('a record with posts that were really sent is never set aside', async t => {
  const c = chat(t, { toml: `data_dir = "./state"\n${BOT}`.replace('destinations = []', 'destinations = ["telegram"]') + 'public_chat_id = "-100555"\n' });
  const at = new Date(Date.now() - 1000).toISOString();
  c.runtime.engine.schedule({ text: 'sent for real', dueAt: at, destinations: ['telegram'] }, at);
  const [job] = c.store.jobs();
  c.store.beginStep(job!.id, 'part:0', { text: 'sent for real' }, at);
  c.store.finishStep(job!.id, 'part:0', { id: 'preview:telegram:1' });
  assert.equal(c.store.hasRealReceipt(), false);
  c.store.finishStep(job!.id, 'part:0', { id: '12' });
  await c.open();
  await c.tap('🚀 開始正式發布');
  assert.match(c.last().text, /接著用同一份.*還在等待的會真的發出去/);
  assert.doesNotMatch(c.last().text, /另存|重新排程/);
  await c.tap('開始');
  await c.restart();
  assert.deepEqual([c.runtime.config.mode, c.store.jobs().filter(j => j.kind === 'publish').map(j => j.id)], ['live', [job!.id]]);
  assert.equal(readdirSync('state').some(name => name.includes('.preview-')), false);
});

test('going live starts a new record, keeps the ID mappings, and says so', async t => {
  const c = chat(t, { toml: `${BOT}data_dir = "./state"\n`.replace(/^([\s\S]*)(data_dir.*\n)$/, '$2$1') });
  await c.open();
  await c.tap('🚀 開始正式發布');
  assert.match(c.toasts.at(-1)!, /至少一個 📤/);
  await c.tap('📤 Telegram ⬜');
  await c.say('-100555');
  c.store.setMentionMapping('alice', { telegram: 'alice_tg' });
  c.store.setSetting('telegram:update_offset', 42);
  await c.restart();
  c.runtime.engine.schedule({ text: 'only a rehearsal', dueAt: new Date(Date.now() + 60_000).toISOString(), destinations: ['telegram'] });
  await c.tap('🚀 開始正式發布');
  assert.match(c.last().text, /不會補發[\s\S]*排程的 1 批貼文不會帶過去/);
  assert.equal(saved().mode, 'preview');
  await c.tap('開始');
  assert.equal(saved().mode, 'live');
  await c.restart();
  await c.panel.started(c.context);
  assert.match(c.last().text, /已經是正式模式/);
  assert.ok(c.last().buttons.some(b => b.text === '⏸ 暫停發布'));
  assert.deepEqual([c.store.jobs().length, c.store.mentionMapping('alice').telegram, c.store.setting('telegram:update_offset', 0), c.store.setting('start_over', false)], [0, 'alice_tg', 42, false]);
  const aside = readdirSync('state').filter(name => /^crosspost\.preview-.*\.sqlite$/.test(name));
  assert.equal(aside.length, 1);
  const preview = new Store(join('state', aside[0]!));
  assert.equal(preview.jobs().filter(job => job.kind === 'publish').length, 1);
  preview.close();
  assert.equal(startOver(saved()), undefined, 'only once');
  await c.tap('⏸ 暫停發布');
  assert.equal(c.store.setting('paused', false), true);
});

test('a live database is never set aside', t => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-live-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(directory, { recursive: true });
  const config = loadConfig({ DATA_DIR: directory, APP_MODE: 'live' }), store = new Store(config.databasePath);
  store.event('info', 'mine');
  store.close();
  assert.equal(startOver(config), undefined);
  assert.equal(startOver(loadConfig({ DATA_DIR: directory })), undefined);
  assert.ok(!readdirSync(directory).some(name => name.includes('preview')));
});

test('a new owner is greeted once, and a bot that is already set up is not', async t => {
  const c = chat(t);
  await c.panel.started(c.context); await c.panel.started(c.context);
  assert.deepEqual(c.messages.map(m => /機器人接好了/.test(m.text)), [true]);
  const used = chat(t, { toml: BOT.replace('destinations = []', 'destinations = ["telegram"]') });
  await used.panel.started(used.context);
  assert.equal(used.messages.length, 0);
});

test('off and on before a restart drops open batches even while paused and resets the cutoff once', async t => {
  const c = chat(t, { toml: BOT.replace('["x"]', '["bluesky"]') + '[bluesky]\nenabled = true\nidentifier = "me"\napp_password = "pw"\n' });
  const old = '2025-01-01T00:00:00.000Z';
  c.store.setSetting('baseline:bluesky', old);
  for (const state of ['open', 'review'] as const) c.store.addBatch({ id: state, state, platform: 'bluesky', rootId: state, rootCreatedAt: old, cutoffAt: old, settleAt: old, reason: state });
  c.runtime.engine.setPaused(true);
  await c.open(); await c.tap('📥 Bluesky ✅'); await c.tap('📥 Bluesky ⬜');
  const cutoff = c.store.setting('baseline:bluesky', '');
  await c.restart();
  assert.deepEqual([c.store.getBatch('open')?.state, c.store.getBatch('review')?.state], ['ignored', 'review']);
  assert.ok(cutoff > old);
  assert.equal(c.store.setting('baseline:bluesky', ''), cutoff);
});

test('a blocked live switch cannot leave a reset armed for a future restart', async t => {
  const c = chat(t, { env: { APP_MODE: 'preview' }, toml: BOT.replace('destinations = []', 'destinations = ["telegram"]') });
  await c.open(); await c.tap('🚀 開始正式發布'); await c.tap('開始');
  assert.equal(c.store.setting('start_over', false), false);
});

test('the preview stays in place until a new record is ready and never replaces an existing archive', t => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-cutover-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const config = loadConfig({ DATA_DIR: directory, APP_MODE: 'live' });
  const now = new Date('2026-01-01T00:00:00Z'), store = new Store(config.databasePath);
  store.setSetting('start_over', now.toISOString());
  store.setSetting('telegram:update_offset', 123);
  store.close();
  const previous = join(directory, 'crosspost.preview-20260101T000000Z.sqlite');
  writeFileSync(previous, 'earlier archive');
  const aside = startOver(config, now)!;
  assert.notEqual(aside, previous);
  assert.equal(readFileSync(previous, 'utf8'), 'earlier archive');
  const live = new Store(config.databasePath);
  try { assert.equal(live.setting('telegram:update_offset', 0), 123); } finally { live.close(); }
});

test('a real receipt takes precedence over a stale start_over marker', async t => {
  const c = chat(t, { toml: BOT.replace('destinations = []', 'destinations = ["telegram"]') });
  c.runtime.engine.schedule({ text: 'already sent', dueAt: new Date(Date.now() + 60_000).toISOString(), destinations: ['telegram'] });
  const job = c.store.jobs().find(j => j.kind === 'publish')!;
  c.store.beginStep(job.id, 'part:0', {}, new Date().toISOString());
  c.store.finishStep(job.id, 'part:0', { id: '123' });
  c.store.setSetting('start_over', true);
  writeFileSync('wherry.toml', readFileSync('wherry.toml', 'utf8').replace('preview', 'live'));
  await c.restart();
  assert.equal(c.store.hasRealReceipt(), true);
});

test('going live retains one-shot channel updates received after confirmation', async t => {
  const c = chat(t, { toml: BOT.replace('["x"]', '["telegram"]').replace('destinations = []', 'destinations = ["telegram"]') + 'public_chat_id = "-100555"\n' });
  await c.open(); await c.tap('🚀 開始正式發布'); await c.tap('開始');
  const date = Math.floor(Date.now() / 1000);
  const inbox = [-10, 1].map((delta, message_id) => ({ at: new Date().toISOString(), post: { date: date + delta, chat: { id: -100555, type: 'channel' }, message_id, text: 'posted' } }));
  c.store.setSetting('telegram:inbox', inbox);
  await c.restart();
  const scan = await c.runtime.collectors[0]!.collect();
  c.runtime.engine.ingest(scan);
  assert.equal(c.store.getPost('telegram', '-100555:1')?.classification, 'collecting');
  assert.notEqual(c.store.getPost('telegram', '-100555:0')?.classification, 'collecting');
});

test('an expired password is deleted and a previous cancel button cannot erase the current question', async t => {
  const c = chat(t);
  await c.open(); await c.tap('📥 Bluesky ⬜');
  const old = c.last();
  await c.say('me.bsky.social');
  await c.tap('取消', old);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 16 * 60_000 });
  await c.say('only-a-test');
  assert.equal(c.deleted.length, 1);
  assert.equal(c.signedIn.length, 0);
  assert.ok(!JSON.stringify(c.messages).includes('only-a-test'));
});

test('a password question is bound to the website that was shown', async t => {
  const c = chat(t, { toml: BOT + '[argon]\nurl = "https://one.example"\nusername = "owner"\napp_password = "old"\n' });
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('Argon 說說'); await c.tap('應用程式密碼');
  writeFileSync('wherry.toml', readFileSync('wherry.toml', 'utf8').replace('one.example', 'another.example'));
  await c.say('replacement');
  assert.deepEqual(c.signedIn, []);
  assert.equal(saved().argon.appPassword, 'old');
});

test('a site changed while verifying a password never gets the verified password', async t => {
  const c = chat(t, { toml: BOT + '[argon]\nurl = "https://one.example"\nusername = "owner"\napp_password = "old"\n',
    tools: { signIn: async () => { writeFileSync('wherry.toml', readFileSync('wherry.toml', 'utf8').replace('one.example', 'another.example')); return '1'; } } });
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('Argon 說說'); await c.tap('應用程式密碼');
  await c.say('replacement');
  assert.deepEqual([saved().argon.baseUrl, saved().argon.appPassword], ['https://another.example', 'old']);
});

test('Sharkey account changes require the token again and cannot silently keep it', async t => {
  const c = chat(t, { toml: BOT + '[sharkey]\nusername = "alice"\ntoken = "old"\n' });
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('Sharkey'); await c.tap('帳號'); await c.say('bob');
  assert.deepEqual([saved().sharkey.username, c.signedIn.length], ['alice', 0]);
  assert.deepEqual(c.last().buttons.map(b => b.text), ['取消']);
  await c.say('new');
  assert.deepEqual([saved().sharkey.username, saved().sharkey.token], ['bob', 'new']);
});

test('a login rejection cannot echo credentials from the server into chat', async () => {
  const config = loadConfig({ ARGON_URL: 'https://blog.example', ARGON_USERNAME: 'me', ARGON_APP_PASSWORD: 'private-value' });
  const transport: Transport = { async request() { return { status: 401, headers: {}, body: Buffer.from(JSON.stringify({ code: 'private-value', message: 'rejected private-value' })) }; } };
  const message = await signIn('argon', config, transport).then(() => assert.fail('signed in'), why);
  assert.match(message, /密碼不對/);
  assert.doesNotMatch(message, /private-value/);
});

test('a Sharkey token of another account is refused when it may tell whose it is', async () => {
  const config = loadConfig({ SHARKEY_URL: 'https://social.example', SHARKEY_USERNAME: 'me', SHARKEY_TOKEN: 'tk' });
  const server = (self: [number, unknown]): Transport => ({ async request(url) {
    const [status, body] = url.endsWith('/api/i') ? self : url.endsWith('/users/show') ? [200, { id: 'mine', username: 'me', host: null }] : [200, []];
    return { status, headers: {}, body: Buffer.from(JSON.stringify(body)) };
  } });
  assert.equal(await signIn('sharkey', config, server([200, { id: 'mine' }])), 'mine');
  assert.equal(await signIn('sharkey', config, server([403, { error: { code: 'PERMISSION_DENIED', message: 'no scope' } }])), 'mine', 'a token without read:account still works');
  assert.match(await signIn('sharkey', config, server([200, { id: 'theirs' }])).then(() => assert.fail('signed in'), why), /另一個帳號/);
});

test('an unoffered confirmation cannot start real publishing or accept the X warning', async t => {
  const c = chat(t, { toml: BOT.replace('destinations = []', 'destinations = ["telegram"]') });
  await c.open();
  for (const data of ['set:live:agreed', 'set:out:x:agreed', 'set:live:agreed:extra', 'set:out:x:agreed:extra']) {
    await c.panel.press({ id: 'fake', data, from: { id: 1 }, message: { message_id: c.last().id, chat: { id: 1, type: 'private' } } }, c.context);
  }
  assert.equal(saved().mode, 'preview');
  assert.equal(await c.say('owner'), false);
  await c.tap('🚀 開始正式發布');
  const question = c.last();
  await c.open(); await c.tap('📤 Telegram ✅');
  await c.tap('開始', question);
  assert.equal(saved().mode, 'preview');
});

test('a fixed list with spaces or a different platform order does not lock the opposite switches', async t => {
  const env = { DESTINATIONS: 'sharkey, bluesky', VIDEO_ENABLED: 'false', APP_MODE: 'preview' };
  const c = chat(t, { env, toml: BOT + '[bluesky]\nenabled = true\nidentifier = "me"\napp_password = "p"\n[sharkey]\nenabled = true\ntoken = "t"\n' });
  await c.open(); await c.tap('📥 Bluesky ⬜');
  assert.deepEqual(saved(env).sources, ['bluesky']);
  assert.deepEqual(saved(env).destinations, ['sharkey', 'bluesky']);
  assert.match(c.last().text, /預覽模式.*🔒/);
  await c.tap('🔧 帳號與其他設定'); await c.tap('時間、影片與限制');
  assert.match(c.last().text, /同步影片：關.*🔒/);
});

test('a cancelled or expired X switch does not arm uploads or turn on later', async t => {
  const c = chat(t, { toml: BOT + '[x]\nhandle = "owner"\n' });
  await c.open(); await c.tap('📥 X ⬜'); await c.tap('取消');
  assert.equal(c.store.setting('telegram:session_until', 0), 0);
  await c.tap('📤 X ⬜'); await c.tap('我了解風險，打開');
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 31 * 60_000 });
  await c.panel.finishXSwitch(c.context);
  assert.deepEqual([saved().x.enabled, saved().destinations], [false, []]);
});

test('an empty X profile and an unverified login cannot enable publishing', async t => {
  const c = chat(t, { toml: BOT + '[x]\nhandle = "owner"\nprofile_dir = "./empty-profile"\n' });
  mkdirSync(c.context.config.x.profileDir);
  await c.open(); await c.tap('📤 X ⬜'); await c.tap('我了解風險，打開');
  assert.deepEqual(saved().destinations, []);
  assert.match(c.last().text, /還要登入 X/);
  assert.ok(!c.last().buttons.some(b => b.data === 'set:signedin'));
});

test('a previously synced WordPress site cannot be replaced by another site with the same local user ID', async t => {
  const c = chat(t, { toml: BOT + '[argon]\nurl = "https://first.example"\nusername = "me"\napp_password = "pw"\n', tools: { signIn: async () => '1' } });
  c.store.setSetting('account:argon', '1');
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('Argon 說說'); await c.tap('網站');
  await c.say('https://second.example'); await c.say('second-password');
  assert.equal(saved().argon.baseUrl, 'https://first.example');
});

test('entering a password on an empty account page asks for the missing identity before saving it', async t => {
  const c = chat(t);
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('Bluesky'); await c.tap('應用程式密碼');
  assert.match(c.last().text, /你的 Bluesky 帳號/);
  await c.say('me.example'); await c.say('p');
  assert.deepEqual([saved().bluesky.identifier, saved().bluesky.appPassword, c.signedIn.length], ['me.example', 'p', 1]);
});

test('a send-only Telegram channel with real receipts cannot be exchanged underneath old posts', async t => {
  const c = chat(t, { toml: BOT.replace('destinations = []', 'destinations = ["telegram"]') + 'public_chat_id = "-10012"\n' });
  c.runtime.engine.schedule({ text: 'posted', dueAt: new Date(Date.now() + 60_000).toISOString(), destinations: ['telegram'] });
  const job = c.store.jobs().find(j => j.kind === 'publish')!;
  c.store.beginStep(job.id, 'part', {}, new Date().toISOString());
  c.store.finishStep(job.id, 'part', { id: '1', url: 'https://preview:443/post' });
  assert.equal(c.store.hasRealReceipt(), true);
  assert.equal(c.store.hasPreviewReceipt(job.id), false);
  await c.open(); await c.tap('🔧 帳號與其他設定'); await c.tap('Telegram'); await c.tap('頻道'); await c.say('-10013');
  assert.equal(saved().telegram.publicChatId, '-10012');
});

test('group callbacks, other senders and forwarded answers never operate the menu', async t => {
  const c = chat(t);
  await c.open();
  await c.panel.press({ id: 'group', data: 'set:in:bluesky:1', from: { id: 1 }, message: { message_id: c.last().id, chat: { id: -1, type: 'group' } } }, c.context);
  assert.equal(c.toasts.at(-1), '僅限擁有者操作');
  await c.tap('📥 Bluesky ⬜');
  assert.equal(await c.say('alice.example', { forward_origin: {} }), false);
  assert.equal(await c.say('alice.example', { from: { id: 9 } }), false);
  await c.say('me.example'); await c.say('pw');
  assert.equal(saved().bluesky.identifier, 'me.example');
});

test('a command dismisses the channel chooser and an empty source string becomes a real empty list', async t => {
  const c = chat(t, { toml: BOT.replace('["x"]', '""') + '[x]\nhandle = "me"\n' });
  await c.open(); await c.tap('📥 Telegram ⬜');
  assert.equal(await c.say('/settings'), false);
  assert.match(c.last().text, /已取消選擇頻道/);
  await c.open(); await c.tap('📤 Telegram ⬜');
  assert.equal(await c.say('', { chat_shared: { request_id: 1, chat_id: -10011 } }), false);
  assert.equal(saved().telegram.publicChatId, '');
  await c.say('取消');
  c.store.setSetting('x:session_state', 'authenticated');
  c.store.setSetting('x:session_handle', 'me');
  await c.open(); await c.tap('📤 X ⬜'); await c.tap('我了解風險，打開');
  assert.deepEqual([saved().destinations, saved().sources], [['x'], []]);
});

test('a slash at the start of a token is not an unknown command', async t => {
  const c = chat(t);
  await c.open(); await c.tap('📥 Bluesky ⬜');
  await c.say('me.bsky.social');
  assert.equal(await c.say('/opaque-test-key'), true);
  assert.deepEqual([saved().bluesky.appPassword, c.deleted.length], ['/opaque-test-key', 1]);
  assert.doesNotMatch(JSON.stringify(c.messages), /opaque-test-key/);
});
