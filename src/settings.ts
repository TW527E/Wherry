import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { stringify } from 'smol-toml';
import { configPath, parseConfig, readConfigFile, readDotenv, type ConfigFile } from './config-file.js';
import { checkNames, DEFAULT_ARGON_SIGNATURE, DEFAULT_SHARKEY_SIGNATURE, loadConfig, settingKinds, type AppConfig, type SettingKind } from './config.js';
import { BLUESKY_SENSITIVE_LABELS, DEFAULT_BLUESKY_SENSITIVE_LABEL } from './content-warning.js';
import { PLATFORMS } from './types.js';

export interface Setting {
  name: string;
  /** What it is called in a list, and what is asked for it. */
  label: string;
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
  /** The only values it takes. */
  options?: Readonly<Record<string, string>>;
  /** Its default works for everyone, so nobody is asked; the bot offers it. */
  extra?: boolean;
}

const https = { valid: /^https:\/\/[^\s?#@]+$/, hint: '要填 https:// 開頭的網址' };
const chatId = { valid: /^-?\d+$/, hint: '要填數字 ID，不是 @名稱' };

/** Changing a site or account always requires its own credentials. */
export const PASSWORD_OF: Readonly<Record<string, string>> = {
  BLUESKY_IDENTIFIER: 'BLUESKY_APP_PASSWORD', BLUESKY_SERVICE_URL: 'BLUESKY_APP_PASSWORD',
  SHARKEY_URL: 'SHARKEY_TOKEN', SHARKEY_USERNAME: 'SHARKEY_TOKEN', SHARKEY_USER_ID: 'SHARKEY_TOKEN',
  ARGON_URL: 'ARGON_APP_PASSWORD', ARGON_USERNAME: 'ARGON_APP_PASSWORD',
};

/** Everything that can be changed while Wherry runs. What ties it to its machine (paths, browser, port, the bot itself) is left to the file. */
export const SETTINGS: readonly Setting[] = [
  { name: 'X_ENABLED', label: '使用 X', text: '要讀取你在 X 的貼文嗎？（用登入過的瀏覽器讀）', needs: [] },
  { name: 'X_HANDLE', label: '帳號', text: '你的 X 帳號', needs: ['X_ENABLED'], valid: /^[A-Za-z0-9_]{1,15}$/, hint: '1–15 個英數字或底線，不含 @' },
  { name: 'X_PUBLISH', label: '自動發文到 X', text: '要讓程式自動發文到 X 嗎？X 禁止這種自動操作，帳號可能被永久停用。', needs: ['X_ENABLED'] },
  { name: 'X_PUBLISH_DAILY_LIMIT', label: '一天最多發幾則', text: '一天最多自動發幾則到 X？', needs: ['X_ENABLED', 'X_PUBLISH'], fallback: '20', valid: /^([1-9]\d?|100)$/, hint: '1–100' },
  { name: 'X_MAX_PAGES', label: '每次往回讀幾頁', text: '每次檢查 X 時往回捲幾輪？貼文多、常漏讀時調高。', needs: ['X_ENABLED'], fallback: '4', hint: '1–10', extra: true },
  { name: 'BLUESKY_ENABLED', label: '使用 Bluesky', text: '要使用 Bluesky 嗎？', needs: [] },
  { name: 'BLUESKY_IDENTIFIER', label: '帳號', text: '你的 Bluesky 帳號，例如 me.bsky.social', needs: ['BLUESKY_ENABLED'], valid: /^\S+$/, hint: '不能有空白' },
  { name: 'BLUESKY_APP_PASSWORD', label: '應用程式密碼', text: 'Bluesky 的應用程式密碼（在 https://bsky.app/settings/app-passwords 建立，不是主密碼）', needs: ['BLUESKY_ENABLED'], secret: true },
  { name: 'BLUESKY_SERVICE_URL', label: '登入伺服器', text: '登入 Bluesky 用的伺服器；自架 PDS 才需要改', needs: ['BLUESKY_ENABLED'], fallback: 'https://bsky.social', ...https, extra: true },
  { name: 'BLUESKY_SENSITIVE_LABEL', label: '敏感內容標籤', text: '原文只標了「敏感」、沒說是哪一種時，在 Bluesky 標成什麼？', needs: ['BLUESKY_ENABLED'], fallback: DEFAULT_BLUESKY_SENSITIVE_LABEL, options: { 'graphic-media': '血腥／暴力', porn: '成人性內容', sexual: '性暗示', nudity: '裸露' } satisfies Record<(typeof BLUESKY_SENSITIVE_LABELS)[number], string>, extra: true },
  { name: 'SHARKEY_ENABLED', label: '使用 Sharkey', text: '要使用 Sharkey 嗎？', needs: [] },
  { name: 'SHARKEY_URL', label: '網站', text: '你的 Sharkey 網站', needs: ['SHARKEY_ENABLED'], fallback: 'https://dvd.chat', ...https },
  { name: 'SHARKEY_USERNAME', label: '帳號', text: '你在那裡的帳號', needs: ['SHARKEY_ENABLED'], optional: true, unless: 'SHARKEY_USER_ID', valid: /^\w+$/, hint: '只要帳號名，不含 @ 和網站' },
  { name: 'SHARKEY_TOKEN', label: '存取權杖', text: 'Sharkey 的存取權杖（設定 → API，需要 write:notes、read:drive、write:drive）', needs: ['SHARKEY_ENABLED'], secret: true },
  { name: 'SHARKEY_USER_ID', label: '帳號 ID', text: '你的 Sharkey 帳號 ID；填了帳號名就不需要', needs: ['SHARKEY_ENABLED'], optional: true, valid: /^\w+$/, hint: '只有英數字', extra: true },
  { name: 'SHARKEY_SIGNATURE', label: '署名', text: '附在每則貼文底部的文字；{url} 是原文連結，{platform} 是原平台名稱', needs: ['SHARKEY_ENABLED'], optional: true, fallback: DEFAULT_SHARKEY_SIGNATURE, extra: true },
  { name: 'SHARKEY_DRIVE_FOLDER', label: '圖片資料夾', text: '圖片放在 Drive 的哪個資料夾；空白是放在最外層', needs: ['SHARKEY_ENABLED'], optional: true, fallback: 'Wherry', extra: true },
  { name: 'SHARKEY_UPLOAD_NAME', label: '圖片檔名', text: '上傳圖片的檔名，可以用 {timestamp}、{index}、{ext}', needs: ['SHARKEY_ENABLED'], fallback: 'Wherry_{timestamp}-{index}.{ext}', valid: /^(?:[\w.-]|\{(?:timestamp|index|ext)\})+$/, hint: '只能用英數字、_ . - 和那三個代號', extra: true },
  { name: 'TELEGRAM_ENABLED', label: '使用 Telegram', text: '要使用 Telegram 嗎？', needs: [] },
  { name: 'TELEGRAM_BOT_TOKEN', label: 'bot token', text: 'Telegram bot token（跟 @BotFather 申請）', needs: ['TELEGRAM_ENABLED'], secret: true },
  { name: 'TELEGRAM_OWNER_ID', label: '擁有者', text: '你自己的 Telegram 數字 ID；只有這個人能操作 bot', needs: ['TELEGRAM_ENABLED'], ...chatId },
  { name: 'TELEGRAM_PUBLIC_CHAT_ID', label: '頻道', text: '要發文的頻道數字 ID，通常是 -100 開頭；不發頻道就直接按 Enter', needs: ['TELEGRAM_ENABLED'], optional: true, ...chatId },
  { name: 'TELEGRAM_POLL_COMMANDS', label: '接收指令', text: '要用 Telegram 下指令、按按鈕嗎？（把頻道的貼文同步出去也需要這個）', needs: ['TELEGRAM_ENABLED'], fallback: 'true' },
  { name: 'ARGON_ENABLED', label: '使用說說', text: '要使用 WordPress Argon 主題的「說說」嗎？', needs: [] },
  { name: 'ARGON_URL', label: '網站', text: '你的 WordPress 網站', needs: ['ARGON_ENABLED'], ...https },
  { name: 'ARGON_USERNAME', label: '帳號', text: '發文用的 WordPress 帳號', needs: ['ARGON_ENABLED'] },
  { name: 'ARGON_APP_PASSWORD', label: '應用程式密碼', text: '那個帳號的應用程式密碼（使用者 → 個人資料 → 應用程式密碼，不是登入密碼）', needs: ['ARGON_ENABLED'], secret: true },
  { name: 'ARGON_SIGNATURE', label: '原文連結', text: '附在每則說說底部的 HTML；{url} 是原文連結，{platform} 是原平台名稱', needs: ['ARGON_ENABLED'], optional: true, fallback: DEFAULT_ARGON_SIGNATURE, extra: true },
  { name: 'VIDEO_ENABLED', label: '同步影片', text: '要同步影片嗎？（需要先安裝 ffmpeg）', needs: [] },
  { name: 'POLL_SECONDS', label: '多久檢查一次', text: '每隔幾秒檢查一次新貼文？', needs: [], fallback: '120', hint: '30–86400 的整數', extra: true },
  { name: 'THREAD_WINDOW_SECONDS', label: '串文收集時間', text: '發文後幾秒內的自回覆算同一串？', needs: [], fallback: '600', hint: '30–3600 的整數', extra: true },
  { name: 'THREAD_SETTLE_SECONDS', label: '發出前再等', text: '串文收齊後，再等幾秒才發出去？', needs: [], fallback: '180', hint: '30–1800 的整數', extra: true },
  { name: 'SOURCE_FRESHNESS_SECONDS', label: '資料多舊就先不發', text: '某個平台超過幾秒沒讀成功，就先不發新貼文？（怕漏看你已經手動貼過的）', needs: [], fallback: '300', hint: '30–3600 的整數', extra: true },
  { name: 'MAX_ATTEMPTS', label: '失敗重試次數', text: '暫時性的錯誤最多自動試幾次？', needs: [], fallback: '5', hint: '1–20 的整數', extra: true },
  { name: 'MAX_DOWNLOAD_BYTES', label: '媒體大小上限', text: '每個圖片或影片最大幾 bytes？20000000 是 20 MB', needs: [], fallback: '20000000', hint: '1000–100000000 的整數', extra: true },
  { name: 'SOURCES', label: '接收', text: '你在哪些平台發的文要同步出去？', needs: [], fallback: 'x' },
  { name: 'DESTINATIONS', label: '發送', text: '要同步到哪些平台？一則貼文會發到這裡除了原平台以外的每一個。', needs: [] },
];
/** What only the owner can answer. */
export const QUESTIONS = SETTINGS.filter(setting => !setting.extra);

export interface Settings {
  env: NodeJS.ProcessEnv;
  kinds: Map<string, SettingKind>;
  /** What the files say. `.env` is only read here; the environment itself cannot be changed from inside. */
  values: Map<string, string>;
  dotSource: string;
  dotenv: Record<string, string | undefined>;
  notes: string[];
}

/** What these files and this environment add up to right now. */
export function currentConfig(env: NodeJS.ProcessEnv): { config: AppConfig; file?: ConfigFile } {
  const all = { ...readDotenv().values, ...env }, file = readConfigFile(all);
  return { config: loadConfig(all, file), ...(file ? { file } : {}) };
}

export function gather(env: NodeJS.ProcessEnv): Settings {
  const kinds = settingKinds(), values = new Map<string, string>(), notes: string[] = [];
  const { source: dotSource, values: dotenv } = readDotenv();
  const file = readConfigFile({ ...dotenv, ...env });
  if (file) checkNames(file, kinds);
  // `sources = ""` is the default, `sources = []` is none.
  for (const [name, { value, list }] of file?.settings ?? []) if (value || list || name !== 'SOURCES') values.set(name, value);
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

/** Whether the environment decides this one, so no file can change it. */
export const fixed = ({ env, kinds }: Settings, name: string): boolean => env[name] !== undefined && (env[name] !== '' || name === 'DESTINATIONS' || kinds.get(name) === 'exact' || kinds.get(name) === 'switch');
export const get = (settings: Settings, name: string): string | undefined => fixed(settings, name) ? settings.env[name] : settings.values.get(name);
export const on = (settings: Settings, name: string): boolean => get(settings, name) === 'true';
export const items = (value = ''): string[] => value.split(',').map(item => item.trim()).filter(Boolean);

/** The platforms that would work in SOURCES or DESTINATIONS as things stand. */
export function choices(settings: Settings, name: string): string[] {
  return PLATFORMS.filter(platform => on(settings, `${platform.toUpperCase()}_ENABLED`)
    && (platform !== 'x' || name === 'SOURCES' || on(settings, 'X_PUBLISH'))
    && (platform !== 'telegram' || Boolean(get(settings, 'TELEGRAM_PUBLIC_CHAT_ID')) && (name !== 'SOURCES' || on(settings, 'TELEGRAM_POLL_COMMANDS'))));
}

/** Why a platform in use is missing from the choices. */
export function missing(settings: Settings, name: string): string {
  const usable = choices(settings, name), reasons: string[] = [];
  if (on(settings, 'TELEGRAM_ENABLED') && !usable.includes('telegram')) {
    reasons.push(`telegram 要先${[!get(settings, 'TELEGRAM_PUBLIC_CHAT_ID') && '填頻道 ID', name === 'SOURCES' && !on(settings, 'TELEGRAM_POLL_COMMANDS') && '開啟用 Telegram 下指令'].filter(Boolean).join('、')}`);
  }
  if (on(settings, 'X_ENABLED') && !usable.includes('x')) reasons.push('x 要先允許自動發文到 X');
  return reasons.length ? `還不能選：${reasons.join('；')}。之後可以用 setup --all 修改。` : '';
}

export function problem(settings: Settings, q: Setting, value: string): string | undefined {
  const kind = settings.kinds.get(q.name);
  if (kind === 'list') {
    const usable = choices(settings, q.name), wrong = items(value).filter(item => !usable.includes(item));
    return wrong.length ? `不能選 ${wrong.join('、')}` : undefined;
  }
  if (kind === 'switch') return value === 'true' || value === 'false' ? undefined : '請回答 y 或 n';
  if (!value) return q.optional ? undefined : '這個不能空白';
  if (q.options) return Object.hasOwn(q.options, value) ? undefined : '請選一個';
  if (kind === 'number' && !accepted(q.name, value)) return q.hint;
  return q.valid && !q.valid.test(value) ? q.hint : undefined;
}

export function answered(settings: Settings, q: Setting): boolean {
  const value = get(settings, q.name);
  if (q.unless && get(settings, q.unless)) return true;
  if (q.optional && (settings.env[q.name] ?? settings.dotenv[q.name]) === '') return true;
  return value !== undefined && problem(settings, q, value) === undefined;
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
      if (!kind || (spelled.get(name)?.value === value && !(name === 'SOURCES' && !value && !spelled.get(name)?.list))) continue;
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

/** The configuration these settings make. Throws on whatever could not work. */
function proposed(settings: Settings, path: string, old: string | undefined): { source: string; config: AppConfig } {
  const example = new URL('../wherry.example.toml', import.meta.url);
  const source = render(settings, path, old, existsSync(example) ? readFileSync(example, 'utf8') : '');
  return { source, config: loadConfig(settings.env, parseConfig(source, path)) };
}

export const inDotenv = (settings: Settings): string[] => Object.keys(settings.dotenv).filter(name => settings.kinds.has(name));

/** Where these settings are to be written, and what is there now. */
export function target(settings: Settings): { path: string; old: string | undefined } {
  const { env, dotenv } = settings;
  // A DATA_DIR that is about to leave `.env` cannot be what leads to the file.
  const path = configPath({ WHERRY_CONFIG: env.WHERRY_CONFIG ?? dotenv.WHERRY_CONFIG, DATA_DIR: env.DATA_DIR });
  if (path === resolve('.env')) throw new Error('WHERRY_CONFIG must name a different file from .env');
  return { path, old: currentFile(path) };
}

/** Try the settings out without writing anything. */
export function rehearse(settings: Settings): AppConfig {
  const { path, old } = target(settings);
  return proposed(settings, path, old).config;
}

/** Write the settings down, moving what `.env` still holds. `expected` is what the file said when the questions began. */
export function persist(settings: Settings, expected = target(settings)): { config: AppConfig; path: string; backup?: string; kept: number } {
  const { path, old } = expected, moved = inDotenv(settings);
  if (currentFile(path) !== old || (moved.length ? currentFile('.env') : readDotenv().source) !== settings.dotSource) throw new Error('Settings changed during setup; run setup again');
  // Only what cannot work is refused here, before any file is touched.
  const { source, config } = proposed(settings, path, old);
  const rest = moved.length ? Object.entries(settings.dotenv).filter(([name]) => !settings.kinds.has(name)) : [];
  const remaining = rest.map(([name, value = '']) => {
    const quote = ["'", '`', '"'].find(q => !value.includes(q)) ?? '';
    return `${name}=${quote}${value}${quote}\n`;
  }).join('');
  const checked = parseEnv(remaining);
  if (Object.keys(checked).length !== rest.length || rest.some(([key, value]) => checked[key] !== value)) throw new Error('Could not preserve unrelated .env settings; nothing was changed');
  // Until .env is retired its old password could override the new site's password.
  const prior = moved.length ? render(gather(settings.env), path, old, '') : undefined;
  const backup = save(path, source, old, moved.length ? settings.dotSource : '', remaining, prior);
  return { config, path, ...(backup ? { backup } : {}), kept: rest.length };
}

function currentFile(path: string): string | undefined {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || !(stat.mode & 0o222)) throw new Error(`Refusing to replace a linked, special or read-only file: ${path}`);
  return readFileSync(path, 'utf8');
}

/** First migrate the old settings unchanged, then apply the answers in one rename. */
function save(path: string, source: string, old: string | undefined, dotenv: string, rest: string, prior?: string): string | undefined {
  const backup = dotenv ? (existsSync('.env.bak') ? `.env.${Date.now()}.bak` : '.env.bak') : undefined;
  const staged = new Map<string, string>();
  const stage = (name: string, content: string): void => {
    const file = name !== backup && currentFile(name) !== undefined ? `${name}-${randomUUID()}` : name;
    const fd = openSync(file, 'wx', 0o600);
    staged.set(name, file);
    try { writeFileSync(fd, content); } finally { closeSync(fd); }
  };
  const install = (name: string, key = `${name}.new`): void => {
    renameSync(staged.get(key)!, name);
    staged.delete(key);
  };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    if (old !== undefined) {
      currentFile(`${path}.bak`);
      stage(`${path}.bak.new`, old);
    }
    stage(`${path}.new`, source);
    const migrating = prior !== undefined && prior !== source;
    if (migrating) stage(`${path}.migrating`, prior);
    if (rest) stage('.env.new', rest);
    if (backup) stage(backup, dotenv);
    if (old !== undefined) install(`${path}.bak`);
    install(path, migrating ? `${path}.migrating` : undefined);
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
      if (migrating) install(path);
    }
    return backup;
  } finally { for (const name of staged.values()) rmSync(name, { force: true }); }
}
