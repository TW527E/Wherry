import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseEnv } from 'node:util';
import { stringify } from 'smol-toml';
import { configPath, parseConfig, readConfigFile, readDotenv } from './config-file.js';
import { checkNames, loadConfig, settingKinds, type SettingKind } from './config.js';
import { PLATFORM_NAMES } from './labels.js';
import { PLATFORMS } from './types.js';

export interface Terminal {
  say(text: string): void;
  /** `hidden` keeps a password off the screen. */
  ask(hidden?: boolean): Promise<string>;
}

interface Question {
  name: string;
  text: string;
  /** Switches that must be on for this to matter. */
  needs: string[];
  fallback?: string;
  secret?: boolean;
  optional?: boolean;
  /** Another setting that answers the same thing. */
  unless?: string;
  valid?: RegExp;
  hint?: string;
}

const https = { valid: /^https:\/\/[^\s?#@]+$/, hint: '要填 https:// 開頭的網址' };
const chatId = { valid: /^-?\d+$/, hint: '要填數字 ID，不是 @名稱' };

/** What only the owner can answer. Everything else has a default that works, and is left to the documentation. */
const QUESTIONS: Question[] = [
  { name: 'X_ENABLED', text: '要讀取你在 X 的貼文嗎？（用登入過的瀏覽器讀）', needs: [] },
  { name: 'X_HANDLE', text: '你的 X 帳號', needs: ['X_ENABLED'], valid: /^[A-Za-z0-9_]{1,15}$/, hint: '1–15 個英數字或底線，不含 @' },
  { name: 'X_PUBLISH', text: '要讓程式自動發文到 X 嗎？X 禁止這種自動操作，帳號可能被永久停用。', needs: ['X_ENABLED'] },
  { name: 'X_PUBLISH_DAILY_LIMIT', text: '一天最多自動發幾則到 X？', needs: ['X_ENABLED', 'X_PUBLISH'], fallback: '20', valid: /^([1-9]\d?|100)$/, hint: '1–100' },
  { name: 'BLUESKY_ENABLED', text: '要使用 Bluesky 嗎？', needs: [] },
  { name: 'BLUESKY_IDENTIFIER', text: '你的 Bluesky 帳號，例如 me.bsky.social', needs: ['BLUESKY_ENABLED'], valid: /^\S+$/, hint: '不能有空白' },
  { name: 'BLUESKY_APP_PASSWORD', text: 'Bluesky 的應用程式密碼（在 https://bsky.app/settings/app-passwords 建立，不是主密碼）', needs: ['BLUESKY_ENABLED'], secret: true },
  { name: 'SHARKEY_ENABLED', text: '要使用 Sharkey 嗎？', needs: [] },
  { name: 'SHARKEY_URL', text: '你的 Sharkey 網站', needs: ['SHARKEY_ENABLED'], fallback: 'https://dvd.chat', ...https },
  { name: 'SHARKEY_USERNAME', text: '你在那裡的帳號', needs: ['SHARKEY_ENABLED'], optional: true, unless: 'SHARKEY_USER_ID', valid: /^\w+$/, hint: '只要帳號名，不含 @ 和網站' },
  { name: 'SHARKEY_TOKEN', text: 'Sharkey 的存取權杖（設定 → API，需要 write:notes、read:drive、write:drive）', needs: ['SHARKEY_ENABLED'], secret: true },
  { name: 'TELEGRAM_ENABLED', text: '要使用 Telegram 嗎？', needs: [] },
  { name: 'TELEGRAM_BOT_TOKEN', text: 'Telegram bot token（跟 @BotFather 申請）', needs: ['TELEGRAM_ENABLED'], secret: true },
  { name: 'TELEGRAM_OWNER_ID', text: '你自己的 Telegram 數字 ID；只有這個人能操作 bot', needs: ['TELEGRAM_ENABLED'], ...chatId },
  { name: 'TELEGRAM_PUBLIC_CHAT_ID', text: '要發文的頻道數字 ID，通常是 -100 開頭；不發頻道就直接按 Enter', needs: ['TELEGRAM_ENABLED'], optional: true, ...chatId },
  { name: 'TELEGRAM_POLL_COMMANDS', text: '要用 Telegram 下指令、按按鈕嗎？（把頻道的貼文同步出去也需要這個）', needs: ['TELEGRAM_ENABLED'], fallback: 'true' },
  { name: 'ARGON_ENABLED', text: '要使用 WordPress Argon 主題的「說說」嗎？', needs: [] },
  { name: 'ARGON_URL', text: '你的 WordPress 網站', needs: ['ARGON_ENABLED'], ...https },
  { name: 'ARGON_USERNAME', text: '發文用的 WordPress 帳號', needs: ['ARGON_ENABLED'] },
  { name: 'ARGON_APP_PASSWORD', text: '那個帳號的應用程式密碼（使用者 → 個人資料 → 應用程式密碼，不是登入密碼）', needs: ['ARGON_ENABLED'], secret: true },
  { name: 'VIDEO_ENABLED', text: '要同步影片嗎？（需要先安裝 ffmpeg）', needs: [] },
  { name: 'SOURCES', text: '你在哪些平台發的文要同步出去？', needs: [], fallback: 'x' },
  { name: 'DESTINATIONS', text: '要同步到哪些平台？一則貼文會發到這裡除了原平台以外的每一個。', needs: [] },
];
const PLATFORM_SWITCHES = PLATFORMS.map(platform => `${platform.toUpperCase()}_ENABLED`);

interface Settings {
  env: NodeJS.ProcessEnv;
  kinds: Map<string, SettingKind>;
  /** What the files say. `.env` is only read here; the environment itself cannot be changed from inside. */
  values: Map<string, string>;
  dotSource: string;
  dotenv: Record<string, string | undefined>;
  notes: string[];
}

function gather(env: NodeJS.ProcessEnv): Settings {
  const kinds = settingKinds(), values = new Map<string, string>(), notes: string[] = [];
  const { source: dotSource, values: dotenv } = readDotenv();
  const file = readConfigFile({ ...dotenv, ...env });
  if (file) checkNames(file, kinds);
  for (const [name, { value }] of file?.settings ?? []) values.set(name, value);
  for (const [name, value = ''] of Object.entries(dotenv)) {
    const kind = kinds.get(name);
    if (!kind || (!value && kind !== 'exact' && kind !== 'switch' && name !== 'DESTINATIONS')) continue;
    if (kind === 'switch' && value !== 'true' && value !== 'false') {
      // Until switches had to be exact, anything but `true` was off.
      if (QUESTIONS.some(q => q.name === name) && !values.has(name)) continue;
      values.set(name, 'false'); notes.push(`${name} 原本寫的不是 true／false，一直被當成關閉，已改寫成 false。`);
      continue;
    }
    if (kind === 'number' && !accepted(name, value)) { notes.push(`${name} 的值不能用，已改回預設。`); continue; }
    values.set(name, value);
  }
  return { env, kinds, values, dotSource, dotenv, notes };
}

function accepted(name: string, value: string): boolean {
  try { loadConfig({ [name]: value }); return true; } catch { return false; }
}

const fixed = ({ env, kinds }: Settings, name: string): boolean => env[name] !== undefined && (env[name] !== '' || name === 'DESTINATIONS' || kinds.get(name) === 'exact' || kinds.get(name) === 'switch');
const get = (settings: Settings, name: string): string | undefined => fixed(settings, name) ? settings.env[name] : settings.values.get(name);
const on = (settings: Settings, name: string): boolean => get(settings, name) === 'true';
const items = (value = ''): string[] => value.split(',').map(item => item.trim()).filter(Boolean);

/** The platforms that would work in SOURCES or DESTINATIONS as things stand. */
function choices(settings: Settings, name: string): string[] {
  return PLATFORMS.filter(platform => on(settings, `${platform.toUpperCase()}_ENABLED`)
    && (platform !== 'x' || name === 'SOURCES' || on(settings, 'X_PUBLISH'))
    && (platform !== 'telegram' || Boolean(get(settings, 'TELEGRAM_PUBLIC_CHAT_ID')) && (name !== 'SOURCES' || on(settings, 'TELEGRAM_POLL_COMMANDS'))));
}

/** Why a platform in use is missing from the choices. */
function missing(settings: Settings, name: string): string {
  const usable = choices(settings, name), reasons: string[] = [];
  if (on(settings, 'TELEGRAM_ENABLED') && !usable.includes('telegram')) {
    reasons.push(`telegram 要先${[!get(settings, 'TELEGRAM_PUBLIC_CHAT_ID') && '填頻道 ID', name === 'SOURCES' && !on(settings, 'TELEGRAM_POLL_COMMANDS') && '開啟用 Telegram 下指令'].filter(Boolean).join('、')}`);
  }
  if (on(settings, 'X_ENABLED') && !usable.includes('x')) reasons.push('x 要先允許自動發文到 X');
  return reasons.length ? `還不能選：${reasons.join('；')}。之後可以用 setup --all 修改。` : '';
}

function problem(settings: Settings, q: Question, value: string): string | undefined {
  const kind = settings.kinds.get(q.name);
  if (kind === 'list') {
    const usable = choices(settings, q.name), wrong = items(value).filter(item => !usable.includes(item));
    return wrong.length ? `不能選 ${wrong.join('、')}` : !value && q.name === 'SOURCES' ? '至少要選一個' : undefined;
  }
  if (kind === 'switch') return value === 'true' || value === 'false' ? undefined : '請回答 y 或 n';
  if (!value) return q.optional ? undefined : '這個不能空白';
  return q.valid && !q.valid.test(value) ? q.hint : undefined;
}

function answered(settings: Settings, q: Question): boolean {
  const value = get(settings, q.name);
  if (q.unless && get(settings, q.unless)) return true;
  if (q.optional && (settings.env[q.name] ?? settings.dotenv[q.name]) === '') return true;
  return value !== undefined && problem(settings, q, value) === undefined;
}
const applies = (settings: Settings, q: Question): boolean => !fixed(settings, q.name) && q.needs.every(name => on(settings, name))
  && (settings.kinds.get(q.name) !== 'list' || choices(settings, q.name).length > 0) && (q.name !== 'VIDEO_ENABLED' || !untouched(settings));
const untouched = (settings: Settings): boolean => !PLATFORM_SWITCHES.some(name => on(settings, name));

export interface Pending { questions: string[]; convertible: number }

/** What `setup` would do: settings nobody has decided on yet, and settings still in `.env`. */
export function pendingSetup(env: NodeJS.ProcessEnv = process.env): Pending {
  const settings = gather(env);
  return {
    questions: QUESTIONS.filter(q => applies(settings, q) && !answered(settings, q)).map(q => q.name),
    convertible: Object.keys(settings.dotenv).filter(name => settings.kinds.has(name)).length,
  };
}

const yes = (answer: string, fallback: boolean): boolean | undefined => !answer ? fallback : /^(y|yes|true|是|好|要)$/i.test(answer) ? true : /^(n|no|false|否|不|不要)$/i.test(answer) ? false : undefined;

export async function confirm(terminal: Terminal, text: string, fallback: boolean): Promise<boolean> {
  for (;;) {
    terminal.say(`${text}（${fallback ? 'Y/n' : 'y/N'}）`);
    const answer = yes((await terminal.ask()).trim(), fallback);
    if (answer !== undefined) return answer;
    terminal.say('請回答 y 或 n');
  }
}

async function put(terminal: Terminal, settings: Settings, q: Question): Promise<void> {
  const kind = settings.kinds.get(q.name)!, old = get(settings, q.name), current = old !== undefined && !problem(settings, q, old) ? old : undefined;
  if (kind === 'switch') { settings.values.set(q.name, String(await confirm(terminal, q.text, (current ?? q.fallback) === 'true'))); return; }
  const usable = kind === 'list' ? choices(settings, q.name) : [];
  const suggested = items(old ?? q.fallback).filter(item => usable.includes(item));
  // X is never put in the list for the owner: posting there is a risk they have to take themselves.
  const defaults = suggested.length || (q.name === 'DESTINATIONS' && old !== undefined) ? suggested : usable.filter(item => item !== 'x');
  const fallback = current ?? (kind === 'list' ? defaults.join(',') : q.fallback ?? '');
  const keep = q.secret && current ? '按 Enter 沿用已填的' : fallback ? `按 Enter 用 ${fallback}` : '';
  const how = kind === 'list' ? `可填 ${usable.join(',')}；all 是全部${q.name === 'SOURCES' ? '' : '，none 是都不要'}` : '';
  const unavailable = kind === 'list' ? missing(settings, q.name) : '';
  if (unavailable) terminal.say(unavailable);
  for (;;) {
    terminal.say(`${q.text}${how || keep ? `（${[how, keep].filter(Boolean).join('；')}）` : ''}`);
    const typed = (await terminal.ask(q.secret)).trim(), answer = kind === 'list' ? typed.toLowerCase().replace(/[\s,，、]+/g, ',') : q.secret ? typed : typed.replace(/^@/, '');
    const value = !answer ? fallback : kind !== 'list' ? answer : answer === 'all' ? usable.join(',') : answer === 'none' ? '' : [...new Set(items(answer))].join(',');
    const wrong = problem(settings, q, value);
    if (!wrong) { settings.values.set(q.name, value); return; }
    terminal.say(`${wrong}。請再填一次。`);
  }
}

function keyOf(name: string): string[] {
  const [, section, key] = /^(X|BLUESKY|SHARKEY|TELEGRAM|ARGON|VIDEO)_(.+)$/.exec(name) ?? [];
  return section ? [section.toLowerCase(), key!.toLowerCase()] : [name.toLowerCase()];
}

/** Set one value in a TOML text, keeping its comments and layout. Unusual layouts are the caller's to notice. */
function setLine(source: string, key: string[], value: string | number | boolean | string[]): string {
  const name = key.at(-1)!, section = key.slice(0, -1).join('.'), line = stringify({ [name]: value }).trim();
  const lines = source.split('\n');
  let start = 0;
  if (section) {
    start = lines.findIndex(text => text.replace(/#.*/, '').trim() === `[${section}]`) + 1;
    if (!start) return `${source.trimEnd()}\n\n[${section}]\n${line}\n`.trimStart();
  }
  const next = lines.findIndex((text, i) => i >= start && /^\s*\[/.test(text)), end = next < 0 ? lines.length : next;
  const assignment = new RegExp(`^\\s*${name}\\s*=\\s*(?:"(?:[^"\\\\]|\\\\.)*"|'[^']*'|\\[[^\\]]*\\]|[^\\s#]+)?(\\s*#.*)?`);
  let last = start - 1;
  for (let i = start; i < end; i++) {
    const found = assignment.exec(lines[i]!);
    if (found) { lines[i] = line + (found[1] ?? ''); return lines.join('\n'); }
    if (/^\s*[^#\s]/.test(lines[i]!)) last = i;
  }
  lines.splice(last + 1, 0, line);
  return lines.join('\n');
}

/** The file with these settings in it, checked by reading it back. */
function render(settings: Settings, path: string, old: string | undefined, template: string): string {
  for (const base of old === undefined ? [template] : [old, template]) {
    const spelled = parseConfig(base, path).settings;
    let source = base;
    for (const [name, value] of settings.values) {
      const kind = settings.kinds.get(name);
      if (!kind || spelled.get(name)?.value === value) continue;
      const typed = kind === 'switch' ? value === 'true' : kind === 'number' ? Number(value) : kind === 'list' ? items(value) : value;
      source = setLine(source, spelled.get(name)?.key.split('.') ?? keyOf(name), typed);
    }
    try {
      const written = parseConfig(source, path).settings;
      if ([...settings.values].every(([name, value]) => !settings.kinds.has(name) || written.get(name)?.value === (settings.kinds.get(name) === 'list' ? items(value).join(',') : settings.kinds.get(name) === 'number' ? String(Number(value)) : value))) return source;
    } catch { /* a layout the line editor cannot handle: start from the template */ }
  }
  throw new Error(`Could not write the settings to ${path}; nothing was changed`);
}

function currentFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || !(stat.mode & 0o222)) throw new Error(`Refusing to replace a linked, special or read-only file: ${path}`);
  return readFileSync(path, 'utf8');
}

/** Prepare each private file before replacing either input. The original .env stays active until the final rename. */
function save(path: string, source: string, old: string | undefined, dotenv: string, rest: string): string | undefined {
  const backup = dotenv ? (existsSync('.env.bak') ? `.env.${Date.now()}.bak` : '.env.bak') : undefined;
  const staged = new Set<string>();
  const stage = (name: string, content: string): void => {
    const fd = openSync(name, 'wx', 0o600);
    staged.add(name);
    try { writeFileSync(fd, content); } finally { closeSync(fd); }
  };
  const install = (name: string): void => {
    renameSync(`${name}.new`, name);
    staged.delete(`${name}.new`);
  };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (old !== undefined) {
      currentFile(`${path}.bak`);
      stage(`${path}.bak.new`, old);
    }
    stage(`${path}.new`, source);
    if (rest) stage('.env.new', rest);
    if (backup) stage(backup, dotenv);
    if (old !== undefined) install(`${path}.bak`);
    install(path);
    if (backup) {
      try {
        if (rest) install('.env');
        else rmSync('.env');
      } catch (error) {
        if (old !== undefined) renameSync(`${path}.bak`, path);
        else rmSync(path);
        throw error;
      }
      staged.delete(backup);
    }
    return backup;
  } finally { for (const name of staged) rmSync(name, { force: true }); }
}

/** Move `.env` into wherry.toml and ask about what is still open; with `all`, about everything. Nothing is written until the end. */
export async function setup(terminal: Terminal, options: { env?: NodeJS.ProcessEnv; all?: boolean; agreed?: boolean } = {}): Promise<boolean> {
  const { env = process.env, all = false, agreed = false } = options, settings = gather(env);
  const moved = Object.keys(settings.dotenv).filter(name => settings.kinds.has(name));
  // A DATA_DIR that is about to leave `.env` cannot be what leads to the file.
  const path = configPath({ WHERRY_CONFIG: env.WHERRY_CONFIG ?? settings.dotenv.WHERRY_CONFIG, DATA_DIR: env.DATA_DIR });
  if (path === resolve('.env')) throw new Error('WHERRY_CONFIG must name a different file from .env');
  const initial = currentFile(path);
  if (moved.length) {
    const container = settings.dotenv.HOST === '0.0.0.0';
    terminal.say(`找到 .env，裡面有 ${moved.length} 個 Wherry 的設定，會搬到 ${path}，原檔會留下備份。`);
    if (container) terminal.say('這份 .env 看起來是給 Docker 用的。搬走之後容器就讀不到這些設定，建議選 n，改在容器裡執行 setup（見 docs/configuration.md）。');
    if ((container || !agreed) && !await confirm(terminal, '要繼續嗎？', !container)) { terminal.say('沒有改動任何檔案。'); return false; }
  }
  for (const note of settings.notes) terminal.say(note);

  const turnedOn = new Set<string>(), asked: string[] = [];
  let turnedOff = false;
  for (const q of QUESTIONS) {
    if (turnedOff && settings.kinds.get(q.name) === 'list' && !fixed(settings, q.name) && !choices(settings, q.name).length) {
      settings.values.set(q.name, q.fallback ?? '');
    }
    if (!applies(settings, q)) continue;
    const reopened = q.needs.some(name => turnedOn.has(name)) || (settings.kinds.get(q.name) === 'list' && turnedOn.size > 0);
    if (answered(settings, q) && !all && !reopened) continue;
    const before = get(settings, q.name);
    terminal.say('');
    await put(terminal, settings, q);
    asked.push(q.name);
    if (settings.kinds.get(q.name) !== 'switch' || q.name === 'VIDEO_ENABLED') continue;
    if (on(settings, q.name) && before !== 'true') turnedOn.add(q.name);
    if (!on(settings, q.name) && before === 'true') turnedOff = true;
  }
  if (!asked.length && !moved.length) {
    terminal.say(untouched(settings) ? '目前沒有啟用任何平台。要選擇平台，請用 setup --all。' : '沒有還沒決定的設定。要全部重新走一遍，請用 setup --all。');
    return false;
  }

  const example = new URL('../wherry.example.toml', import.meta.url);
  if (currentFile(path) !== initial || (moved.length && currentFile('.env') !== settings.dotSource)) throw new Error('Settings changed during setup; run setup again');
  const source = render(settings, path, initial, existsSync(example) ? readFileSync(example, 'utf8') : '');
  // Only what cannot work is refused here, before any file is touched.
  const config = loadConfig(env, parseConfig(source, path));
  const rest = moved.length ? Object.entries(settings.dotenv).filter(([name]) => !settings.kinds.has(name)) : [];
  const remaining = rest.map(([name, value = '']) => {
    const quote = ["'", '`', '"'].find(q => !value.includes(q)) ?? '';
    return `${name}=${quote}${value}${quote}\n`;
  }).join('');
  const checked = parseEnv(remaining);
  if (Object.keys(checked).length !== rest.length || rest.some(([key, value]) => checked[key] !== value)) throw new Error('Could not preserve unrelated .env settings; nothing was changed');
  const backup = save(path, source, initial, moved.length ? settings.dotSource : '', remaining);
  terminal.say('');
  terminal.say(`已寫入 ${path}。`);
  if (backup) terminal.say(`原本的 .env 已備份為 ${backup}，確認沒問題後可以刪掉（裡面有密碼）。${rest.length ? '其他變數仍留在 .env。' : ''}`);
  const overridden = QUESTIONS.filter(q => fixed(settings, q.name)).map(q => q.name);
  if (overridden.length) terminal.say(`這些由環境變數決定，這裡改不了：${overridden.join('、')}`);
  const names = (list: string[]): string => list.map(platform => PLATFORM_NAMES[platform]).join('、') || '（沒有）';
  terminal.say(`同步：${names(config.sources.filter(platform => config[platform].enabled))} → ${names(config.destinations)}`);
  if (config.x.enabled && !existsSync(config.x.profileDir)) terminal.say('下一步：執行 login 登入 X。');
  if (config.mode === 'preview') terminal.say('目前是預覽模式，不會真的發文。確認沒問題後，把 app_mode 改成 "live"，並換一個新的 data_dir。');
  return true;
}

/** The real terminal. Closing it (Ctrl+C, Ctrl+D) stops the setup before anything is written. */
export function openTerminal(): Terminal & { close(): void } {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  let reader: ReturnType<typeof createInterface> | undefined;
  return {
    say: text => { process.stdout.write(`${text}\n`); },
    ask: async (secret = false) => {
      // A new reader also discards cut text that Ctrl+Y could reveal at the next prompt.
      reader = createInterface({ input: process.stdin, output: secret ? muted : process.stdout, terminal: true });
      if (secret) process.stdout.write('> ');
      const closed = new Promise<never>((_resolve, reject) => { reader!.once('close', reject); });
      try { return await Promise.race([reader.question(secret ? '' : '> '), closed]); }
      catch { throw new Error('Setup stopped; nothing was changed'); }
      finally { reader.close(); if (secret) process.stdout.write('\n'); }
    },
    close: () => reader?.close(),
  };
}
