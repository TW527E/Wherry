import { resolve } from 'node:path';
import type { ConfigFile } from './config-file.js';
import { BROWSER_CHOICES } from './platforms/browser.js';
import { BLUESKY_SENSITIVE_LABELS, DEFAULT_BLUESKY_SENSITIVE_LABEL } from './content-warning.js';
import { similarity } from './text.js';
import { PLATFORMS, type Destination, type SensitiveLabel } from './types.js';

export const DEFAULT_SHARKEY_SIGNATURE = '?[{platform} 原文]({url})';
export const DEFAULT_ARGON_SIGNATURE = '<!-- wp:paragraph --><p><a href="{url}" target="_blank" rel="noopener">{platform} 原文</a></p><!-- /wp:paragraph -->';

export interface AppConfig {
  dataDir: string;
  databasePath: string;
  mode: 'preview' | 'live';
  host: string;
  port: number;
  webToken: string;
  pollSeconds: number;
  threadWindowSeconds: number;
  settleSeconds: number;
  sourceFreshnessSeconds: number;
  maxImageBytes: number;
  maxDownloadBytes: number;
  maxAttempts: number;
  destinations: Destination[];
  /** Platforms whose own posts are synced to every other destination. */
  sources: Destination[];
  x: { enabled: boolean; publish: boolean; publishDailyLimit: number; handle: string; profileDir: string; browser: string; executablePath: string; headless: boolean; maxPages: number; sessionFile: string; sandbox: boolean };
  media: { video: boolean; ffmpegPath: string; ffprobePath: string };
  bluesky: { enabled: boolean; identifier: string; appPassword: string; serviceUrl: string; publicUrl: string; sensitiveLabel: SensitiveLabel };
  sharkey: { enabled: boolean; baseUrl: string; token: string; userId: string; username: string; signature: string; driveFolder: string; uploadName: string };
  telegram: { enabled: boolean; token: string; ownerId: string; privateChatId: string; publicChatId: string; pollCommands: boolean };
  argon: { enabled: boolean; baseUrl: string; username: string; appPassword: string; signature: string };
}

/** `exact` is text in which an empty value means something else than leaving it out. */
export type SettingKind = 'text' | 'exact' | 'switch' | 'number' | 'list';

/** Every setting there is, by environment name. */
export function settingKinds(): Map<string, SettingKind> {
  const kinds = new Map<string, SettingKind>();
  loadConfig({}, undefined, kinds);
  return kinds;
}

/** A misspelled name would otherwise look like a setting that does nothing. */
export function checkNames(file: ConfigFile, known: ReadonlyMap<string, SettingKind>): void {
  for (const [name, { key, list }] of file.settings) {
    if (list && known.has(name) && known.get(name) !== 'list') throw new Error(`${name} cannot be a list`);
    if (known.has(name)) continue;
    const [closest] = [...known.keys()].map(other => ({ other, score: similarity(name, other) })).sort((a, b) => b.score - a.score);
    throw new Error(`${file.path}: unknown setting ${key}${closest && closest.score >= 0.4 ? `; did you mean ${closest.other}?` : ''}`);
  }
}

/** The environment wins over the file, so a server can keep its secrets or its paths out of it. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env, file?: ConfigFile, known = new Map<string, SettingKind>()): AppConfig {
  const read = (name: string, kind: SettingKind = 'exact'): string | undefined => { known.set(name, kind); return env[name] ?? file?.settings.get(name)?.value; };
  /** An empty value counts as not set. */
  const text = (name: string, fallback = '', kind: SettingKind = 'text'): string => read(name, kind) || file?.settings.get(name)?.value || fallback;
  const bool = (name: string, fallback: boolean): boolean => {
    const value = read(name, 'switch') ?? String(fallback);
    if (value !== 'true' && value !== 'false') throw new Error(`${name} must be true or false`);
    return value === 'true';
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const value = Number(read(name, 'number') ?? fallback);
    if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be a whole number from ${min} to ${max}`);
    return value;
  };
  const choice = <T extends string>(name: string, value: string, options: readonly T[]): T => {
    const found = options.find(option => option === value);
    if (!found) throw new Error(`${name} must be one of: ${options.join(', ')}`);
    return found;
  };
  const platforms = (name: string, fallback = ''): Destination[] => {
    // An empty list in the file means none. An empty SOURCES in the environment has always meant the default.
    const list = name === 'DESTINATIONS' ? read(name, 'list') ?? '' : read(name, 'list') || (file?.settings.get(name)?.list ? file.settings.get(name)!.value : text(name, fallback, 'list'));
    return [...new Set(list.split(',').map(s => s.trim()).filter(Boolean).map(value => choice(name, value, PLATFORMS)))];
  };
  const dataDir = resolve(text('DATA_DIR', 'data'));
  const config: AppConfig = {
    dataDir,
    databasePath: resolve(dataDir, 'crosspost.sqlite'),
    mode: choice('APP_MODE', text('APP_MODE', 'preview'), ['preview', 'live']),
    host: text('HOST', '127.0.0.1'),
    port: integer('PORT', 3000, 1, 65535),
    webToken: text('WEB_TOKEN'),
    pollSeconds: integer('POLL_SECONDS', 120, 30, 86400),
    threadWindowSeconds: integer('THREAD_WINDOW_SECONDS', 600, 30, 3600),
    settleSeconds: integer('THREAD_SETTLE_SECONDS', 180, 30, 1800),
    sourceFreshnessSeconds: integer('SOURCE_FRESHNESS_SECONDS', 300, 30, 3600),
    maxImageBytes: 2_000_000,
    maxDownloadBytes: integer('MAX_DOWNLOAD_BYTES', 20_000_000, 1_000, 100_000_000),
    maxAttempts: integer('MAX_ATTEMPTS', 5, 1, 20),
    destinations: platforms('DESTINATIONS'),
    sources: platforms('SOURCES', 'x'),
    x: {
      enabled: bool('X_ENABLED', false), publish: bool('X_PUBLISH', false), publishDailyLimit: integer('X_PUBLISH_DAILY_LIMIT', 20, 1, 100), handle: text('X_HANDLE'),
      profileDir: resolve(text('X_PROFILE_DIR', `${dataDir}/x-profile`)),
      browser: choice('X_BROWSER', text('X_BROWSER', 'auto').trim().toLowerCase(), BROWSER_CHOICES),
      executablePath: text('CHROMIUM_PATH'), headless: bool('X_HEADLESS', true),
      maxPages: integer('X_MAX_PAGES', 4, 1, 10),
      sessionFile: resolve(text('X_SESSION_FILE', `${dataDir}/x-session.json`)),
      // Chromium's sandbox cannot start as root on Linux.
      sandbox: bool('X_SANDBOX', !(process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0)),
    },
    media: { video: bool('VIDEO_ENABLED', false), ffmpegPath: text('FFMPEG_PATH', 'ffmpeg'), ffprobePath: text('FFPROBE_PATH', 'ffprobe') },
    bluesky: {
      enabled: bool('BLUESKY_ENABLED', false), identifier: text('BLUESKY_IDENTIFIER'),
      appPassword: text('BLUESKY_APP_PASSWORD'), serviceUrl: text('BLUESKY_SERVICE_URL', 'https://bsky.social'),
      publicUrl: 'https://public.api.bsky.app',
      sensitiveLabel: choice('BLUESKY_SENSITIVE_LABEL', read('BLUESKY_SENSITIVE_LABEL') ?? DEFAULT_BLUESKY_SENSITIVE_LABEL, BLUESKY_SENSITIVE_LABELS),
    },
    sharkey: {
      enabled: bool('SHARKEY_ENABLED', false), baseUrl: text('SHARKEY_URL', 'https://dvd.chat'),
      token: text('SHARKEY_TOKEN'), userId: text('SHARKEY_USER_ID'), username: text('SHARKEY_USERNAME'),
      // Empty string explicitly disables the signature/folder; unset keeps the default.
      signature: read('SHARKEY_SIGNATURE') ?? DEFAULT_SHARKEY_SIGNATURE,
      driveFolder: (read('SHARKEY_DRIVE_FOLDER') ?? 'Wherry').trim(),
      uploadName: (read('SHARKEY_UPLOAD_NAME') ?? 'Wherry_{timestamp}-{index}.{ext}').trim(),
    },
    telegram: {
      enabled: bool('TELEGRAM_ENABLED', false), token: text('TELEGRAM_BOT_TOKEN'),
      ownerId: text('TELEGRAM_OWNER_ID'), privateChatId: text('TELEGRAM_PRIVATE_CHAT_ID') || text('TELEGRAM_OWNER_ID'),
      publicChatId: text('TELEGRAM_PUBLIC_CHAT_ID'), pollCommands: bool('TELEGRAM_POLL_COMMANDS', false),
    },
    argon: {
      enabled: bool('ARGON_ENABLED', false), baseUrl: text('ARGON_URL').trim().replace(/\/+$/, ''),
      username: text('ARGON_USERNAME'), appPassword: text('ARGON_APP_PASSWORD'),
      signature: read('ARGON_SIGNATURE') ?? DEFAULT_ARGON_SIGNATURE,
    },
  };
  if (file) checkNames(file, known);
  if (config.host !== '127.0.0.1' && config.host !== '::1' && config.webToken.length < 32) {
    throw new Error('WEB_TOKEN must have at least 32 characters when binding outside loopback');
  }
  if (config.destinations.includes('bluesky') && !config.bluesky.enabled) {
    throw new Error('DESTINATIONS includes bluesky, so BLUESKY_ENABLED must also be true (mirror detection requires observing that account)');
  }
  if (config.destinations.includes('sharkey') && !config.sharkey.enabled) {
    throw new Error('DESTINATIONS includes sharkey, so SHARKEY_ENABLED must also be true (mirror detection requires observing that account)');
  }
  if (config.destinations.includes('argon') && !config.argon.enabled) {
    throw new Error('DESTINATIONS includes argon, so ARGON_ENABLED must also be true');
  }
  if (config.destinations.includes('x') && !(config.x.enabled && config.x.publish)) {
    throw new Error('DESTINATIONS includes x, so X_ENABLED and X_PUBLISH must also be true. X forbids scripting its website and may permanently suspend the account; read the X section of the README before turning this on');
  }
  // X alone is the default and stays quiet until X_ENABLED; any other choice was made by hand and has to be readable.
  for (const source of config.sources.join() === 'x' ? [] : config.sources) {
    if (!config[source].enabled) throw new Error(`SOURCES includes ${source}, so ${source.toUpperCase()}_ENABLED must also be true`);
  }
  if (config.sources.includes('telegram') && !(config.telegram.pollCommands && config.telegram.publicChatId)) {
    throw new Error('SOURCES includes telegram, so TELEGRAM_POLL_COMMANDS must be true and TELEGRAM_PUBLIC_CHAT_ID must name the channel to read');
  }
  if (config.argon.enabled) {
    let url: URL | undefined;
    try { url = new URL(config.argon.baseUrl); } catch { /* reported below */ }
    if (!url || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
      throw new Error('ARGON_URL must be the HTTPS address of the WordPress site, e.g. https://blog.example.com');
    }
  }
  if (config.sharkey.enabled) {
    const sample = config.sharkey.uploadName.replaceAll('{timestamp}', '20260921T153000Z').replaceAll('{index}', '0').replaceAll('{ext}', 'jpg');
    if (!sample || !/^[A-Za-z0-9_.-]+$/.test(sample)) {
      throw new Error('SHARKEY_UPLOAD_NAME must resolve to a name using only letters, digits, _, . and - (allowed placeholders: {timestamp}, {index}, {ext})');
    }
  }
  if (config.x.enabled && !/^[A-Za-z0-9_]{1,15}$/.test(config.x.handle)) throw new Error('Set a valid X_HANDLE before enabling X');
  if (config.x.browser === 'path' && !config.x.executablePath) throw new Error('X_BROWSER=path requires CHROMIUM_PATH');
  for (const id of [config.telegram.ownerId, config.telegram.privateChatId, config.telegram.publicChatId]) {
    if (id && !/^-?\d+$/.test(id)) throw new Error('Telegram identities must be numeric IDs, not usernames');
  }
  return config;
}
