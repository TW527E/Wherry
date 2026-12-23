import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { parseConfig, readConfigFile } from '../src/config-file.js';
import { loadConfig } from '../src/config.js';
import { fixed, gather, SETTINGS } from '../src/settings.js';

const root = (path: string): string => fileURLToPath(new URL(`../${path}`, import.meta.url));

function write(t: TestContext, toml: string): string {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'wherry.toml');
  writeFileSync(path, toml);
  return path;
}
const load = (t: TestContext, toml: string, env: NodeJS.ProcessEnv = {}) => loadConfig(env, readConfigFile({ WHERRY_CONFIG: write(t, toml) }));

test('every kind of setting can be written in the file', t => {
  const config = load(t, `
sources = ["x", "bluesky"]
destinations = ["bluesky", "telegram"]
poll_seconds = 60
thread_window_seconds = 900
[x]
enabled = true
handle = "owner"
headless = false
[bluesky]
enabled = true
[sharkey]
signature = '?[{platform} "原文" #1]({url})'
[telegram]
public_chat_id = -1001234567890
owner_id = "42"
`);
  assert.deepEqual([config.sources, config.destinations], [['x', 'bluesky'], ['bluesky', 'telegram']]);
  assert.deepEqual([config.pollSeconds, config.threadWindowSeconds, config.x.enabled, config.x.handle, config.x.headless], [60, 900, true, 'owner', false]);
  assert.equal(config.sharkey.signature, '?[{platform} "原文" #1]({url})');
  assert.deepEqual([config.telegram.publicChatId, config.telegram.privateChatId], ['-1001234567890', '42']);
});

test('the environment wins over the file, also when it empties a setting', t => {
  const config = load(t, 'poll_seconds = 60\nport = 4000\n[sharkey]\nsignature = "from the file"\n', { POLL_SECONDS: '90', SHARKEY_SIGNATURE: '' });
  assert.deepEqual([config.pollSeconds, config.port, config.sharkey.signature], [90, 4000, '']);
});

test('mistakes in the file are named instead of being ignored', t => {
  assert.throws(() => load(t, '[x]\nhandel = "owner"\n'), /unknown setting x\.handel; did you mean X_HANDLE\?/);
  assert.throws(() => load(t, '[mastodon]\nqqqq = 1\n'), /unknown setting mastodon\.qqqq$/);
  assert.throws(() => load(t, 'x_handle = "a"\n[x]\nhandle = "b"\n'), /x\.handle and x_handle are the same setting/);
  assert.throws(() => load(t, '[x]\nhandle = 2026-01-01\n'), /x\.handle must be text/);
  assert.throws(() => load(t, 'sources = [1]\n'), /sources must be text/);
  assert.throws(() => load(t, 'destinations = ["mastodon"]\n'), /DESTINATIONS must be one of: x, /);
});

test('a broken file is reported by line, without repeating what is written there', t => {
  assert.throws(() => load(t, '[telegram]\nbot_token = "very-secret\nenabled = true\n'), (error: Error) => {
    assert.match(error.message, /wherry\.toml: line 2, column \d+: /);
    assert.doesNotMatch(error.message, /very-secret/);
    return true;
  });
});

test('the file is optional unless WHERRY_CONFIG names it', () => {
  assert.throws(() => readConfigFile({ WHERRY_CONFIG: '/missing/wherry.toml' }), /Cannot read the settings file/);
  const directory = mkdtempSync(join(tmpdir(), 'wherry-config-')), before = process.cwd();
  try { process.chdir(directory); assert.equal(readConfigFile({}), undefined); }
  finally { process.chdir(before); rmSync(directory, { recursive: true, force: true }); }
});

test('switches and numbers must be exact, and the message names the setting', () => {
  for (const value of ['TRUE', 'yes', '1', '']) assert.throws(() => loadConfig({ X_PUBLISH: value }), /^Error: X_PUBLISH must be true or false$/);
  for (const value of ['0', '1.5', 'abc', '']) assert.throws(() => loadConfig({ PORT: value }), /^Error: PORT must be a whole number from 1 to 65535$/);
  assert.throws(() => loadConfig({ APP_MODE: 'Live' }), /^Error: APP_MODE must be one of: preview, live$/);
});

test('both example files are valid as they are and change nothing', () => {
  const defaults = loadConfig({});
  assert.deepEqual(loadConfig({}, readConfigFile({ WHERRY_CONFIG: root('wherry.example.toml') })), defaults);
  assert.deepEqual(loadConfig(parseEnv(readFileSync(root('.env.example'), 'utf8'))), defaults);
});

test('a server set up from .env.example leaves every setting to the Telegram bot', () => {
  const settings = gather(parseEnv(readFileSync(root('.env.example'), 'utf8')));
  assert.deepEqual([...SETTINGS.map(item => item.name), 'APP_MODE'].filter(name => fixed(settings, name)), []);
});

test('the command line picks up wherry.toml from its directory, and doctor tells what overrides it', t => {
  const path = write(t, 'poll_seconds = 60\nport = 4000\ndestinations = ["telegram"]\n'), cwd = join(path, '..');
  const output = execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), root('src/cli.ts'), 'doctor'], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, PORT: '4001' } });
  const doctor = JSON.parse(output);
  assert.deepEqual(doctor.settingsFile, { path, overriddenByEnvironment: ['PORT'] });
  assert.deepEqual(doctor.destinations, ['telegram']);
});

test('a switch cannot be a list, and explicitly empty destinations stop delivery', t => {
  assert.throws(() => load(t, '[x]\npublish = ["true"]'), /X_PUBLISH/);
  assert.deepEqual(load(t, 'destinations=["telegram"]', { DESTINATIONS: '' }).destinations, []);
});

test('doctor honours the first setting after a UTF-8 BOM in .env', t => {
  const path = write(t, 'destinations=["telegram"]\n'), cwd = join(path, '..');
  writeFileSync(join(cwd, '.env'), '\uFEFFexport DESTINATIONS=\r\n');
  const output = execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), root('src/cli.ts'), 'doctor'], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, DATA_DIR: cwd } });
  assert.deepEqual(JSON.parse(output).destinations, []);
});

test('doctor omits a disabled Argon URL containing credentials', t => {
  const path = write(t, '[argon]\nurl="https://user:secret-in-url@example.invalid"\n'), cwd = join(path, '..');
  const output = execFileSync(process.execPath, ['--import', import.meta.resolve('tsx'), root('src/cli.ts'), 'doctor'], { cwd, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: cwd, DATA_DIR: cwd } });
  assert.doesNotMatch(output, /secret-in-url/);
});

test('a misspelled empty TOML table is still an unknown setting', t => {
  assert.throws(() => load(t, '[sharkye]\n'), /unknown setting sharkye/);
  assert.throws(() => load(t, 'x.publish = {}\n'), /unknown setting x.publish/);
  assert.equal(load(t, '[x]\n').x.enabled, false);
});

test('an empty list of sources in the file means none, anywhere else it means the default', () => {
  const read = (toml: string, env: NodeJS.ProcessEnv = {}) => loadConfig(env, parseConfig(toml, 'wherry.toml')).sources;
  assert.deepEqual([read('sources = []'), read('sources = ""'), read(''), loadConfig({ SOURCES: '' }).sources], [[], ['x'], ['x'], ['x']]);
  assert.deepEqual(read('sources = []', { SOURCES: '' }), []);
  assert.deepEqual(read('sources = []', { SOURCES: 'x' }), ['x']);
});
