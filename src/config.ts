import { resolve } from 'node:path';
import { z } from 'zod';
import { BROWSER_CHOICES } from './platforms/browser.js';
import { BLUESKY_SENSITIVE_LABELS, DEFAULT_BLUESKY_SENSITIVE_LABEL } from './content-warning.js';
import { PLATFORMS, type Destination, type SensitiveLabel } from './types.js';

const bool = (value: string | undefined, fallback: boolean): boolean => value === undefined ? fallback : value === 'true';
const integer = (value: string | undefined, fallback: number, min: number, max: number): number =>
  z.number().int().min(min).max(max).parse(value === undefined ? fallback : Number(value));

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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const dataDir = resolve(env.DATA_DIR || 'data');
  const platforms = (value: string): Destination[] => [...new Set(z.array(z.enum(PLATFORMS)).parse(value.split(',').map(s => s.trim()).filter(Boolean)))];
  const config: AppConfig = {
    dataDir,
    databasePath: resolve(dataDir, 'crosspost.sqlite'),
    mode: z.enum(['preview', 'live']).parse(env.APP_MODE || 'preview'),
    host: env.HOST || '127.0.0.1',
    port: integer(env.PORT, 3000, 1, 65535),
    webToken: env.WEB_TOKEN || '',
    pollSeconds: integer(env.POLL_SECONDS, 120, 30, 86400),
    threadWindowSeconds: integer(env.THREAD_WINDOW_SECONDS, 600, 30, 3600),
    settleSeconds: integer(env.THREAD_SETTLE_SECONDS, 180, 30, 1800),
    sourceFreshnessSeconds: integer(env.SOURCE_FRESHNESS_SECONDS, 300, 30, 3600),
    maxImageBytes: 2_000_000,
    maxDownloadBytes: integer(env.MAX_DOWNLOAD_BYTES, 20_000_000, 1_000, 100_000_000),
    maxAttempts: integer(env.MAX_ATTEMPTS, 5, 1, 20),
    destinations: platforms(env.DESTINATIONS || ''),
    sources: platforms(env.SOURCES || 'x'),
    x: {
      enabled: bool(env.X_ENABLED, false), publish: bool(env.X_PUBLISH, false), publishDailyLimit: integer(env.X_PUBLISH_DAILY_LIMIT, 20, 1, 100), handle: env.X_HANDLE || '',
      profileDir: resolve(env.X_PROFILE_DIR || `${dataDir}/x-profile`),
      browser: (env.X_BROWSER || 'auto').trim().toLowerCase(),
      executablePath: env.CHROMIUM_PATH || '', headless: bool(env.X_HEADLESS, true),
      maxPages: integer(env.X_MAX_PAGES, 4, 1, 10),
      sessionFile: resolve(env.X_SESSION_FILE || `${dataDir}/x-session.json`),
      // Chromium's sandbox cannot start as root on Linux.
      sandbox: bool(env.X_SANDBOX, !(process.platform === 'linux' && typeof process.getuid === 'function' && process.getuid() === 0)),
    },
    media: { video: bool(env.VIDEO_ENABLED, false), ffmpegPath: env.FFMPEG_PATH || 'ffmpeg', ffprobePath: env.FFPROBE_PATH || 'ffprobe' },
    bluesky: {
      enabled: bool(env.BLUESKY_ENABLED, false), identifier: env.BLUESKY_IDENTIFIER || '',
      appPassword: env.BLUESKY_APP_PASSWORD || '', serviceUrl: env.BLUESKY_SERVICE_URL || 'https://bsky.social',
      publicUrl: 'https://public.api.bsky.app',
      sensitiveLabel: z.enum(BLUESKY_SENSITIVE_LABELS).parse(env.BLUESKY_SENSITIVE_LABEL ?? DEFAULT_BLUESKY_SENSITIVE_LABEL),
    },
    sharkey: {
      enabled: bool(env.SHARKEY_ENABLED, false), baseUrl: env.SHARKEY_URL || 'https://dvd.chat',
      token: env.SHARKEY_TOKEN || '', userId: env.SHARKEY_USER_ID || '', username: env.SHARKEY_USERNAME || '',
      // Empty string explicitly disables the signature/folder; unset keeps the default.
      signature: env.SHARKEY_SIGNATURE ?? DEFAULT_SHARKEY_SIGNATURE,
      driveFolder: (env.SHARKEY_DRIVE_FOLDER ?? 'Wherry').trim(),
      uploadName: (env.SHARKEY_UPLOAD_NAME ?? 'Wherry_{timestamp}-{index}.{ext}').trim(),
    },
    telegram: {
      enabled: bool(env.TELEGRAM_ENABLED, false), token: env.TELEGRAM_BOT_TOKEN || '',
      ownerId: env.TELEGRAM_OWNER_ID || '', privateChatId: env.TELEGRAM_PRIVATE_CHAT_ID || env.TELEGRAM_OWNER_ID || '',
      publicChatId: env.TELEGRAM_PUBLIC_CHAT_ID || '', pollCommands: bool(env.TELEGRAM_POLL_COMMANDS, false),
    },
    argon: {
      enabled: bool(env.ARGON_ENABLED, false), baseUrl: (env.ARGON_URL || '').trim().replace(/\/+$/, ''),
      username: env.ARGON_USERNAME || '', appPassword: env.ARGON_APP_PASSWORD || '',
      signature: env.ARGON_SIGNATURE ?? DEFAULT_ARGON_SIGNATURE,
    },
  };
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
  // Unset means X alone, which stays quiet until X_ENABLED; a platform named by hand has to be readable.
  for (const source of env.SOURCES ? config.sources : []) {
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
  if (!(BROWSER_CHOICES as readonly string[]).includes(config.x.browser)) throw new Error(`X_BROWSER must be one of: ${BROWSER_CHOICES.join(', ')}`);
  if (config.x.browser === 'path' && !config.x.executablePath) throw new Error('X_BROWSER=path requires CHROMIUM_PATH');
  for (const id of [config.telegram.ownerId, config.telegram.privateChatId, config.telegram.publicChatId]) {
    if (id && !/^-?\d+$/.test(id)) throw new Error('Telegram identities must be numeric IDs, not usernames');
  }
  return config;
}
