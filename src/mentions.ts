import { cleanXLinks } from './text.js';
import type { Destination, SourcePlatform, SourcePost, TextMention, TextRange } from './types.js';

export type MentionTargets = Partial<Record<Destination, string>>;
export interface MentionText { text: string; mentions: TextMention[] }

export function normalizeXHandle(value: string): string {
  const handle = value.trim().replace(/^@/, '');
  if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) throw new Error('X ID 必須是 1–15 個英文字母、數字或底線，可加 @。');
  return handle.toLowerCase();
}

const validDomain = (value: string): boolean =>
  value.length <= 253 && value.includes('.') && /^[a-z]/i.test(value.split('.').at(-1)!)
  && value.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label));

export function normalizeMentionTarget(destination: string, value: string): string {
  const handle = value.trim().replace(/^@/, '');
  if (destination === 'bluesky') {
    if (!validDomain(handle)) throw new Error('Bluesky ID 請填完整 handle，例如 alice.bsky.social（不是顯示名稱或網址）。');
    return handle.toLowerCase();
  }
  if (destination === 'sharkey') {
    const [user, host, extra] = handle.split('@');
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(user!) || extra !== undefined || (host !== undefined && !validDomain(host))) {
      throw new Error('Sharkey ID 請填 @alice 或 @alice@dvd.chat；省略網域表示發文實例的本地帳號。');
    }
    return host ? `${user}@${host.toLowerCase()}` : user!;
  }
  if (destination === 'telegram') {
    if (!/^[A-Za-z][A-Za-z0-9_]{4,31}$/.test(handle)) throw new Error('Telegram ID 請填 5–32 字元的 @username（英文字母開頭），不是數字 user/chat ID。');
    return handle;
  }
  throw new Error('平台只能是 bluesky、sharkey 或 telegram。');
}

export function validTextMentions(text: string, mentions: TextMention[]): boolean {
  let end = 0;
  return mentions.every(m => {
    const ok = Number.isSafeInteger(m.start) && Number.isSafeInteger(m.end)
      && m.start >= end && m.end > m.start && m.end <= text.length
      && typeof m.handle === 'string' && m.handle.length > 0
      && text.slice(m.start, m.end).toLowerCase() === `@${m.handle}`.toLowerCase();
    end = m.end;
    return ok;
  });
}

export function mapMentionText(body: MentionText, transform: (text: string) => string): MentionText {
  let text = '', cursor = 0;
  const mentions: TextMention[] = [];
  for (const mention of body.mentions) {
    text += transform(body.text.slice(cursor, mention.start));
    const start = text.length;
    text += body.text.slice(mention.start, mention.end);
    mentions.push({ ...mention, start, end: text.length });
    cursor = mention.end;
  }
  return { text: text + transform(body.text.slice(cursor)), mentions };
}

/** How each platform writes a mention. Bluesky needs a domain, so a bare `@word` there is plain text. */
const NATIVE_MENTIONS: Partial<Record<SourcePlatform, RegExp>> = {
  bluesky: /(?<![\w@./])@([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+)/gi,
  sharkey: /(?<![\w@./])@([A-Za-z0-9_-]+(?:@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+)?)/g,
  telegram: /(?<![\w@./])@([A-Za-z][A-Za-z0-9_]{4,31})/g,
  argon: /(?<![\w@./])@(\w+)/g,
};

/**
 * The same `@name` belongs to someone else on another platform, so a mention is only kept where the owner mapped that
 * person; anyone else is written in a form that identifies them without tagging a stranger.
 */
export function renderNativeMentions(post: SourcePost, text: string, destination: Destination, mappings: Map<string, MentionTargets>, sharkeyHost: string): MentionText {
  const { platform } = post, pattern = NATIVE_MENTIONS[platform];
  if (!pattern || platform === destination) return { text, mentions: [] };
  const local = (handle: string): string => platform === 'sharkey' ? handle.toLowerCase().replace(`@${sharkeyHost.toLowerCase()}`, '') : handle.toLowerCase();
  let out = '', cursor = 0;
  const mentions: TextMention[] = [];
  for (const match of text.matchAll(pattern)) {
    out += text.slice(cursor, match.index);
    cursor = match.index + match[0].length;
    const handle = match[1]!;
    const known = platform === 'argon' ? undefined : [...mappings].find(([, targets]) => local(targets[platform as Destination] ?? '') === local(handle));
    const target = known && (destination === 'x' ? known[0] : known[1][destination]);
    if (target) {
      const start = out.length;
      out += `@${target}`;
      mentions.push({ handle: target, start, end: out.length });
    } else out += platform === 'telegram' ? `t.me/${handle}` : platform === 'sharkey' && !handle.includes('@') ? `${handle}@${sharkeyHost}` : handle;
  }
  return { text: out + text.slice(cursor), mentions };
}

export function renderXMentions(post: SourcePost, destination: Destination, mappings: Map<string, MentionTargets>): MentionText {
  if (post.platform !== 'x' || !post.mentions?.length) return { text: cleanXLinks(post.text), mentions: [] };
  if (!validTextMentions(post.text, post.mentions)) throw new Error('X mention offsets do not match the source text');
  let text = '', cursor = 0;
  const mentions: TextMention[] = [];
  for (const mention of post.mentions) {
    text += cleanXLinks(post.text.slice(cursor, mention.start));
    const target = mappings.get(mention.handle.toLowerCase())?.[destination];
    if (target) {
      const handle = normalizeMentionTarget(destination, target);
      const start = text.length;
      text += `@${handle}`;
      mentions.push({ handle, start, end: text.length });
    } else {
      if (text && !/\s$/u.test(text)) text += ' ';
      text += `https://x.com/${mention.handle}`;
      if (mention.end < post.text.length && !/^\s/u.test(post.text.slice(mention.end))) text += ' ';
    }
    cursor = mention.end;
  }
  return { text: text + cleanXLinks(post.text.slice(cursor)), mentions };
}

export function sliceRanges<T extends TextRange>(ranges: T[], start: number, end: number): T[] {
  return ranges.filter(r => r.start >= start && r.end <= end).map(r => ({ ...r, start: r.start - start, end: r.end - start }));
}
