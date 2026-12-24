import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { PLATFORM_NAMES } from './labels.js';
import { answered, choices, fixed, gather, get, inDotenv, items, missing, on, PASSWORD_OF, persist, problem, QUESTIONS, target, type Setting, type Settings } from './settings.js';
import { PLATFORMS } from './types.js';

export interface Terminal {
  say(text: string): void;
  /** `hidden` keeps a password off the screen. */
  ask(question: string, hidden?: boolean): Promise<string>;
}

const PLATFORM_SWITCHES = PLATFORMS.map(platform => `${platform.toUpperCase()}_ENABLED`);

const applies = (settings: Settings, q: Setting): boolean => !fixed(settings, q.name) && q.needs.every(name => on(settings, name))
  && (settings.kinds.get(q.name) !== 'list' || choices(settings, q.name).length > 0) && (q.name !== 'VIDEO_ENABLED' || !untouched(settings));
const untouched = (settings: Settings): boolean => !PLATFORM_SWITCHES.some(name => on(settings, name));

export interface Pending { questions: string[]; convertible: number }

/** What `setup` would do: settings nobody has decided on yet, and settings still in `.env`. */
export function pendingSetup(env: NodeJS.ProcessEnv = process.env): Pending {
  const settings = gather(env);
  return {
    questions: QUESTIONS.filter(q => applies(settings, q) && !answered(settings, q)).map(q => q.name),
    convertible: inDotenv(settings).length,
  };
}

const yes = (answer: string, fallback: boolean): boolean | undefined => !answer ? fallback : /^(y|yes|true|是|好|要)$/i.test(answer) ? true : /^(n|no|false|否|不|不要)$/i.test(answer) ? false : undefined;

export async function confirm(terminal: Terminal, text: string, fallback: boolean): Promise<boolean> {
  for (;;) {
    const answer = yes((await terminal.ask(`${text}（${fallback ? 'Y/n' : 'y/N'}）`)).trim(), fallback);
    if (answer !== undefined) return answer;
    terminal.say('請回答 y 或 n');
  }
}

async function put(terminal: Terminal, settings: Settings, q: Setting): Promise<void> {
  const kind = settings.kinds.get(q.name)!, old = get(settings, q.name), current = old !== undefined && !problem(settings, q, old) ? old : undefined;
  if (kind === 'switch') { settings.values.set(q.name, String(await confirm(terminal, q.text, (current ?? q.fallback) === 'true'))); return; }
  const usable = kind === 'list' ? choices(settings, q.name) : [];
  const suggested = items(old ?? q.fallback).filter(item => usable.includes(item));
  // X is never put in the list for the owner: posting there is a risk they have to take themselves.
  const defaults = suggested.length || (q.name === 'DESTINATIONS' && old !== undefined) ? suggested : usable.filter(item => item !== 'x');
  const fallback = current ?? (kind === 'list' ? defaults.join(',') : q.fallback ?? '');
  const keep = q.secret && current ? '按 Enter 沿用已填的' : fallback ? `按 Enter 用 ${fallback}` : '';
  const how = kind === 'list' ? `可填 ${usable.join(',')}；all 是全部，none 是都不要` : '';
  const unavailable = kind === 'list' ? missing(settings, q.name) : '';
  if (unavailable) terminal.say(unavailable);
  for (;;) {
    const typed = (await terminal.ask(`${q.text}${how || keep ? `（${[how, keep].filter(Boolean).join('；')}）` : ''}`, q.secret)).trim(), answer = kind === 'list' ? typed.toLowerCase().replace(/[\s,，、]+/g, ',') : q.secret ? typed : typed.replace(/^@/, '');
    const value = !answer ? fallback : kind !== 'list' ? answer : answer === 'all' ? usable.join(',') : answer === 'none' ? '' : [...new Set(items(answer))].join(',');
    const wrong = problem(settings, q, value);
    if (!wrong) { settings.values.set(q.name, value); return; }
    terminal.say(`${wrong}。請再填一次。`);
  }
}

/** Move `.env` into wherry.toml and ask about what is still open; with `all`, about everything. Nothing is written until the end. */
export async function setup(terminal: Terminal, options: { env?: NodeJS.ProcessEnv; all?: boolean; agreed?: boolean } = {}): Promise<boolean> {
  const { env = process.env, all = false, agreed = false } = options, settings = gather(env);
  const moved = inDotenv(settings), place = target(settings), { path } = place;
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
    const password = PASSWORD_OF[q.name];
    if (password && (before ?? q.fallback ?? '') !== get(settings, q.name)) {
      if (fixed(settings, password)) throw new Error(`Changing ${q.name} requires changing ${password} in the environment`);
      settings.values.delete(password);
    }
    asked.push(q.name);
    if (settings.kinds.get(q.name) !== 'switch' || q.name === 'VIDEO_ENABLED') continue;
    if (on(settings, q.name) && before !== 'true') turnedOn.add(q.name);
    if (!on(settings, q.name) && before === 'true') turnedOff = true;
  }
  if (!asked.length && !moved.length) {
    terminal.say(untouched(settings) ? '目前沒有啟用任何平台。要選擇平台，請用 setup --all。' : '沒有還沒決定的設定。要全部重新走一遍，請用 setup --all。');
    return false;
  }

  const { config, backup, kept } = persist(settings, place);
  terminal.say('');
  terminal.say(`已寫入 ${path}。`);
  if (backup) terminal.say(`原本的 .env 已備份為 ${backup}，確認沒問題後可以刪掉（裡面有密碼）。${kept ? '其他變數仍留在 .env。' : ''}`);
  const overridden = QUESTIONS.filter(q => fixed(settings, q.name)).map(q => q.name);
  if (overridden.length) terminal.say(`這些由環境變數決定，這裡改不了：${overridden.join('、')}`);
  const names = (list: string[]): string => list.map(platform => PLATFORM_NAMES[platform]).join('、') || '（沒有）';
  terminal.say(`同步：${names(config.sources.filter(platform => config[platform].enabled))} → ${names(config.destinations)}`);
  if (config.x.enabled && !existsSync(config.x.profileDir)) terminal.say('下一步：執行 login 登入 X。');
  if (config.mode === 'preview') terminal.say('目前是預覽模式，不會真的發文。確認沒問題後，把 app_mode 改成 "live"，並換一個新的 data_dir；有接 Telegram 機器人的話，在 /settings 按「開始正式發布」就好。');
  return true;
}

/** The real terminal. Closing it (Ctrl+C, Ctrl+D) stops the setup before anything is written. */
export function openTerminal(): Terminal & { close(): void } {
  const muted = new Writable({ write(_chunk, _encoding, done) { done(); } });
  let reader: ReturnType<typeof createInterface> | undefined;
  // Keep terminal echo off between questions too, including while a token is being checked.
  const input = new PassThrough(), raw = process.stdin.isRaw ?? false;
  const typed = (chunk: Buffer): void => {
    if (!reader) {
      if (chunk.includes(3) || chunk.includes(4)) process.kill(process.pid, 'SIGINT');
      return;
    }
    const end = chunk.findIndex(byte => byte === 10 || byte === 13);
    input.write(end < 0 ? chunk : chunk.subarray(0, end + 1));
  };
  process.stdin.setRawMode?.(true);
  process.stdin.on('data', typed);
  return {
    say: text => { process.stdout.write(`${text}\n`); },
    ask: async (question, secret = false) => {
      // A new reader also discards cut text that Ctrl+Y could reveal at the next prompt.
      reader = createInterface({ input, output: secret ? muted : process.stdout, terminal: true });
      // Only now is it safe to show the question: before, the terminal itself would still show a quickly pasted password.
      process.stdout.write(`${question}\n${secret ? '> ' : ''}`);
      const closed = new Promise<never>((_resolve, reject) => { reader!.once('close', reject); });
      try { return await Promise.race([reader.question(secret ? '' : '> '), closed]); }
      catch { throw new Error('Setup stopped; nothing was changed'); }
      finally { reader.close(); reader = undefined; if (secret) process.stdout.write('\n'); }
    },
    close: () => {
      reader?.close();
      process.stdin.off('data', typed).pause();
      process.stdin.setRawMode?.(raw);
    },
  };
}
