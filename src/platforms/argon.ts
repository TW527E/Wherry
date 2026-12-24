import { readFile } from 'node:fs/promises';
import type { AppConfig } from '../config.js';
import { contentWarning, isSensitiveContent } from '../content-warning.js';
import type { AnyNode } from 'domhandler';
import type { Attachment, Collector, HttpOptions, PartSection, PreparedMedia, PublishContext, PublishPart, Publisher, RemoteRef, SourcePost, SourceSnapshot, TextLink, Transport, XPostState } from '../types.js';
import { argonSignature } from '../formats.js';
import { findAll, parseHtml, removeAll } from '../html.js';
import { QUOTE_MEDIA_MISSING } from '../labels.js';
import { argonPostId, argonSource } from '../store.js';
import { htmlEscape, htmlWithLinks } from '../text.js';
import { PlatformError, httpsBase, isoDate, multipart, object, positiveInteger, requestJson, schemaError, uploadTimeout, warning, webUrl } from './parse.js';

export type ArgonConfig = AppConfig['argon'];
interface UploadedMedia { id: number; url: string; item: PreparedMedia }
type SentMedia = NonNullable<RemoteRef['media']>;

const URL_PATTERN = /https?:\/\/[^\s<>"'「」『』（）【】]+/gu;
const TRAILING_PUNCTUATION = /[.,!?;:，。！？；：)\]}]+$/u;
const onX = (url: string): string => url.replace('https://fixupx.com/', 'https://x.com/');
const details = (summary: string, body: string): string =>
  `<!-- wp:details -->\n<details class="wp-block-details"><summary>${htmlEscape(summary)}</summary>${body}</details>\n<!-- /wp:details -->`;

function urlLinks(text: string): TextLink[] {
  return Array.from(text.matchAll(URL_PATTERN), m => {
    const url = m[0].replace(TRAILING_PUNCTUATION, '');
    return { start: m.index, end: m.index + url.length, url };
  }).filter(link => webUrl(link.url));
}

function paragraphs(text: string, links: TextLink[] = []): string[] {
  return htmlWithLinks(text, [...links, ...urlLinks(text)]).split(/\n[^\S\n]*\n\s*/u).map(b => b.trim()).filter(Boolean)
    .map(b => `<!-- wp:paragraph -->\n<p>${b.replaceAll('\n', '<br>')}</p>\n<!-- /wp:paragraph -->`);
}

function mediaBlock({ id, url, item }: UploadedMedia): string {
  const src = htmlEscape(url);
  if (item.mimeType !== 'video/mp4') {
    return `<!-- wp:image {"id":${id},"sizeSlug":"full","linkDestination":"none"} -->\n<figure class="wp-block-image size-full"><img src="${src}" alt="${htmlEscape(item.alt)}" class="wp-image-${id}"/></figure>\n<!-- /wp:image -->`;
  }
  return item.animated
    ? `<!-- wp:video {"id":${id},"autoplay":true,"controls":false,"loop":true,"muted":true,"playsInline":true} -->\n<figure class="wp-block-video"><video autoplay loop muted src="${src}" playsinline></video></figure>\n<!-- /wp:video -->`
    : `<!-- wp:video {"id":${id}} -->\n<figure class="wp-block-video"><video controls src="${src}"></video></figure>\n<!-- /wp:video -->`;
}

function gmtDate(value: string | undefined, now: Date): string | undefined {
  const time = value === undefined ? NaN : Date.parse(value);
  return Number.isFinite(time) && time <= now.getTime() ? new Date(time).toISOString().slice(0, 19) : undefined;
}

const BLOCKS = new Set(['p', 'div', 'figure', 'figcaption', 'blockquote', 'ul', 'ol', 'li', 'pre', 'details', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'table', 'tr']);

/** The words, links and media of a rendered 說說. */
export function readShuoshuo(html: string): { text: string; attachments: Attachment[] } {
  const root = parseHtml(html);
  removeAll(root, 'script, style, noscript');
  const attachments: Attachment[] = [];
  let text = '';
  const walk = (nodes: AnyNode[]): void => {
    for (const node of nodes) {
      if (node.type === 'text') { text += node.data.replace(/\s+/g, ' '); continue; }
      if (node.type !== 'tag') continue;
      const src = webUrl(node.attribs.src ?? findAll(node, 'source[src]')[0]?.attribs.src);
      if (node.name === 'br') text += '\n';
      else if (node.name === 'img') {
        // WordPress shows emoji as small pictures whose alt text is the character itself.
        if (/\b(?:emoji|wp-smiley)\b/.test(node.attribs.class ?? '')) text += node.attribs.alt ?? '';
        else attachments.push({ kind: 'image', alt: node.attribs.alt ?? '', ...(src ? { url: src } : {}) });
      } else if (node.name === 'video') attachments.push({ kind: 'video', alt: '', mimeType: 'video/mp4', ...(src ? { url: src } : {}) });
      else if (['audio', 'iframe', 'embed', 'object'].includes(node.name)) attachments.push({ kind: 'unknown', alt: '' });
      else if (node.name === 'a') {
        const url = webUrl(node.attribs.href), before = text.length;
        walk(node.children);
        const shown = text.slice(before).trim();
        if (url && shown && shown !== node.attribs.href && shown !== url) text += ` ${url}`;
      } else if (BLOCKS.has(node.name)) { text += '\n\n'; walk(node.children); text += '\n\n'; }
      else walk(node.children);
    }
  };
  walk(root.children);
  return { text: text.replace(/[^\S\n]*\n[^\S\n]*/g, '\n').replace(/\n{3,}/g, '\n\n').trim(), attachments };
}

export class ArgonClient implements Publisher, Collector {
  readonly destination = 'argon' as const;
  readonly platform = 'argon' as const;
  private authorId?: number;
  private readonly api: string;
  private readonly authorization: string;
  constructor(private readonly config: ArgonConfig, private readonly transport: Transport, private readonly now: () => Date = () => new Date()) {
    this.api = `${httpsBase(config.baseUrl, 'ARGON_URL')}/wp-json/wp/v2`;
    this.authorization = `Basic ${Buffer.from(`${config.username}:${config.appPassword}`, 'utf8').toString('base64')}`;
  }

  private async call(url: string, options: HttpOptions, operation: string, mutation: boolean): Promise<unknown> {
    try { return await requestJson(this.transport, url, options, operation, mutation); }
    catch (error) {
      if (error instanceof PlatformError && error.status === 404 && (error.code === 'rest_no_route' || /No route was found/i.test(error.message))) {
        throw new PlatformError(`${operation}: the site has no such REST route; enable show_in_rest for the shuoshuo post type (see docs/configuration.md)`, { status: 404, code: 'rest_no_route' });
      }
      throw error;
    }
  }

  private jsonHeaders() { return { authorization: this.authorization, 'content-type': 'application/json', accept: 'application/json' }; }

  private async upload(item: PreparedMedia, index: number): Promise<UploadedMedia> {
    const ext = item.mimeType === 'video/mp4' ? 'mp4' : item.mimeType === 'image/png' ? 'png' : 'jpg';
    const bytes = item.mimeType === 'video/mp4' ? await readFile(item.path) : item.bytes;
    const form = multipart({ alt_text: item.alt }, [{ field: 'file', filename: `wherry-${item.sha256.slice(0, 16)}-${index}.${ext}`, mimeType: item.mimeType, bytes }]);
    const result = object(await this.call(`${this.api}/media`, {
      method: 'POST', body: form.body, maxBytes: 2_000_000,
      headers: { authorization: this.authorization, 'content-type': form.contentType, accept: 'application/json' },
      timeoutMs: uploadTimeout(form.body.length),
    }, 'Argon media upload', false));
    const url = webUrl(result?.source_url);
    if (!result || !positiveInteger(result.id) || !url) throw schemaError('Argon media upload');
    return { id: result.id, url, item };
  }

  private async content(part: PublishPart, sent: SentMedia = []): Promise<{ body: string; media: SentMedia }> {
    const media: SentMedia = [];
    const place = async (item: PreparedMedia): Promise<string> => {
      const known = [...media, ...sent].find(e => e.sha256 === item.sha256 && e.id && e.url);
      const uploaded = known ? { id: Number(known.id), url: known.url!, item } : await this.upload(item, media.length);
      media.push({ sha256: item.sha256, id: String(uploaded.id), url: uploaded.url });
      return mediaBlock(uploaded);
    };
    const blocks: string[] = [];
    const sections: PartSection[] = part.sections ?? [{ text: part.text, links: part.links, media: part.media }];
    for (const { text, links, media: items, quote } of sections) {
      blocks.push(...paragraphs(text, links));
      for (const item of items) blocks.push(await place(item));
      if (!quote) continue;
      const inside = paragraphs(quote.text);
      let { label } = quote.link;
      for (const item of quote.media) {
        // Someone else's picture must not stop the owner's own post.
        try { inside.push(await place(item)); } catch { if (!label.endsWith(QUOTE_MEDIA_MISSING)) label += QUOTE_MEDIA_MISSING; }
      }
      inside.push(...paragraphs(label, [{ start: 0, end: label.length, url: onX(quote.link.url) }]));
      blocks.push(details(quote.summary, inside.join('\n\n')));
    }
    if (!blocks.length) throw new PlatformError('An Argon 說說 needs text or media', { code: 'EmptyContent' });
    let body = blocks.join('\n\n');
    if (isSensitiveContent(part)) body = details(`CW: ${contentWarning(part)}`, body);
    const signed = argonSignature(this.config, part.sourceUrl && onX(part.sourceUrl), part.sourceName);
    if (signed) body += `\n\n${signed}`;
    return { body, media };
  }

  async publish(part: PublishPart, _context: PublishContext): Promise<RemoteRef> {
    const { body, media } = await this.content(part);
    const date = gmtDate(part.backdate, this.now());
    const result = object(await this.call(`${this.api}/shuoshuo`, {
      method: 'POST', headers: this.jsonHeaders(),
      body: JSON.stringify({ status: 'publish', title: '', content: body, ...(date ? { date_gmt: date } : {}) }),
    }, 'Argon create 說說', true));
    const url = webUrl(result?.link);
    if (!result || !positiveInteger(result.id) || !url || result.type !== 'shuoshuo') throw schemaError('Argon create 說說', true);
    return { id: String(result.id), url, ...(media.length ? { media } : {}) };
  }

  async edit(ref: RemoteRef, part: PublishPart): Promise<RemoteRef> {
    if (!/^[1-9]\d*$/.test(ref.id)) throw new PlatformError('Not an Argon 說說 reference', { code: 'InvalidReference' });
    const { body, media } = await this.content(part, ref.media);
    try {
      const result = object(await this.call(`${this.api}/shuoshuo/${ref.id}`, {
        method: 'POST', headers: this.jsonHeaders(), body: JSON.stringify({ content: body }),
      }, 'Argon edit 說說', false));
      if (result?.id !== Number(ref.id)) throw schemaError('Argon edit 說說');
    } catch (error) {
      if (!(error instanceof PlatformError && error.code === 'rest_post_invalid_id')) throw error;
    }
    const { media: _before, ...rest } = ref;
    return { ...rest, ...(media.length ? { media } : {}) };
  }

  async retract(ref: RemoteRef): Promise<void> {
    if (!/^[1-9]\d*$/.test(ref.id)) throw new PlatformError('Not an Argon 說說 reference', { code: 'InvalidReference' });
    try {
      await this.call(`${this.api}/shuoshuo/${ref.id}`, { method: 'DELETE', headers: { authorization: this.authorization, accept: 'application/json' } }, 'Argon trash 說說', true);
    } catch (error) {
      if (!(error instanceof PlatformError && (error.status === 410 || error.code === 'rest_post_invalid_id'))) throw error;
    }
  }

  private read(path: string, operation: string): Promise<unknown> {
    return this.call(`${this.api}/${path}`, { method: 'GET', headers: { authorization: this.authorization, accept: 'application/json' }, maxBytes: 8_000_000 }, operation, false);
  }

  async postState(id: string): Promise<XPostState | undefined> {
    try {
      const status = object(await this.read(`shuoshuo/${argonPostId(id)}?_fields=id,status`, 'Argon read 說說'))?.status;
      return status === 'publish' ? { state: 'live' } : status === 'trash' ? { state: 'gone' } : undefined;
    } catch (error) { return error instanceof PlatformError && error.code === 'rest_post_invalid_id' ? { state: 'gone' } : undefined; }
  }

  async collect(since?: string): Promise<SourceSnapshot> {
    const fetchedAt = this.now().toISOString(), PAGE = 50;
    if (this.authorId === undefined) {
      const me = object(await this.read('users/me?_fields=id', 'Argon account lookup'));
      if (!positiveInteger(me?.id)) throw schemaError('Argon account lookup');
      this.authorId = me.id;
    }
    const accountId = String(this.authorId);
    const query = new URLSearchParams({ author: accountId, status: 'publish', per_page: String(PAGE), orderby: 'date', order: 'desc', _fields: 'id,date_gmt,link,content,author' });
    const listed = await this.read(`shuoshuo?${query}`, 'Argon list 說說');
    if (!Array.isArray(listed)) throw schemaError('Argon list 說說');
    const posts: SourcePost[] = [], warnings: string[] = [];
    for (const raw of listed) {
      const item = object(raw), content = object(item?.content), createdAt = typeof item?.date_gmt === 'string' ? `${item.date_gmt}Z` : undefined;
      if (!item || !positiveInteger(item.id) || !isoDate(createdAt) || typeof content?.rendered !== 'string' || item.author !== this.authorId) { warnings.push(warning(undefined)); continue; }
      const url = webUrl(item.link);
      posts.push({
        platform: 'argon', id: argonSource(item.id), authorId: accountId, createdAt: new Date(createdAt).toISOString(), ...readShuoshuo(content.rendered), ...(url ? { url } : {}),
        replyToId: null, replyToAuthorId: null, relationKnown: true, visibility: content.protected === true ? 'restricted' : 'public', metadataComplete: true,
      });
    }
    const oldest = posts.at(-1)?.createdAt, reached = !since || listed.length < PAGE || (oldest !== undefined && oldest <= since);
    return { platform: 'argon', accountId, posts, fetchedAt, complete: reached, ...(reached ? {} : { watermark: oldest }), warnings };
  }
}
