import { DEFAULT_ARGON_SIGNATURE, DEFAULT_SHARKEY_SIGNATURE, type AppConfig } from './config.js';
import { contentWarning, isSensitiveContent, warningPrefix } from './content-warning.js';
import { PLATFORM_NAMES } from './labels.js';
import { DESTINATION_MAX_MEDIA } from './media.js';
import { sliceRanges } from './mentions.js';
import { formatXPoll, xPollUrl } from './poll.js';
import { graphemes, htmlEscape, htmlWithLinks, splitForX, splitText } from './text.js';
import type { Destination, PartSection, PollSnapshot, PreparedMedia, PublishPart, RemoteRef, SourcePost, TextLink, TextMention, TextRange } from './types.js';

/** One source post with everything the engine worked out about it, ready to be laid out for a destination. */
export interface PostBody {
  post: SourcePost;
  key: string;
  text: string;
  mentions: TextMention[];
  links: TextLink[];
  media: PreparedMedia[];
  /** The words of the post itself, before quote lines and poll notes were added. */
  written: string;
  sourceUrl?: string;
  backdate?: string;
  quoted?: RemoteRef;
  drawer?: PartSection['quote'];
}

export interface Format {
  /** Destinations without native polls get the options written out. */
  nativePolls: boolean;
  /** A labelled link as this destination shows it; `linked` when the label carries the address separately. */
  link(label: string, url: string): { text: string; linked: boolean };
  /** Lays out a whole thread: how it splits, how many files each part takes, and where the original is linked. */
  layout(bodies: PostBody[], config: AppConfig): PublishPart[];
}

const nameOf = (post: SourcePost): string => PLATFORM_NAMES[post.platform] ?? post.platform;
const origin = ({ post, sourceUrl }: PostBody): Pick<PublishPart, 'sourceUrl' | 'sourceName'> =>
  sourceUrl ? { sourceUrl, ...(post.platform === 'x' ? {} : { sourceName: nameOf(post) }) } : {};
const marking = (post: SourcePost): Pick<PublishPart, 'sensitive' | 'cw' | 'sensitiveLabels'> =>
  isSensitiveContent(post) ? { sensitive: true, cw: contentWarning(post), sensitiveLabels: post.sensitiveLabels } : {};

/** A signature the owner wrote before other sources existed may say "X" outright; other platforms then get the default one. */
export function signature(template: string, fallback: string, url: string | undefined, name: string): string {
  if (!template || !url) return '';
  return (name !== 'X' && !template.includes('{platform}') ? fallback : template).replaceAll('{url}', url).replaceAll('{platform}', name);
}
export const argonSignature = (config: AppConfig['argon'], url: string | undefined, name = 'X'): string => signature(config.signature, DEFAULT_ARGON_SIGNATURE, url && htmlEscape(url), name);

function mediaGroups(media: PreparedMedia[], size: number): PreparedMedia[][] {
  const groups: PreparedMedia[][] = [];
  for (let i = 0; i < media.length; i += size) groups.push(media.slice(i, i + size));
  return groups;
}

/** Bluesky embeds up to 10 images OR 1 video per post, preserving source order across replies. */
function blueskyMediaGroups(media: PreparedMedia[]): PreparedMedia[][] {
  const groups: PreparedMedia[][] = [];
  for (const item of media) {
    const last = groups.at(-1);
    if (last && item.mimeType !== 'video/mp4' && last[0]!.mimeType !== 'video/mp4' && last.length < DESTINATION_MAX_MEDIA.bluesky) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

/** Splits raw text so HTML-escaped output fits without cutting an entity in half. */
function splitHtml(text: string, escapedLimit: number, reserve = 0, protectedRanges: TextRange[] = []): string[] {
  let budget = Math.max(1, escapedLimit - reserve);
  for (let attempt = 0; attempt < 12; attempt++) {
    const chunks = splitText(text, { utf16: budget }, protectedRanges);
    if (chunks.every(chunk => htmlEscape(chunk).length <= escapedLimit - reserve)) return chunks;
    const longest = Math.max(...chunks.map(chunk => htmlEscape(chunk).length));
    budget = Math.max(1, Math.floor(budget * ((escapedLimit - reserve) / longest)) - 1);
  }
  throw new Error('Text cannot be split to fit the Telegram HTML limit without changing content');
}

/** Pairs text chunks with media groups: extra groups follow as media-only parts. */
function parts(body: PostBody, chunks: string[], groups: PreparedMedia[][], make: (chunk: string, i: number, ranges: { mentions: TextMention[]; links: TextLink[] }) => Partial<PublishPart>): PublishPart[] {
  const output: PublishPart[] = [];
  let offset = 0;
  for (let i = 0; i < Math.max(1, chunks.length, groups.length); i++) {
    const chunk = chunks[i] ?? '', end = offset + chunk.length;
    const ranges = { mentions: sliceRanges(body.mentions, offset, end), links: sliceRanges(body.links, offset, end) };
    offset = end;
    output.push({
      key: `${body.key}:${i}`, sourcePostId: body.post.id, text: chunk, media: groups[i] ?? [], ...marking(body.post),
      ...(body.quoted && i === 0 ? { quote: body.quoted } : {}), ...make(chunk, i, ranges),
    });
  }
  return output;
}

const labelled = (label: string): { text: string; linked: boolean } => ({ text: label, linked: true });
const pollOf = (post: SourcePost): PollSnapshot | undefined => post.platform === 'x' ? post.pollData : undefined;

const telegram: Format = {
  nativePolls: true,
  link: labelled,
  layout: bodies => bodies.flatMap(body => {
    const { post, text, media, links, sourceUrl } = body, poll = pollOf(post), sensitive = isSensitiveContent(post);
    const reserve = (sourceUrl ? Math.max(120, htmlEscape(sourceUrl).length + 50) : 0) + htmlEscape(warningPrefix(marking(post))).length
      + (sensitive ? '<tg-spoiler></tg-spoiler>'.length : 0) + htmlWithLinks('', links.map(l => ({ ...l, start: 0, end: 0 }))).length;
    const chunks = splitHtml(text, media.length ? 1024 : 4096, reserve, [...body.mentions, ...links]);
    const output = parts(body, chunks, mediaGroups(media, DESTINATION_MAX_MEDIA.telegram), (chunk, i, ranges) => ({
      ...(chunk || i === 0 ? origin(body) : {}), ...(ranges.links.length ? { links: ranges.links } : {}),
    }));
    if (poll) {
      const question = body.written.trim();
      output.push({
        key: `${body.key}:poll`, sourcePostId: post.id,
        text: !question ? '🗳️ X 投票' : Array.from(question).length <= 300 ? question : '🗳️ 請參閱上一則貼文的投票問題',
        media: [], poll, sourceUrl: xPollUrl(post)!,
      });
    }
    return output;
  }),
};

const sharkey: Format = {
  nativePolls: true,
  link: (label, url) => ({ text: `[${label}](${url})`, linked: true }),
  layout: (bodies, config) => bodies.flatMap(body => {
    const poll = pollOf(body.post);
    const sign = signature(config.sharkey.signature, DEFAULT_SHARKEY_SIGNATURE, body.sourceUrl, nameOf(body.post));
    const chunks = splitText(body.text, { utf16: sign ? Math.max(1, 3000 - sign.length - 2) : 3000 }, [...body.mentions, ...body.links]);
    return parts(body, chunks, mediaGroups(body.media, DESTINATION_MAX_MEDIA.sharkey), (chunk, i) => ({
      text: sign && i === chunks.length - 1 ? `${chunk}\n\n${sign}` : chunk, ...origin(body),
      ...(poll && i === chunks.length - 1 ? { poll } : {}),
    }));
  }),
};

const bluesky: Format = {
  nativePolls: false,
  link: labelled,
  layout: bodies => {
    const output = bodies.flatMap(body => {
      const prefix = warningPrefix(marking(body.post));
      const chunks = splitText(body.text, { graphemes: 300 - graphemes(prefix).length, utf8Bytes: 3000 - Buffer.byteLength(prefix, 'utf8') }, [...body.mentions, ...body.links]);
      return parts(body, chunks, blueskyMediaGroups(body.media), (_chunk, _i, { mentions, links }) => ({
        ...origin(body), ...(body.backdate ? { backdate: body.backdate } : {}),
        ...(mentions.length ? { mentions } : {}), ...(links.length ? { links } : {}),
      }));
    });
    const root = bodies[0]!, last = bodies.at(-1)!;
    const text = `🔗 ${root.post.platform === 'x' ? 'X 原推文' : `${nameOf(root.post)} 原文`}：${root.sourceUrl}`;
    if (root.sourceUrl && graphemes(text).length <= 300) {
      output.push({ key: 'footer', sourcePostId: root.post.id, text, media: [], ...origin(root), isFooter: true, ...(last.backdate ? { backdate: last.backdate } : {}) });
    }
    return output;
  },
};

/** A whole thread becomes one 說說. */
const argon: Format = {
  nativePolls: false,
  link: labelled,
  layout: bodies => {
    const root = bodies[0]!, sensitive = bodies.map(b => b.post).find(isSensitiveContent);
    return [{
      key: `${root.key}:0`, sourcePostId: root.post.id, text: bodies.map(b => b.text).join('\n\n'), media: bodies.flatMap(b => b.media),
      sections: bodies.map(({ text, media, links, drawer }) => ({ text, media, ...(links.length ? { links } : {}), ...(drawer ? { quote: drawer } : {}) })),
      covers: bodies.map(b => b.post.id), ...origin(root), ...(sensitive ? marking(sensitive) : {}),
      ...(root.post.platform !== 'local' ? { backdate: root.post.createdAt } : {}),
    }];
  },
};

/** X shows no labelled links and takes four files a post. Copies there carry no link back. */
const x: Format = {
  nativePolls: false,
  link: (_label, url) => ({ text: url, linked: false }),
  layout: bodies => bodies.flatMap(body => {
    if (isSensitiveContent(body.post) && body.media.length) throw new Error('Sensitive media cannot be marked as sensitive when posting to X automatically; post it by hand');
    const mark = marking(body.post), prefix = warningPrefix(mark);
    // The warning is part of the text here, and X links are written the way X writes them.
    const text = `${prefix}${body.text}`.replaceAll('https://fixupx.com/', 'https://x.com/');
    return parts({ ...body, mentions: [], links: [] }, splitForX(text), mediaGroups(body.media, DESTINATION_MAX_MEDIA.x), () => ({}));
  }),
};

export const FORMATS: Record<Destination, Format> = { x, bluesky, sharkey, telegram, argon };

export const pollText = (poll: PollSnapshot, post: SourcePost, destination: Destination): string => FORMATS[destination].nativePolls
  ? `🗳️ 此平台為獨立投票，票數不與 X 或其他平台合併。\n截止時間${poll.expiresAtEstimated ? '（依 X 倒數估算）' : ''}：${poll.expiresAt}\nX 原投票：${xPollUrl(post)!}`
  : formatXPoll(poll, xPollUrl(post)!, destination === 'argon' ? 'Argon 說說' : 'Bluesky');
