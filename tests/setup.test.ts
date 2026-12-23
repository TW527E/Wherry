import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnv } from 'node:util';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { currentConfig, gather, persist } from '../src/settings.js';
import { readConfigFile } from '../src/config-file.js';
import { loadConfig } from '../src/config.js';
import { openTerminal, pendingSetup, setup } from '../src/setup.js';

/** An empty directory to work in, as the command line would. */
function inside(t: TestContext, files: Record<string, string> = {}): void {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-setup-')), before = process.cwd();
  process.chdir(directory);
  t.after(() => { process.chdir(before); rmSync(directory, { recursive: true, force: true }); });
  for (const [name, content] of Object.entries(files)) writeFileSync(name, content);
}

/** Answers each question by a part of its text; a question nobody expected fails the test. */
function owner(answers: Array<[RegExp, string]>) {
  const said: string[] = [], hidden: string[] = [], left = [...answers];
  return {
    said, hidden, left,
    say: (text: string) => { said.push(text); },
    ask: async (question: string, secret = false) => {
      said.push(question);
      const next = left.shift();
      assert.ok(next && next[0].test(question), `unexpected question: ${question}`);
      if (secret) hidden.push(question);
      return next[1];
    },
  };
}
const saved = () => loadConfig({}, readConfigFile({}));

test('a first setup asks only about the platforms in use and writes a working file', async t => {
  inside(t);
  const terminal = owner([
    [/X 的貼文/, 'y'], [/X 帳號/, '@bad name'], [/X 帳號/, '@owner'], [/自動發文到 X/, ''],
    [/Bluesky 嗎/, 'y'], [/Bluesky 帳號/, 'me.bsky.social'], [/Bluesky 的應用程式密碼/, ''], [/Bluesky 的應用程式密碼/, 'p#"w\\d'],
    [/Sharkey 嗎/, 'n'], [/Telegram 嗎/, ''], [/說說/, 'n'], [/影片/, 'maybe'], [/影片/, 'n'],
    [/哪些平台發的文/, 'x bluesky'], [/同步到哪些平台/, 'x'], [/同步到哪些平台/, ''],
  ]);
  assert.equal(await setup(terminal, { env: {} }), true);
  assert.equal(terminal.left.length, 0);
  assert.equal(terminal.hidden.length, 2, 'passwords stay off the screen');
  assert.ok(!terminal.said.join('\n').includes('p#"w'));
  const config = saved();
  assert.deepEqual([config.x.enabled, config.x.handle, config.x.publish, config.bluesky.appPassword, config.sources, config.destinations, config.telegram.enabled],
    [true, 'owner', false, 'p#"w\\d', ['x', 'bluesky'], ['bluesky'], false]);
  assert.equal(statSync('wherry.toml').mode & 0o777, 0o600);
  assert.ok(terminal.said.some(text => text === '還不能選：x 要先允許自動發文到 X。之後可以用 setup --all 修改。'));
  assert.match(readFileSync('wherry.toml', 'utf8'), /^handle = "owner" +# 自己的帳號，不含 @$/m, 'the explanations of the example stay');
  assert.deepEqual(pendingSetup({}), { questions: [], convertible: 0 }, 'nothing is left to ask');
  const again = owner([]);
  assert.equal(await setup(again, { env: {} }), false);
});

test('an old .env is moved over as it worked, and only what it never decided is asked', async t => {
  const old = `APP_MODE=live
DATA_DIR=./somewhere
DESTINATIONS=bluesky, sharkey
X_ENABLED=true
X_HANDLE=owner
X_HEADLESS=
POLL_SECONDS=60
PORT=
MAX_ATTEMPTS=many
WEB_TOKEN=
BLUESKY_ENABLED=true
BLUESKY_IDENTIFIER=me.bsky.social
BLUESKY_APP_PASSWORD="a'b # c"
SHARKEY_ENABLED=true
SHARKEY_URL=https://social.example
SHARKEY_TOKEN=token
SHARKEY_USER_ID=u1
SHARKEY_SIGNATURE=
TELEGRAM_ENABLED=TRUE
TZ=Asia/Taipei
HTTPS_PROXY="http://user:it's@proxy"
`;
  inside(t, { '.env': old });
  assert.deepEqual(pendingSetup({}), { questions: ['X_PUBLISH', 'TELEGRAM_ENABLED', 'ARGON_ENABLED', 'VIDEO_ENABLED', 'SOURCES'], convertible: 19 });
  const terminal = owner([[/要繼續嗎/, ''], [/自動發文到 X/, 'n'], [/Telegram 嗎/, 'n'], [/說說/, 'n'], [/影片/, ''], [/哪些平台發的文/, 'all']]);
  await setup(terminal, { env: {} });
  assert.equal(terminal.left.length, 0);

  const before = loadConfig({ ...parseEnv(old), PORT: undefined, MAX_ATTEMPTS: undefined, X_HEADLESS: 'false', TELEGRAM_ENABLED: 'false', SOURCES: 'x,bluesky,sharkey' });
  assert.deepEqual(saved(), before);
  assert.ok(terminal.said.some(text => /X_HEADLESS .*改寫成 false/.test(text)) && terminal.said.some(text => /MAX_ATTEMPTS .*改回預設/.test(text)));
  assert.equal(readFileSync('.env.bak', 'utf8'), old);
  assert.deepEqual({ ...parseEnv(readFileSync('.env', 'utf8')) }, { TZ: 'Asia/Taipei', HTTPS_PROXY: "http://user:it's@proxy" });
  assert.deepEqual(pendingSetup({}), { questions: [], convertible: 0 });
});

test('declining, or stopping halfway, changes no file', async t => {
  inside(t, { '.env': 'X_ENABLED=true\nX_HANDLE=owner\nHOST=0.0.0.0\n' });
  const docker = owner([[/要繼續嗎/, '']]);
  assert.equal(await setup(docker, { env: {} }), false, 'a container reads .env, so moving it is not the default there');
  assert.match(docker.said.join('\n'), /Docker/);
  assert.equal(await setup(owner([[/要繼續嗎/, '']]), { env: {}, agreed: true }), false, 'having agreed to a setup does not cover that');
  await assert.rejects(setup(owner([[/要繼續嗎/, 'y'], [/自動發文到 X/, 'n']]), { env: {} }), /unexpected question/);
  assert.ok(existsSync('.env') && !existsSync('wherry.toml') && !existsSync('.env.bak'));
});

test('an existing file keeps its comments and gets the new settings, and turning a platform on reopens the lists', async t => {
  const mine = `# my notes
sources = ["x"]
destinations = ["bluesky"] # everywhere

[x]
# read only
enabled = true
handle = "owner"
publish = false
[video]
enabled = false

[bluesky]
enabled = true
identifier = "me.bsky.social"
app_password = "secret"
[telegram]
enabled = false
`;
  inside(t, { 'wherry.toml': mine });
  assert.deepEqual(pendingSetup({}).questions, ['SHARKEY_ENABLED', 'ARGON_ENABLED']);
  await setup(owner([[/Sharkey 嗎/, 'y'], [/Sharkey 網站/, 'http://plain.example'], [/Sharkey 網站/, 'https://social.example'], [/帳號/, ''], [/權杖/, 'token'],
    [/說說/, 'n'], [/哪些平台發的文/, ''], [/同步到哪些平台/, 'all']]), { env: {} });
  const written = readFileSync('wherry.toml', 'utf8');
  for (const line of ['# my notes', 'sources = ["x"]', '# read only', 'handle = "owner"']) assert.ok(written.includes(line), line);
  assert.match(written, /^destinations = \[ "bluesky", "sharkey" \] # everywhere$/m);
  assert.equal(readFileSync('wherry.toml.bak', 'utf8'), mine);
  assert.deepEqual([saved().sharkey.baseUrl, saved().destinations], ['https://social.example', ['bluesky', 'sharkey']]);
});

test('a layout the editor cannot follow is rewritten without losing a setting', async t => {
  inside(t, { 'wherry.toml': 'x.enabled = true\nx.handle = "owner"\nx.publish = false\npoll_seconds = 77\ndestinations = [\n  "telegram",\n]\ntelegram = { enabled = true, bot_token = "1:a", owner_id = 5, public_chat_id = -100, poll_commands = true }\n' });
  await setup(owner([[/Bluesky 嗎/, 'n'], [/Sharkey 嗎/, 'n'], [/說說/, 'n'], [/影片/, 'y'], [/哪些平台發的文/, 'x,telegram'], [/同步到哪些平台/, '']]), { env: {} });
  const config = saved();
  assert.deepEqual([config.pollSeconds, config.x.handle, config.telegram.token, config.telegram.publicChatId, config.media.video, config.sources, config.destinations],
    [77, 'owner', '1:a', '-100', true, ['x', 'telegram'], ['telegram']]);
});

test('what the environment decides is not asked, and a server keeps the file in its data directory', async t => {
  inside(t);
  const data = process.cwd(), env = { DATA_DIR: data, HOST: '127.0.0.1', X_ENABLED: 'true', X_HANDLE: 'owner', X_PUBLISH: 'false', BLUESKY_ENABLED: 'false', SHARKEY_ENABLED: 'false', TELEGRAM_ENABLED: 'false', TELEGRAM_BOT_TOKEN: '' };
  const elsewhere = mkdtempSync(join(tmpdir(), 'wherry-code-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  process.chdir(elsewhere);
  assert.deepEqual(pendingSetup(env).questions, ['ARGON_ENABLED', 'VIDEO_ENABLED', 'SOURCES']);
  const terminal = owner([[/說說/, 'y'], [/WordPress 網站/, 'https://blog.example'], [/WordPress 帳號/, 'me'], [/那個帳號的應用程式密碼/, 'pw'], [/影片/, ''], [/哪些平台發的文/, ''], [/同步到哪些平台/, '']]);
  await setup(terminal, { env });
  assert.ok(!existsSync('wherry.toml') && existsSync(join(data, 'wherry.toml')));
  assert.match(terminal.said.join('\n'), /這些由環境變數決定，這裡改不了：X_ENABLED、X_HANDLE/);
  const config = loadConfig(env, readConfigFile(env));
  assert.deepEqual([config.argon.username, config.destinations, config.x.handle], ['me', ['argon'], 'owner']);
});

test('setup --all goes through everything, offering what is there', async t => {
  inside(t, { 'wherry.toml': 'sources = ["x"]\ndestinations = ["x"]\n[x]\nenabled = true\nhandle = "owner"\npublish = true\npublish_daily_limit = 7\n' });
  const terminal = owner([[/X 的貼文.*Y\/n/, ''], [/X 帳號.*用 owner/, ''], [/自動發文到 X.*Y\/n/, ''], [/一天最多.*用 7/, '500'], [/一天最多/, '9'],
    [/Bluesky 嗎/, ''], [/Sharkey 嗎/, ''], [/Telegram 嗎/, ''], [/說說/, ''], [/影片/, ''], [/哪些平台發的文.*用 x/, ''], [/同步到哪些平台.*用 x/, 'none']]);
  await setup(terminal, { env: {}, all: true });
  assert.deepEqual([saved().x.publishDailyLimit, saved().x.publish, saved().destinations], [9, true, []]);
});

test('a file with a misspelled setting is reported before anything is asked', async t => {
  inside(t, { 'wherry.toml': '[x]\nhandel = "owner"\n' });
  await assert.rejects(setup(owner([]), { env: {} }), /unknown setting x\.handel/);
});

const quiet = { X_ENABLED: 'false', BLUESKY_ENABLED: 'false', SHARKEY_ENABLED: 'false', TELEGRAM_ENABLED: 'false', ARGON_ENABLED: 'false' };

test('conversion respects a BOM, export, duplicate keys, quoted whitespace and literal backslashes in unrelated values', async t => {
  const old = "\uFEFFexport POLL_SECONDS=59\r\nPORT=3001\r\nexport PORT=3002\r\nWEB_TOKEN=' a # b  '\r\nARGON_SIGNATURE=\"abc\r\ndef\"\r\nOTHER=`a'b\\n#xyz`\r\n";
  inside(t, { '.env': old });
  await setup(owner([]), { env: quiet, agreed: true });
  const c = saved();
  assert.deepEqual([c.pollSeconds, c.port, c.webToken, c.argon.signature], [59, 3002, ' a # b  ', 'abc\ndef']);
  assert.deepEqual({ ...parseEnv(readFileSync('.env', 'utf8')) }, { OTHER: "a'b\\n#xyz" });
  assert.equal(readFileSync('.env.bak', 'utf8'), old);
  for (const name of ['.env.bak', '.env', 'wherry.toml']) assert.equal(statSync(name).mode & 0o777, 0o600);
});

test('a padded true cannot turn a switch on during conversion', async t => {
  inside(t, { '.env': 'X_HEADLESS=" true "\nX_PUBLISH=" true "\n', 'wherry.toml': '[x]\npublish = true\n' });
  await setup(owner([]), { env: quiet, agreed: true });
  assert.deepEqual([saved().x.headless, saved().x.publish], [false, false]);
});

test('revisiting an empty destination list keeps it empty on Enter', async t => {
  inside(t, { '.env': 'DESTINATIONS=\n', 'wherry.toml': 'destinations=["bluesky"]\n' });
  const env = { ...quiet, BLUESKY_ENABLED: 'true', BLUESKY_IDENTIFIER: 'owner', BLUESKY_APP_PASSWORD: 'offline', VIDEO_ENABLED: 'false', SOURCES: 'bluesky' };
  await setup(owner([[/同步到哪些平台/, '']]), { env, all: true, agreed: true });
  assert.deepEqual(loadConfig(env, readConfigFile({})).destinations, []);
});

test('setup leaves a concurrent edit alone', async t => {
  inside(t, { '.env': 'PORT=3001\n', 'wherry.toml': 'port=3000\n' });
  const changed = 'PORT=3002\n';
  await assert.rejects(setup({ say() {}, async ask() { writeFileSync('.env', changed); return 'y'; } }, { env: quiet }), /changed/);
  assert.equal(readFileSync('.env', 'utf8'), changed);
  assert.equal(readFileSync('wherry.toml', 'utf8'), 'port=3000\n');
});

test('a failed env backup leaves both settings files in place', async t => {
  inside(t, { '.env': 'PORT=3001\n', 'wherry.toml': 'port=3000\n' });
  t.mock.method(Date, 'now', () => 123);
  writeFileSync('.env.bak', 'previous backup');
  mkdirSync('.env.123.bak');
  await assert.rejects(setup(owner([]), { env: quiet, agreed: true }));
  assert.equal(readFileSync('.env', 'utf8'), 'PORT=3001\n');
  assert.equal(readFileSync('wherry.toml', 'utf8'), 'port=3000\n');
  assert.ok(!existsSync('wherry.toml.new') && !existsSync('wherry.toml.bak.new'));
});

test('setup never writes through a stale symlink or replaces a linked or read-only input', async t => {
  inside(t, { '.env': 'WEB_TOKEN=private\n', 'wherry.toml': 'port=3001\n', other: 'PORT=3002\n' });
  for (const path of ['wherry.toml.new', 'wherry.toml.bak', 'wherry.toml', '.env']) {
    const old = existsSync(path) ? readFileSync(path) : undefined;
    rmSync(path, { force: true });
    symlinkSync('other', path);
    await assert.rejects(setup(owner([]), { env: quiet, agreed: true }));
    assert.equal(readFileSync('other', 'utf8'), 'PORT=3002\n');
    assert.ok(existsSync('.env'));
    rmSync(path);
    if (old) writeFileSync(path, old);
  }
  chmodSync('wherry.toml', 0o400);
  await assert.rejects(setup(owner([]), { env: quiet, agreed: true }));
  assert.equal(readFileSync('wherry.toml', 'utf8'), 'port=3001\n');
});

test('a hidden answer cannot be recalled at the next visible prompt', async () => {
  const terminal = openTerminal();
  try {
    const hidden = terminal.ask('secret?', true);
    process.stdin.emit('data', Buffer.from('hidden-text\x15only-a-test\r'));
    assert.equal(await hidden, 'only-a-test');
    const visible = terminal.ask('visible?');
    process.stdin.emit('data', Buffer.from('\x1b[A\x19\r'));
    assert.equal(await visible, '');
  } finally { terminal.close(); }
});

test('the terminal stops showing what is typed before a password is asked for', async t => {
  const order: string[] = [], stdin = process.stdin as { setRawMode?: unknown }, before = stdin.setRawMode, write = process.stdout.write.bind(process.stdout);
  stdin.setRawMode = (on: boolean) => { order.push(on ? 'hidden' : 'shown'); return process.stdin; };
  t.after(() => { if (before) stdin.setRawMode = before; else delete stdin.setRawMode; });
  const spy = t.mock.method(process.stdout, 'write', ((text: string) => String(text).includes('the password?') ? (order.push('question'), true) : write(text)) as typeof process.stdout.write);
  const terminal = openTerminal();
  try {
    const answer = terminal.ask('the password?', true);
    process.stdin.emit('data', Buffer.from('only-a-test\r'));
    assert.equal(await answer, 'only-a-test');
  } finally { terminal.close(); spy.mock.restore(); }
  assert.deepEqual(order, ['hidden', 'question', 'shown']);
});

test('after saying no to every platform setup has no more questions', async t => {
  inside(t);
  await setup(owner([[/X 的貼文/, 'n'], [/Bluesky 嗎/, 'n'], [/Sharkey 嗎/, 'n'], [/Telegram 嗎/, 'n'], [/說說/, 'n']]), { env: {} });
  assert.deepEqual(pendingSetup({}).questions, []);
  const again = owner([]);
  assert.equal(await setup(again, { env: {} }), false);
  assert.match(again.said.join('\n'), /沒有啟用任何平台.*setup --all/, 'someone who copied the example file is told how to go on');
});

test('disabling the last platform in setup --all clears its routes', async t => {
  inside(t, { 'wherry.toml': 'sources=["bluesky"]\ndestinations=["bluesky"]\n[bluesky]\nenabled=true\n' });
  await setup(owner([[/X 的貼文/, 'n'], [/Bluesky 嗎/, 'n'], [/Sharkey 嗎/, 'n'], [/Telegram 嗎/, 'n'], [/說說/, 'n']]), { env: {}, all: true });
  assert.deepEqual(saved().destinations, []);
  assert.equal(saved().bluesky.enabled, false);
});

test('setup refuses to move .env onto itself', async t => {
  inside(t, { '.env': 'PORT=3200\n' });
  await assert.rejects(setup(owner([]), { env: { ...quiet, WHERRY_CONFIG: '.env' }, agreed: true }), /WHERRY_CONFIG/);
  assert.equal(readFileSync('.env', 'utf8'), 'PORT=3200\n');
});

test('turning off one destination does not opt into another by default', async t => {
  inside(t, { 'wherry.toml': 'sources=["sharkey"]\ndestinations=["bluesky"]\n[bluesky]\nenabled=true\n' });
  const env = { ...quiet, BLUESKY_ENABLED: undefined, SHARKEY_ENABLED: 'true', SHARKEY_USERNAME: 'alice', SHARKEY_URL: 'https://example.invalid', SHARKEY_TOKEN: 'offline', VIDEO_ENABLED: 'false', SOURCES: 'sharkey' };
  await setup(owner([[/Bluesky 嗎/, 'n'], [/同步到哪些平台/, '']]), { env, all: true });
  assert.deepEqual(loadConfig(env, readConfigFile({})).destinations, []);
});

test('changing a site in setup cannot reuse the previous token', async t => {
  inside(t, { 'wherry.toml': '[sharkey]\nurl="https://one.example"\nusername="me"\ntoken="old-token"\n' });
  const env = { ...quiet, SHARKEY_ENABLED: 'true', VIDEO_ENABLED: 'false', SOURCES: 'sharkey', DESTINATIONS: '' };
  const terminal = owner([[/Sharkey 網站/, 'https://two.example'], [/帳號/, 'me'], [/權杖/, ''], [/權杖/, 'replacement']]);
  await setup(terminal, { env, all: true });
  assert.equal(saved().sharkey.token, 'replacement');
  await assert.rejects(setup(owner([[/Sharkey 網站/, 'https://three.example']]), { env: { ...env, SHARKEY_TOKEN: 'locked' }, all: true }), /SHARKEY_TOKEN/);
});

test('echo stays disabled during validation and a pasted second line does not appear in a visible prompt', async t => {
  const stdin = process.stdin as { setRawMode?: unknown }, before = stdin.setRawMode;
  let raw = false;
  stdin.setRawMode = (on: boolean) => { raw = on; return process.stdin; };
  t.after(() => { if (before) stdin.setRawMode = before; else delete stdin.setRawMode; });
  const spy = t.mock.method(process.stdout, 'write', () => true);
  const terminal = openTerminal();
  try {
    const answer = terminal.ask('continue?');
    process.stdin.emit('data', Buffer.from('y\rtest-early\r'));
    assert.equal(await answer, 'y');
    assert.equal(raw, true);
    process.stdin.emit('data', Buffer.from('test-early\r'));
    const secret = terminal.ask('token?', true);
    process.stdin.emit('data', Buffer.from('only-a-test\r'));
    assert.equal(await secret, 'only-a-test');
    assert.equal(raw, true);
    assert.ok(!spy.mock.calls.some(call => String(call.arguments[0]).includes('test-early')));
  } finally { terminal.close(); spy.mock.restore(); }
  assert.equal(raw, false);
});

test('a crash between file replacements cannot pair the old password with the new website', t => {
  inside(t, { '.env': 'ARGON_APP_PASSWORD=old\n', 'wherry.toml': '[argon]\nurl="https://one.example"\nusername="me"\n' });
  const settings = gather({});
  settings.values.set('ARGON_URL', 'https://two.example');
  settings.values.set('ARGON_APP_PASSWORD', 'new');
  const observed: string[] = [];
  const record = () => { const { argon } = currentConfig({}).config; observed.push(argon.baseUrl + '/' + argon.appPassword); };
  const rename = fs.renameSync, remove = fs.rmSync;
  const moved = t.mock.method(fs, 'renameSync', (a, b) => { rename(a, b); record(); });
  const removed = t.mock.method(fs, 'rmSync', (a, opts) => { remove(a, opts); record(); });
  syncBuiltinESMExports();
  try { persist(settings); }
  finally { moved.mock.restore(); removed.mock.restore(); syncBuiltinESMExports(); }
  assert.ok(observed.length >= 3);
  assert.ok(observed.every(value => ['https://one.example/old', 'https://two.example/new'].includes(value)), observed.join(', '));
  assert.equal(observed.at(-1), 'https://two.example/new');
});

test('abandoned private staging files do not block a retry or get overwritten', t => {
  inside(t, { 'wherry.toml.new': 'interrupted', 'wherry.toml': 'poll_seconds = 60\n' });
  const settings = gather({});
  settings.values.set('POLL_SECONDS', '90');
  persist(settings);
  assert.equal(saved().pollSeconds, 90);
  assert.equal(readFileSync('wherry.toml.new', 'utf8'), 'interrupted');
  assert.equal(statSync('wherry.toml.bak').mode & 0o777, 0o600);
});

test('a .env added while answering questions cannot silently override the answer', t => {
  inside(t);
  const settings = gather({});
  settings.values.set('APP_MODE', 'preview');
  writeFileSync('.env', 'APP_MODE=live\n');
  assert.throws(() => persist(settings), /changed/);
  assert.equal(existsSync('wherry.toml'), false);
});
