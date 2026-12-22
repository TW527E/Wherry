import type { TextLink, TextRange } from './types.js';

const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const urlPattern = /https?:\/\/[^\s<>"'\u3000]+/giu;
const xHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'mobile.x.com', 'fixupx.com', 'www.fixupx.com']);
/** Letter or digit of a space-delimited script; CJK and Thai can break anywhere. */
const wordPart = /^(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}])[\p{L}\p{N}]\p{M}*$/u;

export function fixupUrl(input: string): string | undefined {
  try {
    const url = new URL(input);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !xHosts.has(url.hostname.toLowerCase())) return;
    const match = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/(?:photo|video)\/\d+)?\/?$/)
      || url.pathname.match(/^(\/i\/web\/status\/\d+)\/?$/);
    if (!match) return;
    return `https://fixupx.com${match.length === 2 ? match[1] : `/${match[1]}/status/${match[2]}`}`;
  } catch { return; }
}

export function cleanXLinks(text: string): string {
  return text.replace(urlPattern, raw => {
    const punctuation = raw.match(/[.,!?;:，。！？；：)\]}]+$/u)?.[0] || '';
    const url = punctuation ? raw.slice(0, -punctuation.length) : raw;
    return (fixupUrl(url) || url) + punctuation;
  });
}

export function normalizeText(text: string): string {
  return cleanXLinks(text.normalize('NFC')).replace(/\s+/gu, ' ').trim();
}

export function graphemes(text: string): string[] {
  return Array.from(segmenter.segment(text), s => s.segment);
}

export interface TextLimits { graphemes?: number; utf8Bytes?: number; utf16?: number }
export function fitsText(text: string, limits: TextLimits): boolean {
  return (limits.graphemes === undefined || graphemes(text).length <= limits.graphemes)
    && (limits.utf8Bytes === undefined || Buffer.byteLength(text, 'utf8') <= limits.utf8Bytes)
    && (limits.utf16 === undefined || text.length <= limits.utf16);
}

export function splitText(input: string, limits: TextLimits, protectedRanges: TextRange[] = []): string[] {
  if (Object.values(limits).some(v => !Number.isFinite(v) || v < 1)) throw new Error('Invalid text limit');
  if (protectedRanges.some(r => !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.start < 0 || r.end <= r.start || r.end > input.length)) {
    throw new Error('Invalid protected text range');
  }
  if (fitsText(input, limits)) return [input];
  const ranges = [...protectedRanges, ...Array.from(input.matchAll(urlPattern), m => ({ start: m.index, end: m.index + m[0].length }))]
    .sort((a, b) => a.start - b.start);
  const units: Array<{ text: string; g: number; b: number; u: number }> = [];
  const push = (text: string, g: number, whole = false): void => {
    const b = Buffer.byteLength(text, 'utf8'), u = text.length;
    if ((limits.graphemes !== undefined && g > limits.graphemes) || (limits.utf8Bytes !== undefined && b > limits.utf8Bytes) || (limits.utf16 !== undefined && u > limits.utf16)) {
      throw new Error(whole ? `A ${/^https?:\/\//i.test(text) ? 'URL' : 'mention'} exceeds the destination text limit; manual shortening is required` : 'A single grapheme exceeds the destination byte limit');
    }
    units.push({ text, g, b, u });
  };
  let cursor = 0;
  for (const range of ranges) {
    if (range.start < cursor) continue;
    for (const ch of graphemes(input.slice(cursor, range.start))) push(ch, 1);
    const span = input.slice(range.start, range.end);
    push(span, limits.graphemes === undefined ? 1 : graphemes(span).length, true);
    cursor = range.end;
  }
  for (const ch of graphemes(input.slice(cursor))) push(ch, 1);

  const chunks: string[] = [];
  let pieces: typeof units = [], g = 0, b = 0, u = 0;
  for (const unit of units) {
    const over = (limits.graphemes !== undefined && g + unit.g > limits.graphemes)
      || (limits.utf8Bytes !== undefined && b + unit.b > limits.utf8Bytes)
      || (limits.utf16 !== undefined && u + unit.u > limits.utf16);
    if (over) {
      let cut = pieces.length;
      if (wordPart.test(unit.text)) while (cut > 0 && wordPart.test(pieces[cut - 1]!.text)) cut--;
      if (cut <= pieces.length / 2) cut = pieces.length;
      chunks.push(pieces.slice(0, cut).map(p => p.text).join(''));
      pieces = [...pieces.slice(cut), unit];
      g = pieces.reduce((n, p) => n + p.g, 0);
      b = pieces.reduce((n, p) => n + p.b, 0);
      u = pieces.reduce((n, p) => n + p.u, 0);
    } else {
      pieces.push(unit); g += unit.g; b += unit.b; u += unit.u;
    }
  }
  if (pieces.length) chunks.push(pieces.map(p => p.text).join(''));
  return chunks;
}

const htmlEscapes: Record<string, string> = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function htmlEscape(text: string): string {
  return text.replace(/[&<>"']/g, ch => htmlEscapes[ch]!);
}

export function htmlWithLinks(text: string, links: TextLink[] = []): string {
  let html = '', cursor = 0;
  for (const { start, end, url } of [...links].sort((a, b) => a.start - b.start)) {
    if (start < cursor) continue;
    html += `${htmlEscape(text.slice(cursor, start))}<a href="${htmlEscape(url)}">${htmlEscape(text.slice(start, end))}</a>`;
    cursor = end;
  }
  return html + htmlEscape(text.slice(cursor));
}

export function similarity(a: string, b: string): number {
  const trigrams = (value: string): Set<string> => {
    const chars = graphemes(normalizeText(value));
    if (chars.length < 3) return new Set(chars);
    const set = new Set<string>();
    for (let i = 0; i <= chars.length - 3; i++) set.add(chars[i]! + chars[i + 1]! + chars[i + 2]!);
    return set;
  };
  const left = trigrams(a), right = trigrams(b);
  let overlap = 0;
  for (const token of left) if (right.has(token)) overlap++;
  const union = left.size + right.size - overlap;
  return union ? overlap / union : 0;
}

export function isVideoPoster(url: string): boolean {
  return /^https:\/\/pbs\.twimg\.com\/(?:ext_tw_video|amplify_video|tweet_video)_thumb\//.test(url);
}
