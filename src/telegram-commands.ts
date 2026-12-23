import type { Engine, Worker } from './engine.js';
import { safeError } from './errors.js';
import { LABELS, PLATFORM_NAMES, ago, describe, readableEvent } from './labels.js';
import { normalizeXHandle, type MentionTargets } from './mentions.js';
import type { TelegramClient } from './platforms/telegram.js';
import type { Store } from './store.js';
import { deletionButtons, deletionNotice, extractXStatus } from './telegram-notifications.js';
import type { Destination } from './types.js';

export const parseCommand = (raw: string): string => raw.trim().split(/\s+/u)[0]?.split('@')[0]?.toLowerCase() ?? '';

interface CommandContext { engine: Engine; telegram: TelegramClient; store: Store; worker: Worker }

export const TELEGRAM_COMMANDS: Array<{ command: string; args?: string; description: string }> = [
  { command: 'help', description: '顯示所有指令說明' },
  { command: 'settings', description: '設定：各平台的接收與發送開關、帳號、時間' },
  { command: 'status', description: '查看目前的任務、批次與近期事件' },
  { command: 'sync', description: '立即檢查一次' },
  { command: 'pending', description: '列出等待你處理的批次與其 ID' },
  { command: 'map', args: '<X_ID> [bluesky=ID sharkey=ID telegram=ID]', description: '查看或設定 ID 映射；平台=- 可清除單一平台' },
  { command: 'maps', description: '列出所有 X 到其他平台的 ID 映射' },
  { command: 'unmap', args: '<X_ID>', description: '刪除這個 X ID 的所有平台映射' },
  { command: 'approve', args: '<batchId>', description: '批准一個被保留的批次，發布到下游' },
  { command: 'skip', args: '<batchId>', description: '略過（不同步）某個批次' },
  { command: 'mirror', args: '<id> [X_URL]', description: '標記為你手動鏡像，之後不再同步' },
  { command: 'retry', args: '<jobId>', description: '重試一個明確失敗的工作' },
  { command: 'resync', args: '<jobId>', description: 'retry 別名：重試明確失敗的工作' },
  { command: 'reconcile', args: '<jobId>', description: '對帳後重試 unknown 工作（先自行確認遠端沒有重複貼文）' },
  { command: 'cancel', args: '<jobId>', description: '放棄發不出去的工作（不再發送或重試）' },
  { command: 'deleted', args: '<jobId>', description: '確認已手動刪除失敗工作的所有 Telegram 副本' },
  { command: 'retract', args: '<batchId>', description: '撤回已發布的貼文：刪除各平台上的副本（原文不動）' },
  { command: 'pause', description: '暫停發布（照常讀取，刪除副本也照常）' },
  { command: 'resume', description: '恢復發布，補送暫停期間累積的工作' },
  { command: 'session', description: '更新 X 登入：接著上傳 x-session.json（或在檔案說明打 /session）' },
];

const helpText = ({ config }: Engine): string => [
  '📋 Wherry 指令',
  ...TELEGRAM_COMMANDS.map(c => `/${c.command}${c.args ? ` ${c.args}` : ''} — ${c.description}`),
  '',
  '💡 更新 X 登入：打 /session 再上傳 x-session.json（或直接在檔案說明打 /session）。上傳的檔案會在安裝後自動刪除。',
  `ℹ️ 會同步這些平台上的新貼文：${config.sources.map(p => PLATFORM_NAMES[p]).join('、') || '（未設定）'}；發到：${config.destinations.map(p => PLATFORM_NAMES[p]).join('、') || '（未設定）'}。`,
  config.destinations.includes('x') ? 'ℹ️ 已開啟自動發到 X。X 不允許這種自動操作，帳號可能被限制或停用。' : 'ℹ️ 不會自動發到 X；其他平台的新貼文會提醒你手動發。',
].join('\n');

const SESSION_LABELS: Record<string, string> = { authenticated: '已登入', error: '登入失效，請重新 /session', unknown: '尚未確認', disabled: '未啟用' };
const ATTENTION = new Set(['failed', 'unknown', 'review']);

function until(iso: string): string {
  const minutes = Math.round((Date.parse(iso) - Date.now()) / 60_000);
  return minutes < 1 ? '即將發布' : minutes < 60 ? `${minutes} 分鐘後` : minutes < 1440 ? `${Math.round(minutes / 60)} 小時後` : `${Math.round(minutes / 1440)} 天後`;
}

function scheduledText(engine: Engine, batchId: string): string {
  const text = engine.store.batchPosts(batchId).map(m => m.post.text).find(Boolean) ?? '';
  return text ? `\n  「${Array.from(text).slice(0, 60).join('')}」` : '';
}

function statusText({ engine, store }: CommandContext): string {
  const { config } = engine;
  const jobs = store.visibleJobs(100);
  const tally = (['failed', 'unknown', 'review', 'pending', 'running'] as const)
    .map(state => [state, jobs.filter(j => j.state === state).length] as const).filter(([, n]) => n)
    .map(([state, n]) => `${LABELS[state]} ${n}`).join(' · ');
  const attention = jobs.filter(j => ATTENTION.has(j.state)).slice(0, 8).map(j =>
    `• ${j.destination} ${j.aggregateId}：${LABELS[j.state]}${j.error ? `（${j.error.slice(0, 80)}）` : ''}\n  ${j.state === 'unknown' ? '/reconcile' : '/retry'} ${j.id}\n  /cancel ${j.id}${j.kind === 'retract' && j.destination === 'telegram' ? `\n  /deleted ${j.id}\n${engine.telegramDeletionLinks(j).join('\n')}` : ''}`);
  const events = store.events(8).map(e => `${e.level === 'error' ? '❌' : e.level === 'warn' ? '⚠️' : '•'} ${ago(e.at)}：${(readableEvent(e.message) ?? e.message).slice(0, 120)}`);
  return [
    '📊 Wherry 狀態',
    `模式：${config.mode === 'live' ? '正式（會發布）' : '預覽（不會發布）'}`,
    ...(store.setting('paused', false) ? ['⏸ 發布已暫停（/resume 恢復）'] : []),
    `X 登入：${SESSION_LABELS[store.setting<string>('x:session_state', config.x.enabled ? 'unknown' : 'disabled')] ?? '尚未確認'}`,
    `待你決定：${engine.heldBatches().length} 批、${store.telegramDeletionFailures().length} 筆 Telegram 刪除失敗（/pending 查看）`,
    `工作：${tally || '沒有進行中的工作'}`,
    ...(attention.length ? ['', '需要處理：', ...attention] : []),
    ...(events.length ? ['', '近期事件：', ...events] : []),
  ].join('\n');
}

const SIMPLE_ACTIONS: Record<string, { verb: Parameters<Engine['action']>[0]; kick?: boolean; reply: (id: string, ctx: CommandContext) => string }> = {
  '/skip': { verb: 'skip', reply: (id, { engine }) => id.startsWith('local:') ? `已取消排程${scheduledText(engine, id).trim() ? `：${scheduledText(engine, id).trim()}` : ` ${id}`}，不會發布。` : `已跳過 ${id}` },
  '/approve': { verb: 'approve', kick: true, reply: id => `已批准 ${id}，正在背景發布到下游；狀態請看 /status。` },
  '/retry': { verb: 'retry', kick: true, reply: id => `已排入重試 ${id}（背景執行）` },
  '/resync': { verb: 'retry', kick: true, reply: id => `已排入重試 ${id}（背景執行）` },
  '/reconcile': { verb: 'reconcile', kick: true, reply: id => `已對帳並排入重新發送 ${id}（背景執行）。若剛才你在該平台看到已發出的貼文，請改用 /mirror 或 /skip，避免重複。` },
  '/cancel': { verb: 'cancel', reply: id => `已放棄 ${id}，不會再發送或重試。` },
  '/deleted': { verb: 'deleted', reply: id => `已記錄 ${id} 的 Telegram 副本已手動刪除，工作已完成。` },
  '/retract': { verb: 'retract', kick: true, reply: id => `正在從各平台刪除 ${id} 的副本，結果請看 /status。原文不受影響。` },
};

export async function handleCommand(raw: string, context: CommandContext): Promise<void> {
  const parts = raw.trim().split(/\s+/u);
  const command = parseCommand(raw);
  if (!command.startsWith('/')) return;
  const id = parts[1], extra = parts.slice(2).join(' ');
  const send = (text: string) => context.telegram.sendPlain(text, 'private');
  try {
    if (command === '/help' || command === '/start') await send(helpText(context.engine));
    else if (command === '/status') await send(statusText(context).slice(0, 3900));
    else if (command === '/pending') {
      const held = context.engine.heldBatches();
      const reminders = context.store.pendingReminders(context.engine.config.telegram.privateChatId);
      const deletions = context.store.telegramDeletionFailures();
      const scheduled = context.store.scheduledBatches(20);
      const at = (iso: string) => new Date(iso).toLocaleString('zh-TW', { month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
      const decide = [
        ...held.map(b => `• ${LABELS[b.state]}：${describe(b.reason)}${b.text ? `\n  「${Array.from(b.text).slice(0, 60).join('')}」` : ''}\n  ${b.approvable ? `/approve ${b.id} · ` : ''}/skip ${b.id} · /mirror ${b.id}`),
        ...reminders.map(r => `• X 提醒：${r.aggregateId}\n  請操作原提醒，或 /mirror ${r.aggregateId} <X_URL>`),
      ];
      const body = [
        decide.length || deletions.length ? [`等你決定（${decide.length + deletions.length}）`, ...decide, ...(deletions.length ? [`• Telegram 副本刪不掉 ${deletions.length} 筆（下方各一則通知）`] : [])].join('\n') : '',
        scheduled.length ? [`排程中（${scheduled.length}）`, ...scheduled.map(b => `• ${at(b.dueAt)}（${until(b.dueAt)}）→ ${b.destinations.map(d => PLATFORM_NAMES[d] ?? d).join('、')}${scheduledText(context.engine, b.id)}\n  取消：/skip ${b.id}`)].join('\n') : '',
      ].filter(Boolean).join('\n\n') || '目前沒有等你決定的事，也沒有排程中的貼文。';
      await send(body);
      for (const job of deletions) await context.telegram.sendPlain(deletionNotice(job, context.engine), 'private', deletionButtons(job));
    } else if (command === '/map' || command === '/maps' || command === '/unmap') {
      let reply: string;
      try {
        const show = (handle: string, targets: MentionTargets): string => `X @${handle}\n${(['bluesky', 'sharkey', 'telegram'] as const)
          .map(platform => `  ${platform}：${targets[platform] ? `@${targets[platform]}` : '未設定（連回 X）'}`).join('\n')}`;
        if (command === '/maps') {
          if (parts.length !== 1) throw new Error('用法：/maps');
          reply = [...context.store.mentionMappings()].map(([handle, targets]) => show(handle, targets)).join('\n\n') || '目前沒有 ID 映射。用 /map <X_ID> bluesky=ID sharkey=ID telegram=ID 加入。';
        } else {
          if (!id || (command === '/unmap' && parts.length > 2)) throw new Error(`用法：${command} <X_ID>${command === '/map' ? ' [bluesky=ID sharkey=ID telegram=ID]' : ''}`);
          const handle = normalizeXHandle(id);
          const patch: Partial<Record<Destination, string | null>> = {};
          for (const arg of parts.slice(2)) {
            const match = arg.match(/^(bluesky|sharkey|telegram)=(.+)$/i);
            if (!match) throw new Error('格式：/map X_ID bluesky=alice.bsky.social sharkey=@alice@dvd.chat telegram=@alice_tg；平台=- 可清除。');
            const platform = match[1]!.toLowerCase() as Destination;
            if (Object.hasOwn(patch, platform)) throw new Error(`平台 ${platform} 重複填寫。`);
            patch[platform] = match[2] === '-' ? null : match[2]!;
          }
          if (command === '/unmap') reply = context.store.deleteMentionMapping(handle) ? `已刪除 @${handle} 的 ID 映射。` : `@${handle} 沒有 ID 映射。`;
          else {
            const targets = parts.length > 2 ? context.store.setMentionMapping(handle, patch) : context.store.mentionMapping(handle);
            reply = `${parts.length > 2 ? '已儲存 ID 映射。\n' : ''}${show(handle, targets)}`;
          }
        }
      } catch (error) { reply = `ID 映射未變更：${error instanceof Error ? error.message : '輸入無效'}`; }
      await send(reply);
    } else if (command === '/mirror' && id) {
      if (extra) {
        const link = extractXStatus(extra, context.engine.config.x.handle);
        if (!link) throw new Error('請提供一個完整、屬於自己的 X 推文網址');
        const result = context.engine.registerManualMirror(id, link.id);
        for (const r of context.store.pendingReminders(context.engine.config.telegram.privateChatId)) {
          if (r.aggregateId === id) context.store.setReminderState(r.messageId, r.chatId, 'linked', link.url);
        }
        await send(`已登記 ${link.url}。${result.alreadyDelivered ? '⚠️ 已有發布紀錄，請檢查遠端貼文。' : '已阻止後續反向同步。'}`);
      } else { context.engine.action('mirror', id); await send(`已標記鏡像 ${id}，不會同步。`); }
    } else if (SIMPLE_ACTIONS[command] && id) {
      const action = SIMPLE_ACTIONS[command]!;
      context.engine.action(action.verb, id);
      if (action.kick) void context.worker.run().catch(() => undefined);
      await send(action.reply(id, context));
    } else if (command === '/pause') {
      context.engine.setPaused(true);
      await send('⏸ 已暫停發布。照常讀取新貼文，恢復後才會送出；原文刪掉的貼文仍會同步刪除。/resume 恢復。');
    } else if (command === '/resume') {
      context.engine.setPaused(false);
      void context.worker.run().catch(() => undefined);
      await send('▶️ 已恢復發布，累積的工作會陸續送出。');
    } else if (command === '/mirror' || SIMPLE_ACTIONS[command]) {
      await send(`${command} 需要一個 ID。例如：${command} <id>。用 /pending 查看待處理批次。`);
    } else await send('未知指令。\n\n' + helpText(context.engine));
  } catch (error) {
    context.store.event('error', `Telegram command failed: ${safeError(error)}`);
    await send(`操作失敗：${safeError(error)}`).catch(() => undefined);
  }
}
