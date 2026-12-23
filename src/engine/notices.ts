import { describe, PLATFORM_NAMES } from '../labels.js';
import { cleanXLinks } from '../text.js';
import type { Batch, InlineButton, PublishPart, SourcePost } from '../types.js';
import type { Batches } from './batches.js';
import { holdIsApprovable, originalUrl } from './rules.js';

/** Telegram refuses a button whose address is longer. */
const MAX_BUTTON_URL = 2000;

/** The questions sent to the owner in Telegram. */
export class Notices {
  constructor(private readonly batches: Batches) {}

  reviewNoticeText(batch: Batch, now: string = new Date().toISOString()): string {
    const posts = this.batches.members(batch.id).map(p => p.post);
    const root = posts[0];
    const url = root && originalUrl(root), name = PLATFORM_NAMES[batch.platform] ?? batch.platform;
    const excerpt = root ? Array.from(cleanXLinks(root.text)).slice(0, 100).join('') : '';
    const hold = this.batches.holdReason(batch.id);
    const lines = hold ? [
      `⚠️ 這則 ${name} 內容不會自動同步到其他平台，需要你決定。`,
      `原因：${describe(hold)}`,
      url ? `${name} 原文：${url}` : `批次：${batch.id}`,
      excerpt ? `摘要：${excerpt}` : '', '',
      ...(holdIsApprovable(hold)
        ? ['• 按「仍要發送到其他平台」＝這則其實可以同步（只是較長，發布時會自動分段成一串貼文）。', '• 按「略過」＝不要同步這則，之後不再提醒。']
        : ['• 這種內容（投票資料不完整、不支援的媒體格式等）無法自動同步；需要的話請自行手動貼到其他平台。', '• 按「略過」＝關閉這則提醒。']),
    ] : [
      `🕵️ 有一則 ${name} 內容需要你決定是否同步到其他平台。`,
      `原因：${describe(batch.reason)}`,
      url ? `${name} 原文：${url}` : `批次：${batch.id}`,
      excerpt ? `摘要：${excerpt}` : '', '',
      '• 按「發送到其他平台」＝這是新內容，立刻同步到下游。',
      '• 按「略過」＝不要同步這則。',
    ];
    if (batch.cutoffAt > now) lines.push(`• 串文還在收集中（目前讀到 ${posts.length} 則）；現在就按發送的話，之後接上的自回覆不會同步。`);
    const candidates = this.batches.mirrorCandidates(now, batch.platform);
    lines.push(candidates.length
      ? `• 按「這是我手動鏡像的」＝這則是你從其他平台手動搬來的；接著點選對應的下游貼文（目前有 ${candidates.length} 則候選），即可阻止反向同步。`
      : '• 按「這是我手動鏡像的」＝這則是你從其他平台手動搬來的，直接登記並阻止反向同步。');
    return lines.filter((line, index) => line !== '' || lines[index - 1] !== '').join('\n');
  }

  reviewNoticeButtons(batchId: string): InlineButton[] {
    const hold = this.batches.holdReason(batchId);
    return [
      ...(!hold || holdIsApprovable(hold) ? [{ text: hold ? '✅ 仍要發送到其他平台' : '✅ 發送到其他平台', data: 'rev:a' }] : []),
      { text: '🚫 略過', data: 'rev:s' },
      { text: '🪞 這是我手動鏡像的', data: 'rev:m' },
    ];
  }

  reminderNotice(members: SourcePost[]): PublishPart {
    const root = members[0]!;
    // X's own prefilled composer: the owner still reads it over and presses Post.
    const compose = `https://x.com/intent/post?text=${encodeURIComponent(cleanXLinks(root.text))}`;
    return {
      key: 'notice', sourcePostId: root.id,
      text: `🔔 你在 ${root.platform} 發了新內容。要不要也發到 X？\n下方是可直接複製的內容。請選擇：`,
      media: [], buttons: [
        { text: '1️⃣ 要發', data: 'rem:y' }, { text: '2️⃣ 不發', data: 'rem:n' },
        ...(root.text.trim() && compose.length <= MAX_BUTTON_URL ? [{ text: '✍️ 開 X 發文視窗', url: compose }] : []),
      ],
    };
  }
}
