import { execFileSync } from 'node:child_process';
import type { AppConfig } from './config.js';
import { safeError } from './errors.js';
import { PLATFORM_NAMES } from './labels.js';
import { ArgonClient } from './platforms/argon.js';
import { BlueskyClient } from './platforms/bluesky.js';
import { SharkeyClient } from './platforms/sharkey.js';
import { CANCEL, type ButtonRows, type TelegramCallbackQuery, type TelegramUpdateMessage } from './platforms/telegram.js';
import { loginInteractive, type SessionCheck } from './platforms/x.js';
import { SafeHttp } from './security/http.js';
import { currentConfig, fixed, gather, get, inDotenv, PASSWORD_OF, persist, problem, rehearse, SETTINGS, target, type Setting, type Settings } from './settings.js';
import { isOwnerPrivateMessage, type ReminderContext } from './telegram-notifications.js';
import { parseCommand, TELEGRAM_COMMANDS } from './telegram-commands.js';
import { PLATFORMS, type Destination, type Transport } from './types.js';

export interface PanelContext extends ReminderContext {
  /** Runs a task once nothing is being read or sent, with the X browser closed. */
  exclusive<T>(task: () => Promise<T>): Promise<T>;
  /** Aborted when the service goes down. */
  stopping: AbortSignal;
}

type Direction = 'in' | 'out';
interface Switch { platform: Destination; direction: Direction }
interface Screen { text: string; rows: ButtonRows }
/** Questions being asked in the chat. Nothing is saved before the last one is answered. */
interface Flow { names: string[]; at: number; draft: Map<string, string>; group: string; turnOn?: Switch; until: number; prompt?: number; before: ReturnType<typeof target> }

const LIST = { in: 'SOURCES', out: 'DESTINATIONS' } as const;
const ICON = { in: '📥', out: '📤' } as const;
const VERB = { in: '接收', out: '發送' } as const;
const FLOW_MS = 15 * 60_000, LOGIN_MS = 10 * 60_000, UPLOAD_MS = 30 * 60_000;

/** What it takes to use a platform. */
const ACCOUNT: Record<Destination, readonly string[]> = {
  x: ['X_HANDLE'],
  bluesky: ['BLUESKY_IDENTIFIER', 'BLUESKY_APP_PASSWORD'],
  sharkey: ['SHARKEY_URL', 'SHARKEY_USERNAME', 'SHARKEY_TOKEN'],
  telegram: ['TELEGRAM_PUBLIC_CHAT_ID'],
  argon: ['ARGON_URL', 'ARGON_USERNAME', 'ARGON_APP_PASSWORD'],
};
const GROUPS: Readonly<Record<string, string>> = { ...Object.fromEntries(PLATFORMS.map(platform => [platform, PLATFORM_NAMES[platform]!])), general: '時間、影片與限制' };

const setting = (name: string): Setting => SETTINGS.find(item => item.name === name)!;
const groupOf = (name: string): string => PLATFORMS.find(platform => name.startsWith(`${platform.toUpperCase()}_`)) ?? 'general';
const isPlatform = (value: string | undefined): value is Destination => PLATFORMS.some(platform => platform === value);
const names = (platforms: readonly string[]): string => platforms.map(platform => PLATFORM_NAMES[platform]).join('、');
/** SOURCES is `x` until someone decides, whether or not X is in use. */
const active = (config: AppConfig): Destination[] => config.sources.filter(platform => config[platform].enabled);
const pairs = <T>(list: T[]): T[][] => list.flatMap((_, i) => i % 2 ? [] : [list.slice(i, i + 2)]);

/** The page of a group shows these; what the switches and the bot itself decide is left out. */
const editable = (group: string): Setting[] => SETTINGS.filter(item => groupOf(item.name) === group && !item.name.endsWith('_ENABLED')
  && !['SOURCES', 'DESTINATIONS', 'X_PUBLISH', 'TELEGRAM_BOT_TOKEN', 'TELEGRAM_OWNER_ID', 'TELEGRAM_POLL_COMMANDS'].includes(item.name));

class Locked extends Error {
  constructor(name: string) { super(`${name} 寫在環境變數裡，要在那裡改`); }
}

/** Signs in and reads once, so that a wrong password is noticed before anything depends on it. Returns whose account it is. */
export async function signIn(platform: 'bluesky' | 'sharkey' | 'argon', config: AppConfig, transport: Transport = new SafeHttp()): Promise<string> {
  const client = platform === 'bluesky' ? new BlueskyClient(config.bluesky, transport) : platform === 'sharkey' ? new SharkeyClient(config.sharkey, transport) : new ArgonClient(config.argon, transport);
  try {
    if (client instanceof BlueskyClient) await client.login();
    const read = await client.collect(new Date().toISOString());
    if (!read.complete && !read.watermark) throw new Error(read.warnings.join('; '));
    const owner = client instanceof SharkeyClient ? await client.tokenOwner() : undefined;
    if (owner && owner !== read.accountId) throw new Error('存取權杖是另一個帳號的，請用要同步的帳號建立');
    return read.accountId;
  } catch (error) {
    // A server may repeat the password in its answer.
    const secret = platform === 'sharkey' ? config.sharkey.token : config[platform].appPassword;
    if (error instanceof Error) for (const text of [secret, secret.replace(/\s+/g, '')]) if (text) error.message = error.message.replaceAll(text, '[密碼]');
    throw error;
  }
}

export function why(error: unknown): string {
  const text = safeError(error);
  if (/TransportError|transport did not return/.test(text)) return `連不上那個網站（${text}）`;
  if (/HTTP[ _]40[13]|Authentication|AuthFactor|AUTHENTICATION|PERMISSION|CREDENTIAL|incorrect_password|invalid_username|rest_not_logged_in/.test(text)) return `帳號或密碼不對，或權限不夠（${text}）`;
  if (/show_in_rest/.test(text)) return `網站還沒讓「說說」開放 REST API，步驟見 docs/configuration.md（${text}）`;
  return text;
}

function hasVideoTools({ media }: AppConfig): boolean {
  try { for (const tool of [media.ffmpegPath, media.ffprobePath]) execFileSync(tool, ['-version'], { stdio: 'ignore', timeout: 10_000 }); return true; } catch { return false; }
}

/** The settings menu in the owner's chat with the bot. It outlives the restarts its own changes cause. */
export class SettingsPanel {
  pending?: AppConfig;
  private flow?: Flow;
  private channelRequest = 0;
  private confirmation?: { data: string; id: number; until: number; before: ReturnType<typeof target> };
  /** The switch that brought up the X sign-in. */
  private waiting?: { wanted: Switch; handle: string; until: number };
  private signingIn?: { prompt?: number; finish(): void; giveUp(why: string): void };
  private news?: string;
  private timer?: NodeJS.Timeout;
  private restart: () => void = () => {};

  constructor(private readonly env: NodeJS.ProcessEnv, private readonly tools: { signIn: typeof signIn; loginToX: typeof loginInteractive; hasVideoTools: typeof hasVideoTools; hasScreen: boolean; delayMs: number } = {
    signIn, loginToX: loginInteractive, hasVideoTools, delayMs: 1500,
    hasScreen: process.platform !== 'linux' || Boolean(env.DISPLAY || env.WAYLAND_DISPLAY),
  }) {}

  /** Resolves a moment after the last change, so that a few taps in a row cause one restart. Ask again after each restart. */
  changed(): Promise<void> {
    this.pending = undefined;
    clearTimeout(this.timer);
    return new Promise(resolve => { this.restart = resolve; });
  }

  owns(query: TelegramCallbackQuery): boolean { return Boolean(query.data?.startsWith('set:')); }

  /** Nothing has been set up besides the bot. */
  untouched(config: AppConfig): boolean { return !config.destinations.length && !active(config).length; }

  async open(context: PanelContext, note?: string): Promise<void> {
    this.confirmation = undefined;
    const { text, rows } = this.home(context, note);
    await context.telegram.sendPlain(text, 'private', rows);
  }

  /** The service is up: report what the restart was for, or welcome a new owner. */
  async started(context: PanelContext): Promise<void> {
    if (!context.config.telegram.ownerId || context.config.telegram.privateChatId !== context.config.telegram.ownerId) return;
    const news = this.news;
    this.news = undefined;
    if (news) { await this.open(context, news); return; }
    if (context.store.setting('settings:greeted', false) || !this.untouched(context.config)) return;
    await this.open(context, '👋 機器人接好了，其他設定都在這裡完成。\n按一下想打開的開關，我會問你需要的帳號資料。之後隨時可以用 /settings 叫出這個選單。');
    context.store.setSetting('settings:greeted', true);
  }

  async press(query: TelegramCallbackQuery, context: PanelContext): Promise<void> {
    const { telegram } = context;
    if (!query.message || !isOwnerPrivateMessage({ ...query.message, from: query.from }, context.config)) { await telegram.answerCallbackQuery(query.id, '僅限擁有者操作'); return; }
    const [, verb = '', ...rest] = query.data!.split(':'), { message_id: id, chat } = query.message;
    let next: Screen | string | void;
    try {
      const flow = this.flow;
      if ((verb === 'loggedin' || verb === 'nologin') && this.signingIn?.prompt !== id) {
        await telegram.answerCallbackQuery(query.id, '這次登入已經結束了'); return;
      }
      const confirmation = this.confirmation;
      this.confirmation = undefined;
      if (rest.includes('agreed') && (!confirmation || confirmation.data !== query.data || confirmation.id !== id
        || confirmation.until <= Date.now() || !this.unchanged(confirmation.before))) {
        await telegram.answerCallbackQuery(query.id, '請重新確認目前的設定'); return;
      }
      if (verb === 'cancel' && flow && flow.prompt !== id) { await telegram.answerCallbackQuery(query.id, '這一題已經過了'); return; }
      if (['keep', 'pick', 'default', 'empty'].includes(verb)) {
        if (!flow || flow.prompt !== id || flow.until < Date.now()) { await telegram.answerCallbackQuery(query.id, '這一題已經過了，請重新從 /settings 開始'); return; }
        const q = setting(flow.names[flow.at]!);
        const value = verb === 'keep' ? this.current(gather(this.env), flow, q) : verb === 'default' && q.extra ? q.fallback
          : verb === 'pick' && q.options ? rest.join(':') : verb === 'empty' && q.optional ? '' : undefined;
        if (value === undefined) { await telegram.answerCallbackQuery(query.id, '這一題沒有這個選項'); return; }
        await telegram.answerCallbackQuery(query.id);
        await this.answer(value, context);
        return;
      }
      if (!['cancel', 'loggedin', 'nologin'].includes(verb) && flow && flow.until > Date.now() && setting(flow.names[flow.at]!).secret) {
        await telegram.answerCallbackQuery(query.id, '請先回答或取消密碼問題'); return;
      }
      next = await this.act(verb, rest, context);
      if (typeof next === 'object') {
        const data = next.rows.flat().find(b => b.data?.endsWith(':agreed'))?.data;
        if (data) this.confirmation = { data, id, until: Date.now() + FLOW_MS, before: target(gather(this.env)) };
      }
    } catch (error) {
      if (!(error instanceof Locked)) context.store.event('warn', `Settings were not changed: ${safeError(error)}`);
      await telegram.answerCallbackQuery(query.id, `沒有改動：${safeError(error)}`.slice(0, 190));
      return;
    }
    await telegram.answerCallbackQuery(query.id, typeof next === 'string' ? next : undefined);
    if (typeof next === 'object') await telegram.editMessageText(String(chat.id), id, next.text, next.rows);
  }

  /** A button's work: the screen to show in its place, or a word on why there is none. */
  private async act(verb: string, [first, second]: string[], context: PanelContext): Promise<Screen | string | void> {
    const settings = gather(this.env);
    if (inDotenv(settings).length) {
      if (verb !== 'move') return this.home(context);
      const { backup } = persist(settings);
      return this.home(context, `✅ 已搬到 wherry.toml，原本的 .env 備份為 ${backup}（裡面有密碼，確認沒問題後可以刪掉）。`);
    }
    if (verb === 'cancel') { this.flow = undefined; return this.home(context, '已取消，沒有改動。'); }
    if (verb === 'cancelx') {
      this.waiting = undefined;
      context.store.setSetting('telegram:session_until', 0);
      this.signingIn?.giveUp('你取消了登入');
      return this.home(context, '已取消，沒有改動。');
    }
    if ((verb === 'in' || verb === 'out') && isPlatform(first) && (second === '1' || second === '0' || second === 'agreed')) {
      const { config } = currentConfig(this.env), wanted: Switch = { platform: first, direction: verb };
      if (second === '0') return this.turnOff(wanted, config, context);
      if (this.isOn(wanted, config)) return this.home(context);
      if (first === 'x' && verb === 'out' && second !== 'agreed') return this.xWarning(config);
      return this.turnOn(wanted, config, context);
    }
    if (verb === 'more') return { text: '🔧 要看哪一個？', rows: [...pairs(Object.entries(GROUPS).map(([group, text]) => ({ text, data: `set:page:${group}` }))), { text: '← 返回', data: 'set:home' }] };
    if (verb === 'page' && first && Object.hasOwn(GROUPS, first)) return this.page(first, context);
    if (verb === 'video' && (first === '1' || first === '0')) {
      if (first === '1' && !this.tools.hasVideoTools(currentConfig(this.env).config)) return '執行 Wherry 的電腦上找不到 ffmpeg，請先安裝';
      this.save(context, { VIDEO_ENABLED: first === '1' ? 'true' : 'false' });
      return this.page('general', context);
    }
    if (verb === 'edit' && first && editable(groupOf(first)).some(item => item.name === first)) {
      if (fixed(settings, first)) throw new Locked(first);
      const password = PASSWORD_OF[first], group = groupOf(first);
      let fields = password ? [first, password] : [first];
      if (isPlatform(group) && (password || setting(first).secret) && !this.hasAccount(group, currentConfig(this.env).config)) {
        fields = [...new Set([...fields.filter(name => !setting(name).secret), ...ACCOUNT[group]])];
      }
      await this.begin({ names: fields, group }, context);
      return;
    }
    if (verb === 'login') return this.logIntoX(context);
    if (verb === 'loggedin') { if (!this.signingIn) return '這次登入已經結束了'; this.signingIn.finish(); return '正在確認…'; }
    if (verb === 'nologin') { this.signingIn?.giveUp('你取消了登入'); return '已取消'; }
    if (verb === 'live') return this.goLive(first === 'agreed', context);
    if (verb === 'pause' && (first === '1' || first === '0')) {
      context.engine.setPaused(first === '1');
      if (first !== '1') void context.worker.run().catch(() => undefined);
    }
    return this.home(context);
  }

  private isOn({ platform, direction }: Switch, config: AppConfig): boolean {
    return (direction === 'in' ? active(config) : config.destinations).includes(platform);
  }

  private home(context: PanelContext, note?: string): Screen {
    const settings = gather(this.env), dotenv = inDotenv(settings);
    if (dotenv.length) {
      return {
        text: `⚙️ 設定\n\n你的設定還在 .env 裡（${dotenv.length} 項）。要從這裡修改，得先把它們搬到 wherry.toml；內容不變，原檔會留下備份。${settings.dotenv.HOST === '0.0.0.0' ? '\n\n⚠️ 這份 .env 看起來是給 Docker 用的，搬走之後容器會讀不到。' : ''}`,
        rows: [{ text: '搬過去', data: 'set:move' }],
      };
    }
    const { config } = currentConfig(this.env), sources = active(config), { destinations } = config, live = config.mode === 'live', paused = context.store.setting('paused', false);
    const button = (platform: Destination, direction: Direction) => {
      const on = this.isOn({ platform, direction }, config);
      const blocked = fixed(settings, LIST[direction]) || !on && (settings.env[`${platform.toUpperCase()}_ENABLED`] === 'false'
        || platform === 'x' && direction === 'out' && settings.env.X_PUBLISH === 'false');
      return { text: `${ICON[direction]} ${PLATFORM_NAMES[platform]} ${on ? '✅' : '⬜'}${blocked ? '🔒' : ''}`, data: `set:${direction}:${platform}:${on ? 0 : 1}` };
    };
    const modeLocked = fixed(settings, 'APP_MODE'), locked = modeLocked || SETTINGS.some(item => fixed(settings, item.name));
    return {
      text: [
        ...(note ? [note, ''] : []),
        '⚙️ 設定',
        (!live ? '👀 預覽模式：只記錄本來會發什麼，不會真的發文' : paused ? '⏸ 正式模式，發布暫停中' : '🚀 正式模式：新貼文會真的發出去') + (modeLocked ? ' 🔒' : ''),
        sources.some(from => destinations.some(to => to !== from)) ? `🔁 ${names(sources)} → ${names(destinations)}` : '🔁 還沒有東西會同步：要在不同平台各打開一個 📥 和 📤',
        '',
        '📥 接收：把那裡的新貼文同步出去',
        '📤 發送：把其他平台的新貼文發過去',
        ...(locked ? ['', '🔒 有些設定寫在環境變數裡（Docker 的 .env 或 systemd 的環境檔），只能在那裡改。刪掉那幾行再重新啟動，就能改用這裡設定。'] : []),
      ].join('\n'),
      rows: [
        ...PLATFORMS.map(platform => [button(platform, 'in'), button(platform, 'out')]),
        { text: '🔧 帳號與其他設定', data: 'set:more' },
        !live ? { text: '🚀 開始正式發布', data: 'set:live' } : paused ? { text: '▶️ 恢復發布', data: 'set:pause:0' } : { text: '⏸ 暫停發布', data: 'set:pause:1' },
      ],
    };
  }

  private page(group: string, context: PanelContext): Screen {
    const settings = gather(this.env), { config } = currentConfig(this.env), video = config.media.video;
    const shown = (item: Setting): string => {
      const value = get(settings, item.name) ?? item.fallback ?? '';
      const text = item.secret ? value && '已填' : item.options?.[value] ?? value;
      return `${item.label}：${text || '（空白）'}${value === item.fallback ? '（預設）' : ''}${fixed(settings, item.name) ? ' 🔒' : ''}`;
    };
    return {
      text: [
        `🔧 ${GROUPS[group]}`, '',
        ...editable(group).map(shown),
        ...(group === 'x' ? [`登入：${this.signedInToX(config, context) ? '已登入' : '還沒登入，或已失效'}`] : []),
        ...(group === 'general' ? [`同步影片：${video ? '開' : '關'}${fixed(settings, 'VIDEO_ENABLED') ? ' 🔒' : ''}`] : []),
        '', '按一下要改的項目。',
      ].join('\n'),
      rows: [
        ...pairs(editable(group).map(item => ({ text: item.label, data: `set:edit:${item.name}` }))),
        ...(group === 'x' && config.x.handle ? [{ text: '🔑 登入 X', data: 'set:login' }] : []),
        ...(group === 'general' ? [{ text: `🎬 同步影片 ${video ? '✅' : '⬜'}`, data: `set:video:${video ? 0 : 1}` }] : []),
        { text: '← 返回', data: 'set:more' },
      ],
    };
  }

  /** Write changes down and have the service pick them up. What was turned off stops at once. */
  private save(context: PanelContext, changes: Record<string, string>, ifPossible: readonly string[] = []): void {
    const settings = gather(this.env), changed: string[] = [];
    for (const [name, value] of Object.entries(changes)) {
      if (get(settings, name) === value) continue;
      if (fixed(settings, name)) { if (ifPossible.includes(name)) continue; throw new Locked(name); }
      settings.values.set(name, value);
      changed.push(name);
    }
    if (!changed.length) return;
    const { config } = persist(settings);
    this.pending = config;
    context.config.sources = context.config.sources.filter(platform => config.sources.includes(platform));
    context.config.destinations = context.config.destinations.filter(platform => config.destinations.includes(platform));
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.restart(), this.tools.delayMs);
    this.timer.unref();
    if (changed.some(name => name === 'SOURCES' || name.endsWith('_ENABLED'))) context.engine.startSources(undefined, config);
    context.store.event('info', `Settings changed from Telegram: ${changed.join(', ')}`);
  }

  /** Both lists are written out: turning X on for one of them must not wake up the default of the other. */
  private lists(config: AppConfig, { platform, direction }: Switch, on: boolean): Record<string, string> {
    const list = (which: Direction): string => PLATFORMS.filter(item => which === direction && item === platform ? on : this.isOn({ platform: item, direction: which }, config)).join(',');
    return {
      SOURCES: direction === 'out' && this.env.SOURCES && !(platform === 'x' && on && !config.x.enabled) ? this.env.SOURCES : list('in'),
      DESTINATIONS: direction === 'in' ? this.env.DESTINATIONS ?? list('out') : list('out'),
    };
  }

  private switchedOn(wanted: Switch, config: AppConfig): Record<string, string> {
    const { platform, direction } = wanted;
    return {
      ...this.lists(config, wanted, true), [`${platform.toUpperCase()}_ENABLED`]: 'true',
      ...(platform === 'x' && direction === 'out' ? { X_PUBLISH: 'true' } : {}), ...(platform === 'telegram' && direction === 'in' ? { TELEGRAM_POLL_COMMANDS: 'true' } : {}),
    };
  }

  private turnOff(wanted: Switch, config: AppConfig, context: PanelContext): Screen {
    const { platform, direction } = wanted, other: Switch = { platform, direction: direction === 'in' ? 'out' : 'in' };
    // With both off there is no reason to contact the platform. Telegram stays: this menu needs it.
    const unused: Record<string, string> = platform !== 'telegram' && !this.isOn(other, config) ? { [`${platform.toUpperCase()}_ENABLED`]: 'false' } : {};
    const extra: Record<string, string> = platform === 'x' && direction === 'out' ? { ...unused, X_PUBLISH: 'false' } : unused;
    this.save(context, { ...this.lists(config, wanted, false), ...extra }, Object.keys(extra));
    const name = PLATFORM_NAMES[platform], idle = Object.keys(unused).length > 0 && this.env[`${platform.toUpperCase()}_ENABLED`] !== 'true';
    return this.home(context, [
      `✅ 已關閉 ${name} 的${VERB[direction]}。`,
      ...(idle ? [`兩個都關了，所以不會再連到 ${name}。`] : []),
      ...(platform === 'x' && direction === 'out' || idle ? [`之後刪掉原文時，已經發到 ${name} 的副本不會跟著刪除。`] : []),
    ].join('\n'));
  }

  private xWarning(config: AppConfig): Screen {
    return {
      text: `⚠️ 自動發文到 X\n\nX 禁止用程式操作網站，帳號可能被限制或永久停用。這比只讀取更容易被發現。\n\n• 一天最多 ${config.x.publishDailyLimit} 則，之後可以改\n• X 一旦拒絕，就停發一天並通知你\n\n確定要開嗎？`,
      rows: [{ text: '我了解風險，打開', data: 'set:out:x:agreed' }, { text: '不要', data: 'set:home' }],
    };
  }

  private async turnOn(wanted: Switch, config: AppConfig, context: PanelContext): Promise<Screen | void> {
    const { platform } = wanted, settings = gather(this.env);
    for (const [name, value] of Object.entries(this.switchedOn(wanted, config))) if (get(settings, name) !== value && fixed(settings, name)) throw new Locked(name);
    if (this.hasAccount(platform, config)) {
      if (platform === 'x' && !this.signedInToX(config, context)) return this.askForXLogin(wanted, config, context);
      this.save(context, this.switchedOn(wanted, config));
      return this.home(context, this.opened(wanted));
    }
    await this.begin({ names: [...ACCOUNT[platform]], group: platform, turnOn: wanted }, context);
  }
  private opened({ platform, direction }: Switch): string {
    return `✅ 已打開 ${PLATFORM_NAMES[platform]} 的${VERB[direction]}。${direction === 'in' ? '從現在起的新貼文才會同步。' : ''}`;
  }
  private hasAccount(platform: Destination, { x, bluesky, sharkey, telegram, argon }: AppConfig): boolean {
    return Boolean({ x: x.handle, bluesky: bluesky.identifier && bluesky.appPassword, sharkey: sharkey.token, telegram: telegram.publicChatId, argon: argon.baseUrl && argon.username && argon.appPassword }[platform]);
  }

  // Questions

  private async begin(flow: Pick<Flow, 'names' | 'group' | 'turnOn'> & { draft?: Flow['draft'] }, context: PanelContext): Promise<void> {
    const settings = gather(this.env);
    if (flow.group === 'telegram' && !flow.draft) this.channelRequest++;
    for (const name of flow.names) if (!fixed(settings, name) && PASSWORD_OF[name] && fixed(settings, PASSWORD_OF[name])) throw new Locked(PASSWORD_OF[name]);
    this.flow = { draft: new Map(), ...flow, names: flow.names.filter(name => !fixed(settings, name)), at: 0, until: 0, before: target(settings) };
    await this.ask(context);
  }

  /** What stays if the owner has nothing to change; a password only while it still goes to the same place. */
  private current(settings: Settings, { draft }: Flow, q: Setting): string | undefined {
    const moved = q.secret && Object.entries(PASSWORD_OF).some(([name, password]) => password === q.name && draft.has(name) && draft.get(name) !== get(settings, name));
    const value = moved ? undefined : (q.secret ? undefined : draft.get(q.name)) ?? get(settings, q.name) ?? q.fallback;
    return value && problem(settings, q, value) === undefined ? value : undefined;
  }

  private async ask(context: PanelContext, wrong?: string): Promise<void> {
    const flow = this.flow!, settings = gather(this.env), q = setting(flow.names[flow.at]!), current = this.current(settings, flow, q);
    flow.until = Date.now() + FLOW_MS;
    if (q.name === 'TELEGRAM_PUBLIC_CHAT_ID') {
      flow.prompt = undefined;
      await context.telegram.askForChannel(`${wrong ? `${wrong}\n\n` : ''}按下面的「選擇頻道」，選你的頻道。Telegram 會順便把機器人加成管理員，這樣才能收發貼文。\n看不到按鈕的話，也可以自己把機器人加成管理員，再傳頻道的數字 ID（-100 開頭）。`, this.channelRequest);
      return;
    }
    const step = flow.names.length > 1 ? `（${flow.at + 1}/${flow.names.length}）` : '';
    const text = [
      ...(wrong ? [`❌ ${wrong}`, ''] : []),
      `✏️ ${q.text}${step}`,
      ...(q.hint ? [`格式：${q.hint}`] : []),
      ...(!q.secret && current ? [`現在是：${q.options?.[current] ?? current}`] : []),
      ...(q.secret ? ['', '傳給我之後，我會馬上刪掉那則訊息。它還是會經過 Telegram 的伺服器；不想這樣的話，請改在電腦上寫進 wherry.toml。'] : []),
      '', q.options ? '選一個：' : '直接把答案傳給我。',
    ].join('\n');
    const kept = q.secret ? '用原本的' : `用 ${current}`;
    const { messageIds } = await context.telegram.sendPlain(text, 'private', [
      ...pairs(Object.entries(q.options ?? {}).map(([value, name]) => ({ text: name, data: `set:pick:${value}` }))),
      ...(current && !q.options && kept.length <= 40 ? [{ text: kept, data: 'set:keep' }] : []),
      ...(q.optional ? [{ text: q.extra ? '留空白' : '跳過', data: 'set:empty' }] : []),
      ...(q.extra && q.fallback && q.fallback !== current && !q.options ? [{ text: '恢復預設', data: 'set:default' }] : []),
      { text: CANCEL, data: 'set:cancel' },
    ]);
    flow.prompt = messageIds?.at(-1);
  }

  /** Whether this message was an answer. */
  async receive(message: TelegramUpdateMessage, context: PanelContext): Promise<boolean> {
    const flow = this.flow, { telegram } = context;
    if (!flow || !isOwnerPrivateMessage(message, context.config)) return false;
    const q = setting(flow.names[flow.at]!), picksChannel = q.name === 'TELEGRAM_PUBLIC_CHAT_ID';
    if (message.chat_shared && (!picksChannel || message.chat_shared.request_id !== this.channelRequest)) return false;
    const text = picksChannel && message.chat_shared ? String(message.chat_shared.chat_id) : message.text ?? '';
    // Another command, or a reply to something else, is not an answer.
    if (!text || (message.reply_to_message && message.reply_to_message.message_id !== flow.prompt)) return false;
    const command = parseCommand(text);
    if (command.startsWith('/') && (!q.secret || command === '/start' || TELEGRAM_COMMANDS.some(item => command === `/${item.command}`))) {
      this.flow = undefined;
      if (picksChannel) await telegram.putKeyboardAway('已取消選擇頻道。');
      return false;
    }
    if (picksChannel && text === CANCEL) {
      this.flow = undefined;
      await telegram.putKeyboardAway('已取消，沒有改動。');
      return true;
    }
    if (q.secret) {
      await telegram.deleteMessage(String(message.chat.id), message.message_id)
        .catch(() => telegram.sendPlain('⚠️ 我刪不掉你剛才那則訊息，裡面有密碼，請自己刪除。', 'private'));
    }
    if (flow.until <= Date.now()) {
      this.flow = undefined;
      if (q.secret || picksChannel) { await telegram.putKeyboardAway('設定已逾時，請重新從 /settings 開始。'); return true; }
      return false;
    }
    const exact = gather(this.env).kinds.get(q.name) === 'exact';
    await this.answer(exact ? text : q.secret ? text.trim() : text.trim().replace(/^@/, '').replace(/^(https:.*?)\/+$/, '$1'), context);
    return true;
  }

  private unchanged(before: Flow['before']): boolean {
    const settings = gather(this.env), now = target(settings);
    return !inDotenv(settings).length && now.path === before.path && now.old === before.old;
  }

  private async answer(value: string, context: PanelContext): Promise<void> {
    const flow = this.flow!, name = flow.names[flow.at]!, wrong = problem(gather(this.env), setting(name), value);
    if (!this.unchanged(flow.before)) {
      this.flow = undefined;
      await this.open(context, '設定已經變更，請重新填寫。');
      return;
    }
    if (wrong) { await this.ask(context, `${wrong}。請再填一次。`); return; }
    flow.draft.set(name, value);
    flow.at++;
    if (flow.at < flow.names.length) await this.ask(context); else await this.finish(flow, context);
  }

  /** All answered: see that it works, then save it together with the switch it was asked for. */
  private async finish(flow: Flow, context: PanelContext): Promise<void> {
    const { group, turnOn } = flow, { telegram } = context;
    this.flow = undefined;
    const account = isPlatform(group) && [...ACCOUNT[group], ...Object.keys(PASSWORD_OF), 'SHARKEY_USER_ID'].some(name => flow.draft.has(name));
    let next: Screen;
    try {
      next = await this.settle(flow, account, context);
    } catch (error) {
      if (!account || error instanceof Locked) { await this.open(context, `❌ 沒有改動：${safeError(error)}`); return; }
      // Ask again from the start, offering the answers so far.
      await telegram.sendPlain(group === 'telegram' ? `❌ 機器人還不是那個頻道的管理員，或沒有發文權限（${safeError(error)}）` : `❌ ${PLATFORM_NAMES[group]} 登入失敗，還沒儲存：${why(error)}\n\n再填一次：`, 'private');
      await this.begin({ names: flow.names, group, draft: flow.draft, ...(turnOn ? { turnOn } : {}) }, context);
      return;
    }
    await telegram.sendPlain(next.text, 'private', next.rows);
  }

  private async settle({ draft, group, turnOn, before }: Flow, account: boolean, context: PanelContext): Promise<Screen> {
    const { telegram, store } = context, { config } = currentConfig(this.env), changes = Object.fromEntries(draft);
    if (account && isPlatform(group)) {
      // The baseline and the copies made so far belong to the account they were read from.
      const known = store.setting(`account:${group}`, ''), name = PLATFORM_NAMES[group];
      const refused = this.home(context, `❌ 沒有改動：這裡已經和另一個 ${name} 帳號同步過，直接換掉的話舊貼文會對不上。要換帳號，請用新的資料目錄（data_dir）重新設定。`);
      const other = (id: string): boolean => {
        const current = store.setting(`account:${group}`, '');
        return Boolean(current) && current !== id;
      };
      if (group === 'x' && changes.X_HANDLE) {
        if (known.toLowerCase() === changes.X_HANDLE.toLowerCase()) changes.X_HANDLE = known;
        if (other(changes.X_HANDLE)) return refused;
        if (turnOn && (changes.X_HANDLE !== config.x.handle || !this.signedInToX(config, context))) {
          this.save(context, changes);
          return this.askForXLogin(turnOn, currentConfig(this.env).config, context);
        }
      }
      if (group === 'telegram') {
        const channel = await telegram.channelName(changes.TELEGRAM_PUBLIC_CHAT_ID!);
        const wrong = other(changes.TELEGRAM_PUBLIC_CHAT_ID!) || (changes.TELEGRAM_PUBLIC_CHAT_ID !== config.telegram.publicChatId && store.hasRealReceipt(group));
        await telegram.putKeyboardAway(wrong ? '沒有改動。' : `✅ 已連上頻道「${channel}」。`);
        if (wrong) return refused;
      }
      if (group === 'bluesky' || group === 'sharkey' || group === 'argon') {
        const settings = gather(this.env);
        for (const [name, value] of draft) settings.values.set(name, value);
        const candidate = rehearse(settings);
        if ((group === 'argon' || group === 'sharkey') && (known || store.hasRealReceipt(group))
          && (candidate[group].baseUrl !== config[group].baseUrl || (!known && candidate[group].username !== config[group].username))) return refused;
        if (this.hasAccount(group, candidate)) {
          await telegram.sendPlain(`正在確認能不能登入 ${name}…`, 'private');
          if (other(await this.tools.signIn(group, candidate))) return refused;
        }
      }
    }
    if (!this.unchanged(before)) return this.home(context, '設定已經變更，請重新填寫。');
    this.save(context, { ...changes, ...(turnOn ? this.switchedOn(turnOn, config) : {}) });
    if (turnOn) return this.home(context, this.opened(turnOn));
    const { text, rows } = this.page(group, context);
    return { text: `✅ 已儲存。\n\n${text}`, rows };
  }

  // Signing in to X

  private signedInToX({ x }: AppConfig, { store }: PanelContext): boolean {
    return Boolean(x.handle) && store.setting<string>('x:session_state', '') === 'authenticated'
      && store.setting('x:session_handle', store.setting('account:x', '')) === x.handle;
  }

  private askForXLogin(wanted: Switch, { x }: AppConfig, { store }: PanelContext): Screen {
    this.waiting = { wanted, handle: x.handle, until: Date.now() + UPLOAD_MS };
    store.setSetting('telegram:session_until', this.waiting.until);
    return {
      text: [
        `🔑 還要登入 X（@${x.handle}）`, '',
        ...(this.tools.hasScreen ? ['按下面的按鈕，會在執行 Wherry 的那台電腦上打開瀏覽器，你在那裡登入。', '', '也可以在別台電腦登入：'] : ['在有螢幕的電腦上：']),
        '1. 用同一個帳號設定好 Wherry，執行 login，再執行 export-session',
        '2. 30 分鐘內把產生的 x-session.json 傳到這裡，裝好後我會自動刪掉那則訊息',
        '', `登入成功後，${PLATFORM_NAMES.x} 的${VERB[wanted.direction]}會自動打開。`,
      ].join('\n'),
      rows: [
        ...(this.tools.hasScreen ? [{ text: '🖥 在那台電腦上登入', data: 'set:login' }] : []),
        { text: CANCEL, data: 'set:cancelx' },
      ],
    };
  }

  /** Opens a browser on the computer Wherry runs on. The owner signs in there and says so here. */
  private logIntoX(context: PanelContext): string {
    if (this.signingIn) return '瀏覽器已經開著，或正在等目前的檢查結束';
    if (!this.tools.hasScreen) return '執行 Wherry 的電腦沒有螢幕，請改用 /session 上傳登入檔';
    const { config: { x } } = currentConfig(this.env), { telegram } = context;
    if (!x.handle || context.stopping.aborted) return '請先設定 X 帳號，並在服務啟動後重試';
    const signedIn = new Promise<void>((resolve, reject) => { this.signingIn = { finish: resolve, giveUp: reason => reject(new Error(reason)) }; });
    signedIn.catch(() => undefined);
    const { giveUp } = this.signingIn!, tooLate = setTimeout(() => giveUp('等了十分鐘沒有回應'), LOGIN_MS), stop = (): void => giveUp('Wherry 正在停止');
    tooLate.unref();
    context.stopping.addEventListener('abort', stop, { once: true });
    void context.exclusive(async () => {
      // Called off while something else was still running.
      await Promise.race([signedIn, Promise.resolve()]);
      const sent = await telegram.sendPlain(`🖥 正在那台電腦上打開瀏覽器。請用 @${x.handle} 登入，看到首頁之後，再回來按「登入好了」。`, 'private', [{ text: '✅ 登入好了', data: 'set:loggedin' }, { text: CANCEL, data: 'set:nologin' }]);
      this.signingIn!.prompt = sent.messageIds?.at(-1);
      await Promise.race([signedIn, Promise.resolve()]);
      const result = await this.tools.loginToX(x, { waitForEnter: () => signedIn });
      if (!context.stopping.aborted && currentConfig(this.env).config.x.handle === x.handle) await this.xLogin(result, context, x.handle);
    })
      .catch(error => telegram.sendPlain(`❌ X 登入沒有完成：${safeError(error)}`, 'private').then(() => undefined, () => undefined))
      .finally(() => { clearTimeout(tooLate); context.stopping.removeEventListener('abort', stop); this.signingIn = undefined; });
    return '目前這次檢查結束後，就會打開瀏覽器';
  }

  private async xLogin({ authenticated, account }: SessionCheck, context: PanelContext, handle: string): Promise<void> {
    context.store.setSetting('x:session_state', authenticated ? 'authenticated' : 'error');
    if (authenticated) context.store.setSetting('x:session_handle', handle);
    if (authenticated) { await this.finishXSwitch(context, '✅ X 登入成功。'); return; }
    await context.telegram.sendPlain(account ? `❌ 登入的是 @${account}，不是設定的帳號。請登出後改用正確的帳號，再試一次。` : '❌ 看起來還沒登入完成，請再試一次。', 'private');
  }

  /** X was signed in to: turn on the switch that was waiting for it. */
  async finishXSwitch(context: PanelContext, note = ''): Promise<void> {
    const request = this.waiting;
    this.waiting = undefined;
    const config = currentConfig(this.env).config;
    const wanted = request && request.until > Date.now() && request.handle === config.x.handle ? request.wanted : undefined;
    if (!wanted && !note) return;
    context.store.setSetting('telegram:session_until', 0);
    if (wanted) this.save(context, this.switchedOn(wanted, config));
    await this.open(context, [note, wanted ? this.opened(wanted) : ''].filter(Boolean).join('\n'));
  }

  private goLive(agreed: boolean, context: PanelContext): Screen | string {
    const { config } = currentConfig(this.env);
    if (config.mode === 'live') return this.home(context);
    if (!config.destinations.length) return '先打開至少一個 📤，才有地方可以發';
    // A live service that was only switched to preview for a while goes on with its record.
    const fresh = !context.store.hasRealReceipt();
    if (!agreed) {
      const waiting = context.store.scheduledBatches(20).length;
      const seen = fresh ? '預覽期間看到的貼文不會補發，那份紀錄會另存在資料目錄。' : '這份紀錄裡有真的發布過的貼文，所以會接著用同一份：預覽時顯示已送達的貼文不會補發，還在等待的會真的發出去。';
      return {
        text: `🚀 開始正式發布？\n\n${names(active(config)) || '（還沒有接收的平台）'} → ${names(config.destinations)}\n\n之後的新貼文會真的發出去。${seen}${fresh && waiting ? `\n\n⚠️ 預覽期間排程的 ${waiting} 批貼文不會帶過去，需要的話請重新排程。` : ''}`,
        rows: [{ text: '開始', data: 'set:live:agreed' }, { text: '← 返回', data: 'set:home' }],
      };
    }
    // Noted first: live mode must never start on top of a preview's records.
    if (fixed(gather(this.env), 'APP_MODE')) throw new Locked('APP_MODE');
    context.store.setSetting('start_over', fresh && new Date().toISOString());
    try { this.save(context, { APP_MODE: 'live' }); }
    catch (error) { if (this.pending?.mode !== 'live') context.store.setSetting('start_over', false); throw error; }
    this.news = '🚀 已經是正式模式了。';
    return { text: '正在切換到正式模式，好了會通知你…', rows: [] };
  }
}
