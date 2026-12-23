import { randomInt } from 'node:crypto';
import { loadConfig } from './config.js';
import { TelegramClient } from './platforms/telegram.js';
import { SafeHttp } from './security/http.js';
import { fixed, gather, get, inDotenv, on, persist, target } from './settings.js';
import { confirm, type Terminal } from './setup.js';
import type { Transport } from './types.js';

const PAIRING_MS = 10 * 60_000;
/** Without the letters and digits that look alike. */
const ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const oneTimeCode = (): string => Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** Whether the bot can already take over: it runs, knows its owner and listens. */
export function botReady(env: NodeJS.ProcessEnv): boolean {
  const settings = gather(env);
  return on(settings, 'TELEGRAM_ENABLED') && on(settings, 'TELEGRAM_POLL_COMMANDS') && Boolean(get(settings, 'TELEGRAM_BOT_TOKEN') && get(settings, 'TELEGRAM_OWNER_ID'));
}

/**
 * Sets up the Telegram bot and nothing else. Its owner is whoever opens the link shown here: anyone can write to a bot,
 * so the first message alone proves nothing.
 */
export async function pairBot(terminal: Terminal, env: NodeJS.ProcessEnv, options: { transport?: Transport; waitMs?: number } = {}): Promise<boolean> {
  const { transport = new SafeHttp(), waitMs = PAIRING_MS } = options, settings = gather(env), place = target(settings), moved = inDotenv(settings);
  const names = ['TELEGRAM_ENABLED', 'TELEGRAM_OWNER_ID', 'TELEGRAM_POLL_COMMANDS'].filter(name => fixed(settings, name) && get(settings, name) !== 'true');
  if (names.length) throw new Error(`Set in the environment: ${names.join(', ')}. Remove that there first, or set the bot up there`);
  if (moved.length) {
    terminal.say(`找到 .env，裡面有 ${moved.length} 個 Wherry 的設定，會一起搬到 ${place.path}，原檔會留下備份。`);
    if (settings.dotenv.HOST === '0.0.0.0') terminal.say('這份 .env 看起來是給 Docker 用的。搬走之後容器就讀不到這些設定，建議選 n，改在容器裡執行。');
    if (!await confirm(terminal, '要繼續嗎？', settings.dotenv.HOST !== '0.0.0.0')) { terminal.say('沒有改動任何檔案。'); return false; }
  }
  const client = (token: string, owner = ''): TelegramClient => new TelegramClient({ ...loadConfig({}).telegram, enabled: true, token, ownerId: owner, privateChatId: owner }, transport);

  const known = get(settings, 'TELEGRAM_BOT_TOKEN');
  let token = '', name = '';
  terminal.say('先在 Telegram 找 @BotFather，傳 /newbot 建立機器人，它會給你一串 token。');
  while (!name) {
    token = fixed(settings, 'TELEGRAM_BOT_TOKEN') ? known! : (await terminal.ask(`貼上 bot token${known ? '（按 Enter 沿用已填的）' : ''}`, true)).trim() || known || '';
    if (!/^\d+:[\w-]{20,}$/.test(token)) {
      if (fixed(settings, 'TELEGRAM_BOT_TOKEN')) throw new Error('TELEGRAM_BOT_TOKEN in the environment is not a bot token');
      terminal.say('這不像 bot token，格式是「數字:一串英數字」。'); continue;
    }
    try { name = await client(token).botName(); }
    catch (error) {
      if (fixed(settings, 'TELEGRAM_BOT_TOKEN')) throw error;
      terminal.say((error as { status?: number }).status === 401 ? 'Telegram 說這個 token 不對，請再貼一次。' : '連不上 Telegram，請確認網路後再貼一次。');
    }
  }

  const code = oneTimeCode();
  terminal.say('');
  terminal.say(`用你自己的 Telegram 打開這個連結，按「開始」：\n\n  https://t.me/${name}?start=${code}\n`);
  terminal.say(`也可以直接傳這串代碼給 @${name}：${code}`);
  terminal.say('傳代碼的人會成為唯一能操作這個機器人的人。等你十分鐘…');
  const bot = client(token), end = Date.now() + waitMs;
  let offset: number | undefined, owner: string | undefined;
  while (!owner) {
    if (Date.now() >= end) throw new Error('Nobody opened the link in time; nothing was changed');
    let updates;
    try { updates = await bot.getUpdates(offset, undefined, Math.min(25, Math.ceil((end - Date.now()) / 1000))); }
    catch (error) {
      const { status, transient } = error as { status?: number; transient?: boolean };
      if (status === 409) throw new Error('Another program or a webhook is receiving the messages of this bot; stop it first, or make a new bot. Nothing was changed');
      if (!transient) throw error;
      await new Promise(resolve => setTimeout(resolve, 1000));
      continue;
    }
    if (Date.now() >= end) throw new Error('Nobody opened the link in time; nothing was changed');
    for (const { update_id, message } of updates) {
      offset = update_id + 1;
      if (message?.chat.type === 'private' && !message.forward_origin && message.from && String(message.from.id) === String(message.chat.id)
        && (message.text ?? '').trim().toLowerCase().replace(/^\/start\s+/, '') === code) { owner = String(message.from.id); break; }
    }
  }

  if (fixed(settings, 'TELEGRAM_PRIVATE_CHAT_ID') && owner !== get(settings, 'TELEGRAM_PRIVATE_CHAT_ID')) throw new Error('TELEGRAM_PRIVATE_CHAT_ID in the environment does not match this owner');
  settings.values.set('TELEGRAM_ENABLED', 'true');
  if (!fixed(settings, 'TELEGRAM_BOT_TOKEN')) settings.values.set('TELEGRAM_BOT_TOKEN', token);
  settings.values.set('TELEGRAM_OWNER_ID', owner);
  settings.values.set('TELEGRAM_POLL_COMMANDS', 'true');
  // An older private chat would keep the new owner out.
  if (settings.values.get('TELEGRAM_PRIVATE_CHAT_ID')) settings.values.set('TELEGRAM_PRIVATE_CHAT_ID', owner);
  const { path, backup } = persist(settings, place);
  // Settled, so the service does not answer the code again.
  await bot.getUpdates(offset, undefined, 0).catch(() => undefined);
  terminal.say('');
  terminal.say(`✅ 接好了，已寫入 ${path}。${backup ? `原本的 .env 已備份為 ${backup}。` : ''}`);
  await client(token, owner).sendPlain('✅ 已經認得你了，這個機器人只聽你的。Wherry 啟動後，設定選單會出現在這裡。').catch(() => undefined);
  return true;
}
