import type { AppConfig } from '../config.js';
import { rasterFormat, saveUpload, UnsupportedMediaError } from '../media.js';
import { Store, telegramSource } from '../store.js';
import type { Attachment, Collector, SourcePost, SourceSnapshot } from '../types.js';
import { saveVideoUpload } from '../video.js';
import { telegramMessageLinks, type TelegramChannelPost, type TelegramClient, type TelegramEntity, type TelegramFile } from './telegram.js';

/** Bots cannot look back through a channel: each post arrives once, so it is kept here until it has been collected. */
interface Received { post: TelegramChannelPost; at: string }

const INBOX = 'telegram:inbox';
const POLLED = 'telegram:polled_at';
const ALBUM_SETTLE_MS = 10_000;
const DOWNLOAD_RETRY_MS = 3600_000;
/** The Bot API does not hand out larger files. */
const MAX_BOT_DOWNLOAD = 20_000_000;

const hasContent = (post: TelegramChannelPost): boolean => Boolean(post.text || post.caption || post.photo || post.video || post.animation
  || post.document || post.audio || post.voice || post.video_note || post.sticker || post.poll);

/** Telegram keeps a labelled link's address outside the text; other platforms only get to see what is written. */
function spellOutLinks(text: string, entities: TelegramEntity[] = []): string {
  let out = '', cursor = 0;
  for (const { type, offset, length, url } of [...entities].sort((a, b) => a.offset - b.offset)) {
    const end = offset + length;
    if (type !== 'text_link' || !url || offset < cursor || /^tg:/i.test(url)) continue;
    const label = text.slice(offset, end);
    out += text.slice(cursor, end) + (label.trim() === url || `${label.trim()}/` === url ? '' : ` ${url}`);
    cursor = end;
  }
  return out + text.slice(cursor);
}

export class TelegramChannel implements Collector {
  readonly platform = 'telegram' as const;
  private readonly downloads = new Map<string, Attachment>();

  constructor(private readonly config: AppConfig, private readonly client: Pick<TelegramClient, 'downloadFile'>, private readonly store: Store, private readonly now: () => number = Date.now) {}

  private isOwnChannel(chat: TelegramChannelPost['chat']): boolean {
    const wanted = this.config.telegram.publicChatId.toLowerCase();
    return String(chat.id) === wanted || (Boolean(chat.username) && `@${chat.username!.toLowerCase()}` === wanted);
  }

  /** Keeps a channel post for the next scan. Call before moving the update offset on, or a crash would lose it. */
  receive(post: TelegramChannelPost): boolean {
    if (!this.isOwnChannel(post.chat) || !hasContent(post)) return false;
    const inbox = this.store.setting<Received[]>(INBOX, []);
    if (!inbox.some(item => item.post.message_id === post.message_id)) this.store.setSetting(INBOX, [...inbox, { post, at: new Date(this.now()).toISOString() }]);
    return true;
  }

  /** Every update up to now has been received, so a scan is as fresh as this moment. */
  polled(): void { this.store.setSetting(POLLED, new Date(this.now()).toISOString()); }

  async collect(): Promise<SourceSnapshot> {
    const now = this.now(), warnings: string[] = [];
    const inbox = this.store.setting<Received[]>(INBOX, []);
    const groups = new Map<string, Received[]>();
    for (const item of inbox) {
      const key = item.post.media_group_id ?? `message:${item.post.message_id}`;
      groups.set(key, [...groups.get(key) ?? [], item]);
    }
    const posts: SourcePost[] = [], collected = new Set<number>();
    for (const items of groups.values()) {
      items.sort((a, b) => a.post.message_id - b.post.message_id);
      const root = items[0]!.post, last = Math.max(...items.map(item => Date.parse(item.at)));
      if (this.store.getPost('telegram', telegramSource(this.config.telegram.publicChatId, root.message_id))) { for (const item of items) collected.add(item.post.message_id); continue; }
      // The photos of an album arrive as separate posts.
      if (root.media_group_id && now - last < ALBUM_SETTLE_MS) continue;
      const post = await this.read(items.map(item => item.post), now - last > DOWNLOAD_RETRY_MS);
      if (post) posts.push(post); else warnings.push('a file of a Telegram post could not be downloaded yet; it is tried again on the next scan');
    }
    if (collected.size) {
      // Read again: more may have arrived during the downloads.
      this.store.setSetting(INBOX, this.store.setting<Received[]>(INBOX, []).filter(item => !collected.has(item.post.message_id)));
      for (const item of inbox) if (collected.has(item.post.message_id)) this.downloads.delete(String(item.post.message_id));
    }
    if (this.config.mode !== 'live' && !this.store.setting(POLLED, '')) warnings.push('Telegram posts only arrive while the service runs');
    const seen = [this.store.setting<string>(POLLED, ''), ...inbox.map(item => item.at)].sort().at(-1)!;
    return { platform: 'telegram', accountId: this.config.telegram.publicChatId, posts, fetchedAt: seen || new Date(now).toISOString(), complete: true, warnings };
  }

  private async read(messages: TelegramChannelPost[], givingUp: boolean): Promise<SourcePost | undefined> {
    const root = messages[0]!, chatId = this.config.telegram.publicChatId;
    const attachments: Attachment[] = [];
    let complete = true;
    for (const message of messages) {
      const media = await this.attachment(message);
      if (media === 'retry' && !givingUp) return undefined;
      if (media === 'retry' || media === 'unreadable') complete = false;
      else if (media) attachments.push(media);
    }
    const words = messages.map(m => spellOutLinks(m.text ?? m.caption ?? '', m.entities ?? m.caption_entities)).filter(Boolean).join('\n\n');
    const hidden = messages.some(m => m.has_media_spoiler || [...m.entities ?? [], ...m.caption_entities ?? []].some(e => e.type === 'spoiler'));
    const replyTo = messages.map(m => m.reply_to_message?.message_id).find(id => id !== undefined);
    const url = telegramMessageLinks({ id: '', chatId: root.chat.username ? `@${root.chat.username}` : String(root.chat.id), messageIds: [root.message_id] })[0];
    return {
      platform: 'telegram', id: telegramSource(chatId, root.message_id), authorId: chatId, createdAt: new Date(root.date * 1000).toISOString(), text: words,
      replyToId: replyTo === undefined ? null : telegramSource(chatId, replyTo), replyToAuthorId: replyTo === undefined ? null : chatId,
      relationKnown: true, visibility: 'public', attachments, metadataComplete: complete,
      ...(url ? { url } : {}), ...(hidden ? { sensitive: true } : {}), ...(root.poll ? { poll: true } : {}), ...(root.forward_origin ? { repost: true } : {}),
    };
  }

  private async attachment(message: TelegramChannelPost): Promise<Attachment | 'retry' | 'unreadable' | undefined> {
    const { photo, video, animation, document } = message;
    const file: TelegramFile | undefined = photo?.at(-1) ?? video ?? animation ?? document;
    if (!file) return message.audio || message.voice || message.video_note || message.sticker ? { kind: 'unknown', alt: '' } : undefined;
    const limit = Math.min(this.config.maxDownloadBytes, MAX_BOT_DOWNLOAD), key = String(message.message_id);
    const known = this.downloads.get(key);
    if (known) return known;
    const isVideo = Boolean(video ?? animation) || Boolean(document?.mime_type?.startsWith('video/'));
    if (!isVideo && !photo && !document?.mime_type?.startsWith('image/')) return { kind: 'unknown', alt: '' };
    // Without video sync the post is held for that reason; there is nothing to download.
    if (isVideo && !this.config.media.video) return { kind: 'video', alt: '' };
    if ((file.file_size ?? 0) > limit) return 'unreadable';
    let bytes: Buffer;
    try { bytes = Buffer.from(await this.client.downloadFile(file.file_id, limit)); }
    catch (error) { return /too big|over the \d+ limit/i.test(error instanceof Error ? error.message : '') ? 'unreadable' : 'retry'; }
    try {
      const saved = isVideo ? { ...await saveVideoUpload(bytes, '', { ...this.config, ...this.config.media }), ...(animation ? { animated: true } : {}) }
        : rasterFormat(bytes) ? await saveUpload(bytes, '', this.config) : { kind: 'unknown' as const, alt: '' };
      this.downloads.set(key, saved);
      return saved;
    } catch (error) { return error instanceof UnsupportedMediaError ? 'unreadable' : 'retry'; }
  }
}
