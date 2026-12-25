import { join } from 'node:path';
import type { AppConfig } from './config.js';
import { Engine, Worker, collectCycle } from './engine.js';
import { safeError } from './errors.js';
import { SerialWork } from './lifecycle.js';
import { pruneMedia } from './media.js';
import { ArgonClient } from './platforms/argon.js';
import { BlueskyClient } from './platforms/bluesky.js';
import { PreviewPublisher } from './platforms/preview.js';
import { SharkeyClient } from './platforms/sharkey.js';
import { TelegramClient } from './platforms/telegram.js';
import { TelegramChannel } from './platforms/telegram-source.js';
import { XClient } from './platforms/x.js';
import { SafeHttp } from './security/http.js';
import { Store } from './store.js';
import { TELEGRAM_COMMANDS, handleCommand, parseCommand } from './telegram-commands.js';
import { handleCallback, handleReminderReply, handleReviewReply, isOwnerPrivateMessage, TelegramNotifications } from './telegram-notifications.js';
import { installSessionUpload, receiveSessionUpload } from './telegram-session.js';
import type { PanelContext, SettingsPanel } from './telegram-settings.js';
import type { Collector, Destination, Publisher } from './types.js';

export { createWeb } from './web.js';

export type Runtime = ReturnType<typeof createRuntime>;

/** `panel` is the settings menu; with it the bot also answers in preview mode. */
export function createRuntime(config: AppConfig, panel?: SettingsPanel) {
  const store = new Store(config.databasePath);
  const transport = new SafeHttp();
  const collectors: Collector[] = [];
  const publishers = new Map<Destination, Publisher>();
  let telegram: TelegramClient | undefined, channel: TelegramChannel | undefined;
  const live = config.mode === 'live';

  if (config.x.enabled) {
    const client = new XClient(config.x, transport, { video: config.media.video, maxDownloadBytes: config.maxDownloadBytes });
    collectors.push(client);
    if (live && config.x.publish) publishers.set('x', client);
  }
  if (config.bluesky.enabled && config.bluesky.identifier && config.bluesky.appPassword) {
    const client = new BlueskyClient(config.bluesky, transport);
    collectors.push(client);
    if (live) publishers.set('bluesky', client);
  }
  if (config.sharkey.enabled && config.sharkey.token) {
    const client = new SharkeyClient(config.sharkey, transport);
    collectors.push(client);
    if (live) publishers.set('sharkey', client);
  }
  if (config.telegram.enabled && config.telegram.token) {
    telegram = new TelegramClient(config.telegram, transport);
    if (live) publishers.set('telegram', telegram);
    if (config.sources.includes('telegram')) collectors.push(channel = new TelegramChannel(config, telegram, store));
  }
  if (config.argon.enabled && config.argon.username && config.argon.appPassword) {
    const client = new ArgonClient(config.argon, transport);
    if (config.sources.includes('argon')) collectors.push(client);
    if (live) publishers.set('argon', client);
  }
  if (!live) for (const destination of config.destinations) publishers.set(destination, new PreviewPublisher(destination, store));

  const engine = new Engine(store, config, transport, async (id, platform) => collectors.find(c => c.platform === platform)?.postState?.(id));
  const worker = new Worker(engine, publishers);
  let releaseLock: () => void;
  try { releaseLock = store.acquireRuntimeLock(); } catch (error) { store.close(); throw error; }
  store.recoverInterrupted();
  store.followUploads(join(config.dataDir, 'media', 'uploads'));
  engine.startSources();

  // Two serial lanes keep quick owner commands responsive behind long collect/publish cycles; SQLite guards cross-lane safety.
  const heavy = new SerialWork();
  const control = new SerialWork();
  const notifCtx = telegram ? { config, engine, telegram, store, worker } : undefined;
  const notifications = notifCtx ? new TelegramNotifications(notifCtx) : undefined;
  const timers = new Set<NodeJS.Timeout>();
  const shutdown = new AbortController();
  const listening = Boolean(telegram) && config.telegram.pollCommands && (live || Boolean(panel));
  let stopped = false, started = false, pollFailures = 0;
  /** Another instance has the bot. */
  let yielded = false;
  let cycle: Promise<void> | undefined, commands: Promise<void> | undefined, stopping: Promise<void> | undefined, menu: Promise<void> | undefined, deadlines: Promise<void> | undefined;

  const exclusive = <T>(task: () => Promise<T>): Promise<T> => heavy.run(() => worker.duringLogin(async () => {
    if (stopped) throw new Error('服務正在停止，請在重新啟動後再試一次');
    for (const c of collectors) if (c.platform === 'x') await c.close?.();
    return task();
  }));
  const panelCtx: PanelContext | undefined = notifCtx && { ...notifCtx, exclusive, stopping: shutdown.signal };

  const runCycle = (publish: boolean): Promise<void> => {
    if (stopped) return Promise.resolve();
    return cycle ??= heavy.run(async () => {
      if (stopped) return;
      const startedAt = new Date().toISOString();
      await collectCycle(engine, collectors, undefined, shutdown.signal);
      if (publish && !stopped) await engine.comparePhotos();
      if (publish && !stopped) { engine.sealReady(undefined, startedAt); await worker.run(); }
    }).catch(error => { store.event('error', `Service cycle failed: ${safeError(error)}`); })
      .finally(async () => { try { await notifications?.flush(); } finally { cycle = undefined; } });
  };
  const once = (): Promise<void> => runCycle(true);

  const commandCycle = (): Promise<void> => {
    if (!listening || !telegram || !notifCtx || !panelCtx || stopped) return Promise.resolve();
    return commands ??= (async () => {
      const updates = await new Promise<Awaited<ReturnType<TelegramClient['getUpdates']>>>((resolve, reject) => {
        const giveUp = (): void => resolve([]);
        shutdown.signal.addEventListener('abort', giveUp, { once: true });
        telegram.getUpdates(store.setting<number>('telegram:update_offset', 0) || undefined, shutdown.signal).then(resolve, reject)
          .finally(() => shutdown.signal.removeEventListener('abort', giveUp));
      });
      if (stopped) return;
      if (pollFailures) store.event('info', `Telegram command polling recovered after ${pollFailures} failures`);
      pollFailures = 0;
      for (const update of updates) {
        if (stopped) break;
        // Keep the offset unchanged if saving this one-shot update fails.
        if (update.channel_post) {
          const next = panel?.pending ?? config;
          if (next.sources.includes('telegram')) (channel ?? new TelegramChannel(next, telegram, store)).receive(update.channel_post);
        }
        try {
          if (update.callback_query) {
            await control.run(() => panel?.owns(update.callback_query!) ? panel.press(update.callback_query!, panelCtx) : handleCallback(update.callback_query!, notifCtx));
          } else {
            const message = update.message;
            if (!message || !isOwnerPrivateMessage(message, config)) continue;
            const text = (message.text || '').trim();
            const command = parseCommand(text);
            if (panel && await control.run(() => panel.receive(message, panelCtx))) continue;
            if (message.document) {
              const armed = store.setting<number>('telegram:session_until', 0) > Date.now();
              store.setSetting('telegram:session_until', 0);
              if (parseCommand(message.caption || '') === '/session' || armed) {
                const upload = await control.run(() => receiveSessionUpload(message, notifCtx));
                if (upload) {
                  // Installing replaces the browser profile, so it waits behind any running scan on the heavy lane.
                  if (cycle) await telegram.sendPlain('已收到登入檔，等目前這次檢查結束就安裝；完成後會再通知你。', 'private').catch(() => undefined);
                  void exclusive(async () => {
                    const current = panel?.pending ?? config;
                    if (await installSessionUpload(upload, { ...notifCtx, config: current }, stopped)) await panel?.finishXSwitch(panelCtx);
                  }).catch(error => { store.event('error', `X session upload failed: ${safeError(error)}`); });
                }
              } else await telegram.sendPlain('檔案未安裝。請先 /session 或在檔案說明填 /session；若是登入憑證，請自行刪除未處理的檔案訊息。', 'private');
              continue;
            }
            store.setSetting('telegram:session_until', 0);
            if (command === '/session') {
              store.setSetting('telegram:session_until', Date.now() + 5 * 60_000);
              await telegram.sendPlain('請於五分鐘內在下一則訊息上傳 x-session.json。安裝後會嘗試刪除檔案訊息；傳送 /help 可取消。', 'private');
            } else if (panel && (command === '/settings' || (command === '/start' && panel.untouched(config)))) {
              await control.run(() => panel.open(panelCtx));
            } else if (command === '/sync') {
              void once();
              await telegram.sendPlain('已開始一次收集與佇列檢查（背景執行）；完成後結果請看 /status。', 'private');
            } else {
              await control.run(async () => {
                if (await handleReviewReply(message, notifCtx)) return;
                if (await handleReminderReply(message, notifCtx)) return;
                await handleCommand(text, notifCtx);
              });
            }
          }
        } catch (error) {
          store.event('error', `Telegram update handling failed: ${safeError(error)}`);
          await telegram.sendPlain(`操作未完成：${safeError(error)}。請重試指令或查看 /status。`, 'private').catch(() => undefined);
        } finally {
          store.setSetting('telegram:update_offset', update.update_id + 1);
        }
        await notifications?.flush();
      }
      if (!stopped) channel?.polled();
    })().catch(error => {
      if (!live && (error as { status?: number }).status === 409) {
        // Taking turns with a live instance would lose it updates.
        if (!yielded) store.event('warn', 'Another program is using this Telegram bot, so this preview leaves it alone');
        yielded = true;
      } else if (!pollFailures++) store.event('warn', `Telegram command polling failed: ${safeError(error)}`);
    }).finally(async () => { try { await notifications?.flush(); } finally { commands = undefined; } });
  };

  const start = (): void => {
    if (started || stopped) return;
    started = true;
    const every = (ms: number, task: () => Promise<void>): void => {
      const timer = setInterval(() => { void task().catch(error => { store.event('error', `Background task failed: ${safeError(error)}`); }); }, ms);
      timer.unref();
      timers.add(timer);
    };
    every(config.pollSeconds * 1000, once);
    if (live && telegram && collectors.some(c => config.sources.includes(c.platform))) every(60_000, () => {
      if (deadlines || stopped || !engine.telegramDeadlines().length) return Promise.resolve();
      return deadlines = heavy.run(async () => { if (!stopped && await engine.checkTelegramDeadlines()) await worker.run(); })
        .finally(() => { deadlines = undefined; });
    });
    const maintain = async (): Promise<void> => {
      const now = new Date().toISOString();
      const pruned = store.prune(now);
      const media = await pruneMedia(config.dataDir, store.mediaInUse(), Date.parse(now));
      if (!stopped && pruned.events + pruned.settings + media) {
        store.event('info', `Housekeeping removed ${pruned.events} old events, ${pruned.settings} finished bookkeeping entries and ${media} unused media files`);
      }
    };
    void maintain().catch(error => { if (!stopped) store.event('warn', `Housekeeping failed: ${safeError(error)}`); });
    every(86_400_000, maintain);
    if (live && telegram) every(15_000, () => notifications!.flush());
    if (listening && telegram) {
      const botId = /^(\d+):/.exec(config.telegram.token)?.[1];
      if (botId && store.setting('telegram:bot_id', '') !== botId) store.transaction(() => {
        if (store.setting('telegram:bot_id', '')) {
          store.setSetting('telegram:update_offset', 0);
          store.setSetting('telegram:session_until', 0);
          store.setSetting('settings:greeted', false);
        }
        store.setSetting('telegram:bot_id', botId);
      });
      if (panel && panelCtx) void control.run(() => panel.started(panelCtx)).catch(error => { store.event('warn', `The settings menu could not be sent: ${safeError(error)}`); });
      menu = telegram.setMyCommands(TELEGRAM_COMMANDS.map(({ command, description }) => ({ command, description })))
        .catch(error => { store.event('error', `Telegram setMyCommands failed: ${safeError(error)}`); });
      // Long-poll loop: re-arm only after each getUpdates settles, with exponential back-off on failure.
      const pollLoop = (): void => {
        if (stopped || yielded) return;
        void commandCycle().catch(error => { store.event('error', `Background task failed: ${safeError(error)}`); })
          .finally(() => {
            if (stopped) return;
            const timer = setTimeout(() => { timers.delete(timer); pollLoop(); }, Math.min(60_000, 500 * 2 ** pollFailures));
            timer.unref();
            timers.add(timer);
          });
      };
      pollLoop();
    }
  };

  return {
    config, store, engine, worker, collectors, publishers, telegram, transport, start, once,
    scan: () => runCycle(false),
    scanning: () => Boolean(cycle),
    /** Resolves when nothing is being read or sent. */
    idle: () => heavy.idle(),
    stop: () => {
      if (stopping) return stopping;
      stopped = true;
      shutdown.abort();
      for (const timer of timers) clearInterval(timer);
      const workerStopped = worker.stop();
      return stopping = (async () => {
        await Promise.allSettled([cycle, commands, menu, deadlines, workerStopped]);
        await heavy.drain();
        await control.drain();
        await notifications?.flush();
        try { for (const c of collectors) await c.close?.(); }
        finally { releaseLock(); store.close(); }
      })();
    },
  };
}
