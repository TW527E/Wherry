import { readFile } from 'node:fs/promises';
import type { AppConfig } from '../config.js';
import { isSensitiveContent, warningPrefix } from '../content-warning.js';
import { nativePollPayload } from '../poll.js';
import type { InlineButton, PreparedMedia, PublishContext, PublishPart, Publisher, RemoteRef, Transport } from '../types.js';
import { DESTINATION_MAX_MEDIA } from '../media.js';
import { fixupUrl, htmlEscape, htmlWithLinks, isArticleUrl, splitText } from '../text.js';
import { PlatformError, multipart, nonempty, object, positiveInteger, requestJson, schemaError, uploadTimeout, type MultipartFile } from './parse.js';

export type TelegramAudience = 'private' | 'public';
interface TelegramResponse<T> { ok: boolean; result?: T; description?: string; parameters?: { retry_after?: number } }
interface TelegramMessage { message_id: number; chat: { id: number | string }; media_group_id?: string }

const MAX_TEXT = 4096;
const MAX_CAPTION = 1024;
const COPYABLE_COMMAND = /(?<=^|[\s（(])\/[a-z]+(?: [\w:./%-]+)+/gm;

export function telegramMessageLinks(ref: RemoteRef): string[] {
  const chat = ref.chatId ?? '';
  const path = /^-100[1-9]\d*$/.test(chat) ? `c/${chat.slice(4)}`
    : /^@[A-Za-z][A-Za-z0-9_]{3,31}$/.test(chat) ? chat.slice(1) : undefined;
  return path ? (ref.messageIds ?? []).filter(id => Number.isSafeInteger(id) && id > 0).map(id => `https://t.me/${path}/${id}`) : [];
}

const nothingToEdit = (error: unknown): boolean => error instanceof PlatformError && error.status === 400
  && /message is not modified|message to edit not found|MESSAGE_ID_INVALID/i.test(error.message);

// Suppress preview when sensitive (would bypass spoiler) or when only the trailing X link is present.
// A quoted tweet is named outright: Telegram would otherwise preview whichever link comes first.
const linkPreview = (part: PublishPart): { link_preview_options?: { is_disabled: true } | { url: string } } => {
  if (isSensitiveContent(part) || !(part.links?.length || /https?:\/\//i.test(part.text))) return { link_preview_options: { is_disabled: true } };
  const quoted = part.links?.find(link => isArticleUrl(link.url));
  return quoted ? { link_preview_options: { url: quoted.url } } : {};
};

const sentMedia = (part: PublishPart): Pick<RemoteRef, 'media'> => part.media.length
  ? { media: part.media.map(item => ({ sha256: item.sha256, ...(isSensitiveContent(part) ? { sensitive: true } : {}) })) } : {};

const button = (b: InlineButton) => b.url ? { text: b.text, url: b.url } : { text: b.text, callback_data: b.data };
/** Each entry is a row of its own; a list of buttons shares one. */
export type ButtonRows = Array<InlineButton | InlineButton[]>;
const keyboard = (rows: ButtonRows) => ({ inline_keyboard: rows.map(row => [row].flat().map(button)) });

/** What the bot needs in a channel, and what its owner needs there to grant it. Telegram adds the bot when one is picked. */
const CHANNEL_RIGHTS = { is_anonymous: false, can_manage_chat: true, can_delete_messages: false, can_manage_video_chats: false, can_restrict_members: false, can_promote_members: false,
  can_change_info: false, can_invite_users: false, can_post_stories: false, can_edit_stories: false, can_delete_stories: false, can_post_messages: true };
export const PICK_CHANNEL = '選擇頻道', CANCEL = '取消';

export class TelegramClient implements Publisher {
  readonly destination = 'telegram' as const;
  constructor(private readonly config: AppConfig['telegram'], private readonly transport: Transport, private readonly now: () => Date = () => new Date()) {}

  private chat(audience: TelegramAudience): string {
    const value = audience === 'private' ? this.config.privateChatId : this.config.publicChatId;
    if (!value) throw new Error(`Telegram ${audience} chat is not configured`);
    return value;
  }
  private endpoint(method: string): string { return `https://api.telegram.org/bot${this.config.token}/${method}`; }
  private async call<T>(method: string, body: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    const response = await requestJson(this.transport, this.endpoint(method), {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), maxBytes: 2_000_000, timeoutMs, ...(signal ? { signal } : {}),
    }, `Telegram ${method}`, true) as TelegramResponse<T>;
    if (response.ok !== true || response.result === undefined) throw schemaError(`Telegram ${method}`, true);
    return response.result;
  }
  private async upload(method: string, fields: Record<string, string>, files: MultipartFile[]): Promise<TelegramMessage[]> {
    const form = multipart(fields, files);
    const response = await requestJson(this.transport, this.endpoint(method), {
      method: 'POST', headers: { 'content-type': form.contentType }, body: form.body, maxBytes: 2_000_000, timeoutMs: uploadTimeout(form.body.length),
    }, `Telegram ${method}`, true) as TelegramResponse<TelegramMessage | TelegramMessage[]>;
    const messages = [response.result ?? []].flat();
    if (!response.ok || !messages.length) throw schemaError(`Telegram ${method}`, true);
    return messages;
  }

  async publish(part: PublishPart, context: PublishContext): Promise<RemoteRef> {
    const audience = context.audience ?? 'public', chatId = this.chat(audience);
    const reply = context.parent?.messageIds?.[0] ? { message_id: context.parent.messageIds[0], allow_sending_without_reply: false }
      : part.quote?.messageIds?.[0] && part.quote.chatId === chatId ? { message_id: part.quote.messageIds[0], allow_sending_without_reply: true } : undefined;
    const sensitive = isSensitiveContent(part);
    if (part.poll) {
      if (sensitive) throw new PlatformError('Telegram native polls cannot hide their questions/options with a spoiler', { code: 'SensitivePollUnsupported' });
      if (part.media.length || part.buttons?.length) throw new PlatformError('A native poll must be a separate durable Telegram step', { code: 'InvalidPollPart' });
      const poll = nativePollPayload(part.poll, 'telegram', this.now().getTime());
      if (!part.text.trim() || Array.from(part.text).length > 300) throw new PlatformError('Telegram poll questions must be 1–300 characters', { code: 'InvalidPollQuestion' });
      const sourceUrl = part.sourceUrl && fixupUrl(part.sourceUrl)?.replace('https://fixupx.com/', 'https://x.com/');
      if (!sourceUrl) throw new PlatformError('A native X poll requires a valid source link', { code: 'InvalidPollSource' });
      const closeDate = Math.floor(poll.expiresAt / 1000);
      const result = await this.call<TelegramMessage>('sendPoll', {
        chat_id: chatId, question: part.text, options: poll.choices.map(text => ({ text })),
        is_anonymous: true, type: 'regular', allows_multiple_answers: false, close_date: closeDate,
        ...(reply ? { reply_parameters: reply } : {}),
        reply_markup: { inline_keyboard: [[{ text: 'X 原投票（票數獨立）', url: sourceUrl }]] },
      });
      const returned = object(result), created = object(returned?.poll);
      if (!positiveInteger(returned?.message_id) || !created || !nonempty(created.id)
        || created.question !== part.text || created.type !== 'regular' || created.is_anonymous !== true
        || created.allows_multiple_answers !== false || created.close_date !== closeDate
        || !Array.isArray(created.options) || created.options.length !== poll.choices.length
        || created.options.some((c, i) => object(c)?.text !== poll.choices[i])) throw schemaError('Telegram sendPoll', true);
      return { id: String(result.message_id), messageIds: [result.message_id], chatId, sentAt: this.now().toISOString() };
    }
    if (part.media.length > DESTINATION_MAX_MEDIA.telegram) throw new Error(`Telegram publisher accepts at most ${DESTINATION_MAX_MEDIA.telegram} images or videos per durable step`);
    const rendered = this.render(part, audience);
    const replyField: Record<string, string> = reply ? { reply_parameters: JSON.stringify(reply) } : {};
    const spoiler: Record<string, string> = sensitive ? { has_spoiler: 'true' } : {};
    const kind = (item: PreparedMedia): 'video' | 'photo' => item.mimeType === 'video/mp4' ? 'video' : 'photo';
    const file = async (item: PreparedMedia, field: string, name: string): Promise<MultipartFile> => item.mimeType === 'video/mp4'
      ? { field, filename: `${name}.mp4`, mimeType: item.mimeType, bytes: await readFile(item.path) }
      : { field, filename: `${name}.${item.mimeType === 'image/png' ? 'png' : 'jpg'}`, mimeType: item.mimeType, bytes: item.bytes };
    let sent: TelegramMessage[];
    if (part.media.length === 1) {
      const item = part.media[0]!;
      const [method, field] = item.mimeType !== 'video/mp4' ? ['sendPhoto', 'photo'] : item.animated ? ['sendAnimation', 'animation'] : ['sendVideo', 'video'];
      sent = await this.upload(method, {
        chat_id: chatId, caption: rendered, parse_mode: 'HTML',
        ...(method === 'sendVideo' ? { supports_streaming: 'true' } : {}), ...spoiler, ...replyField,
      }, [await file(item, field, 'crosspost')]);
    } else if (part.media.length > 1) {
      const media = part.media.map((item, i) => ({
        type: kind(item), media: `attach://${kind(item)}${i}`,
        ...(kind(item) === 'video' ? { supports_streaming: true } : {}),
        ...(sensitive ? { has_spoiler: true } : {}),
        ...(i === 0 ? { caption: rendered, parse_mode: 'HTML' } : {}),
      }));
      const files = await Promise.all(part.media.map((item, i) => file(item, `${kind(item)}${i}`, `crosspost-${i}`)));
      sent = await this.upload('sendMediaGroup', { chat_id: chatId, media: JSON.stringify(media), ...replyField }, files);
    } else {
      const markup = part.buttons?.length ? { reply_markup: { inline_keyboard: [part.buttons.filter(b => !b.url).map(button), ...part.buttons.filter(b => b.url).map(b => [button(b)])] } } : {};
      sent = [await this.call<TelegramMessage>('sendMessage', {
        chat_id: chatId, text: rendered, parse_mode: 'HTML', ...linkPreview(part), ...(reply ? { reply_parameters: reply } : {}), ...markup,
      })];
    }
    const ids = sent.map(m => m.message_id);
    return { id: String(ids[0]), messageIds: ids, chatId, sentAt: this.now().toISOString(), ...sentMedia(part) };
  }

  private render(part: PublishPart, audience: TelegramAudience): string {
    const link = audience === 'public' && part.sourceUrl ? `\n\n<a href="${htmlEscape(part.sourceUrl)}">${htmlEscape(part.sourceName ?? 'X')} 原文</a>` : '';
    const body = htmlWithLinks(part.text, part.links);
    const rendered = `${htmlEscape(warningPrefix(part))}${isSensitiveContent(part) && body ? `<tg-spoiler>${body}</tg-spoiler>` : body}${link}`;
    const withMedia = part.media.length > 0;
    if (rendered.length > (withMedia ? MAX_CAPTION : MAX_TEXT)) throw new Error(`Telegram ${withMedia ? 'caption' : 'message'} requires core text splitter before publish`);
    return rendered;
  }

  editable(ref: RemoteRef, part: PublishPart): boolean {
    return !part.poll && JSON.stringify(ref.media ?? []) === JSON.stringify(sentMedia(part).media ?? []);
  }

  async edit(ref: RemoteRef, part: PublishPart): Promise<RemoteRef> {
    if (!ref.chatId || !ref.messageIds?.length) throw new PlatformError('Not a Telegram message reference', { code: 'InvalidReference' });
    const rendered = this.render(part, 'public');
    const target = { chat_id: ref.chatId, message_id: ref.messageIds[0], parse_mode: 'HTML' };
    try {
      if (part.media.length) await this.call('editMessageCaption', { ...target, caption: rendered });
      else await this.call('editMessageText', { ...target, text: rendered, ...linkPreview(part) });
    } catch (error) { if (!nothingToEdit(error)) throw error; }
    return ref;
  }

  async sendPlain(text: string, audience: TelegramAudience = 'private', buttons: ButtonRows = []): Promise<RemoteRef> {
    const chatId = this.chat(audience);
    const messageIds: number[] = [];
    for (const chunk of splitText(text, { utf16: MAX_TEXT })) {
      const entities = Array.from(chunk.matchAll(COPYABLE_COMMAND), m => ({ type: 'code', offset: m.index, length: m[0].length }));
      const result = await this.call<TelegramMessage>('sendMessage', {
        chat_id: chatId, text: chunk, link_preview_options: { is_disabled: true },
        ...(entities.length ? { entities } : {}), ...(buttons.length ? { reply_markup: keyboard(buttons) } : {}),
      });
      messageIds.push(result.message_id);
    }
    return { id: String(messageIds[0]), messageIds, chatId };
  }

  async editMessageText(chatId: string, messageId: number, text: string, buttons: ButtonRows = []): Promise<void> {
    try {
      await this.call('editMessageText', { chat_id: chatId, message_id: messageId, text, link_preview_options: { is_disabled: true }, reply_markup: keyboard(buttons) });
    } catch (error) { if (!nothingToEdit(error)) throw error; }
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string): Promise<void> {
    await this.call('answerCallbackQuery', { callback_query_id: callbackQueryId, ...(text ? { text } : {}) }).catch(() => undefined);
  }

  /** Ask for the channel with a button under the text field, or put that button away again. */
  async askForChannel(text: string, requestId = 1): Promise<void> {
    const pick = { request_id: requestId, chat_is_channel: true, bot_administrator_rights: CHANNEL_RIGHTS, user_administrator_rights: { ...CHANNEL_RIGHTS, can_promote_members: true } };
    await this.call('sendMessage', { chat_id: this.chat('private'), text, reply_markup: { keyboard: [[{ text: PICK_CHANNEL, request_chat: pick }], [{ text: CANCEL }]], resize_keyboard: true, one_time_keyboard: true } });
  }
  async putKeyboardAway(text: string): Promise<void> {
    await this.call('sendMessage', { chat_id: this.chat('private'), text, reply_markup: { remove_keyboard: true } });
  }

  /** The name of a channel this bot can post to. */
  async channelName(chatId: string): Promise<string> {
    const member = await this.call<{ status?: string; can_post_messages?: boolean }>('getChatMember', { chat_id: chatId, user_id: Number(this.config.token.split(':')[0]) });
    if (member.status !== 'administrator' || !member.can_post_messages) throw new PlatformError('The bot is not an administrator allowed to post in that channel', { code: 'NotAdministrator' });
    const { title } = await this.call<{ title?: string }>('getChat', { chat_id: chatId });
    return title || chatId;
  }

  async botName(): Promise<string> {
    const { username } = await this.call<{ username?: string }>('getMe', {});
    if (!username) throw schemaError('Telegram getMe');
    return username;
  }

  async getUpdates(offset?: number, signal?: AbortSignal, LONG_POLL = 25): Promise<Array<{ update_id: number; message?: TelegramUpdateMessage; channel_post?: TelegramChannelPost; callback_query?: TelegramCallbackQuery }>> {
    // HTTP timeout must exceed Telegram's long-poll window so idle polls are not aborted.
    const updates: unknown = await this.call('getUpdates', {
      timeout: LONG_POLL, limit: 100, allowed_updates: ['message', 'callback_query', 'channel_post'], ...(offset === undefined ? {} : { offset }),
    }, (LONG_POLL + 10) * 1000, signal);
    if (!Array.isArray(updates)) throw schemaError('Telegram getUpdates', true);
    return updates;
  }

  async setMyCommands(commands: Array<{ command: string; description: string }>): Promise<void> { await this.call('setMyCommands', { commands }); }
  async deleteMessage(chatId: string, messageId: number): Promise<void> { await this.call('deleteMessage', { chat_id: chatId, message_id: messageId }); }

  async retract(ref: RemoteRef): Promise<void> {
    if (!ref.chatId || !ref.messageIds?.length) throw new PlatformError('Not a Telegram message reference', { code: 'InvalidReference' });
    for (const id of ref.messageIds) {
      await this.deleteMessage(ref.chatId, id).catch(error => { if (!/message to delete not found/i.test(String(object(error)?.message))) throw error; });
    }
  }

  async downloadFile(fileId: string, maxBytes: number): Promise<Uint8Array> {
    const meta = await this.call<{ file_path?: string; file_size?: number }>('getFile', { file_id: fileId });
    if (!meta.file_path) throw new Error('Telegram getFile returned no file_path');
    if (typeof meta.file_size === 'number' && meta.file_size > maxBytes) throw new Error(`File is ${meta.file_size} bytes, over the ${maxBytes} limit`);
    const response = await this.transport.request(`https://api.telegram.org/file/bot${this.config.token}/${meta.file_path}`, { method: 'GET', maxBytes });
    if (response.status < 200 || response.status >= 300) throw new Error(`Telegram file download returned HTTP ${response.status}`);
    return response.body;
  }
}

export interface TelegramDocument { file_id: string; file_name?: string; file_size?: number; mime_type?: string }
export interface TelegramUpdateMessage {
  message_id: number;
  forward_origin?: unknown;
  chat: { id: number | string; type: string };
  from?: { id: number };
  text?: string;
  caption?: string;
  document?: TelegramDocument;
  reply_to_message?: { message_id: number };
  /** The owner picked a channel with the button. */
  chat_shared?: { request_id: number; chat_id: number };
}
export interface TelegramFile { file_id: string; file_size?: number; mime_type?: string; width?: number; height?: number; duration?: number }
export interface TelegramChannelPost {
  message_id: number;
  date: number;
  chat: { id: number | string; type: string; username?: string };
  text?: string;
  caption?: string;
  entities?: TelegramEntity[];
  caption_entities?: TelegramEntity[];
  photo?: TelegramFile[];
  video?: TelegramFile;
  animation?: TelegramFile;
  document?: TelegramFile;
  audio?: object; voice?: object; video_note?: object; sticker?: object; poll?: object;
  media_group_id?: string;
  has_media_spoiler?: boolean;
  forward_origin?: object;
  reply_to_message?: { message_id: number };
}
export interface TelegramEntity { type: string; offset: number; length: number; url?: string }
export interface TelegramCallbackQuery {
  id: string;
  from: { id: number };
  data?: string;
  message?: { message_id: number; chat: { id: number | string; type: string } };
}
