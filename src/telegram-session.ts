import type { AppConfig } from './config.js';
import { safeError } from './errors.js';
import { MAX_SESSION_BYTES, parseSessionFile, type SessionFile } from './platforms/session.js';
import type { TelegramClient, TelegramUpdateMessage } from './platforms/telegram.js';
import { installSession } from './platforms/x.js';
import type { Store } from './store.js';

/** Signing Wherry in to X again by sending the bot a session file. */
interface SessionUpload { file: SessionFile; note: string }

export async function receiveSessionUpload(message: TelegramUpdateMessage, context: { config: AppConfig; telegram: TelegramClient; store: Store }): Promise<SessionUpload | undefined> {
  const document = message.document!;
  if (!/\.json$/i.test(document.file_name || '')) {
    await context.telegram.sendPlain('收到檔案，但不是 .json；請上傳 export-session 產生的 x-session.json。', 'private').catch(() => undefined);
    return undefined;
  }
  const chatId = context.config.telegram.privateChatId;
  try {
    const bytes = await context.telegram.downloadFile(document.file_id, MAX_SESSION_BYTES);
    let deleted = false;
    try { await context.telegram.deleteMessage(chatId, message.message_id); deleted = true; }
    catch (error) { context.store.event('error', `Could not delete uploaded session message: ${safeError(error)}`); }
    return { file: parseSessionFile(bytes), note: deleted ? '已刪除你上傳的檔案訊息。' : '⚠️ 無法自動刪除該檔案訊息，請你手動刪除，以免憑證留在對話中。' };
  } catch (error) {
    context.store.event('error', `X session upload failed: ${safeError(error)}`);
    await context.telegram.deleteMessage(chatId, message.message_id).catch(() => undefined);
    await context.telegram.sendPlain(`session 安裝失敗：${safeError(error)}（已嘗試刪除上傳的檔案訊息）`, 'private').catch(() => undefined);
    return undefined;
  }
}

export async function installSessionUpload({ file, note }: SessionUpload, context: { config: AppConfig; telegram: TelegramClient; store: Store }, stopping: boolean): Promise<boolean> {
  try {
    if (stopping) throw new Error('服務正在停止，請在重新啟動後再上傳一次');
    const result = await installSession(context.config.x, file);
    context.store.setSetting('x:session_state', result.authenticated ? 'authenticated' : 'error');
    if (result.authenticated) context.store.setSetting('x:session_handle', context.config.x.handle);
    context.store.event('info', `X session uploaded via Telegram for @${file.handle || context.config.x.handle}; authenticated=${result.authenticated}; messageDeleted=${note.startsWith('已刪除')}`);
    await context.telegram.sendPlain(result.authenticated
      ? `✅ X session 已安裝並驗證成功，之後的檢查就能讀到你的推文了。${note}`
      : `⚠️ session 已安裝，但驗證時仍看到登入/驗證畫面（cookie 可能過期或被要求重新驗證，請在本機重新 login 後再匯出）。${note}`, 'private');
    return result.authenticated;
  } catch (error) {
    context.store.event('error', `X session upload failed: ${safeError(error)}`);
    await context.telegram.sendPlain(`session 安裝失敗：${safeError(error)}。${note}`, 'private').catch(() => undefined);
    return false;
  }
}
