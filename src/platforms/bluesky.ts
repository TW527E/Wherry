import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { graphemes } from '../text.js';
import { validTextMentions, type MentionText } from '../mentions.js';
import type { AppConfig } from '../config.js';
import { BLUESKY_SENSITIVE_LABELS, isSensitiveContent, warningPrefix } from '../content-warning.js';
import type { Attachment, Collector, HttpOptions, PreparedVideo, PublishContext, Publisher, PublishPart, RemoteRef, SourcePost, SourceSnapshot, Transport, XPostState } from '../types.js';
import { DESTINATION_MAX_MEDIA } from '../media.js';
import {
  PlatformError, canonicalJson, httpsBase, isoDate, jsonBody, nonempty, object, own,
  positiveInteger, requestJson, schemaError, uploadTimeout, validateImage, warning, webUrl,
  type JsonObject,
} from './parse.js';

export type BlueskyConfig = AppConfig['bluesky'];
export interface BlueskySession { did: string; handle: string; pds: string; accessJwt: string; refreshJwt: string }
export interface BlueskyOptions { now?: () => Date; session?: BlueskySession }
interface Identity { did: string; handle: string; pds: string }
interface StrongRef { uri: string; cid: string }
interface BlueskyFacet {
  index: { byteStart: number; byteEnd: number };
  features: Array<{ $type: 'app.bsky.richtext.facet#link'; uri: string } | { $type: 'app.bsky.richtext.facet#mention'; did: string }>;
}

const collection = 'app.bsky.feed.post';
const videoServiceUrl = 'https://video.bsky.app';
const TID_ALPHABET = '234567abcdefghijklmnopqrstuvwxyz';
const didValid = (value: unknown): value is `did:${string}` => typeof value === 'string' && (/^did:plc:[a-z2-7]{24}$/.test(value) || /^did:web:[^\s/?#]+$/.test(value));
const looksLikeHandle = (value: string): boolean => /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(value) && value.includes('.');
const cidValid = (value: unknown): value is string => nonempty(value) && value.length <= 256 && !/[\s/?#]/.test(value);

function parseUri(uri: unknown): { did: string; key: string } | undefined {
  if (typeof uri !== 'string') return;
  const match = uri.match(/^at:\/\/(did:[^\s/?#]+)\/app\.bsky\.feed\.post\/([A-Za-z0-9._~:-]{1,512})$/);
  if (!match || !didValid(match[1]) || match[2] === '.' || match[2] === '..') return;
  return { did: match[1], key: match[2]! };
}

function strong(value: unknown): StrongRef | undefined {
  const ref = object(value);
  return parseUri(ref?.uri) && cidValid(ref?.cid) ? { uri: ref!.uri as string, cid: ref!.cid as string } : undefined;
}

function postUrl(uri: unknown): string | undefined {
  const parsed = parseUri(uri);
  // bsky.app rejects a %3A-encoded DID; parseUri already verified path-safety.
  return parsed ? `https://bsky.app/profile/${parsed.did}/post/${parsed.key}` : undefined;
}

async function resolveHandle(transport: Transport, publicUrl: string, handle: string, operation: string): Promise<string> {
  const result = object(await requestJson(transport,
    `${httpsBase(publicUrl, 'Bluesky public AppView')}/xrpc/com.atproto.identity.resolveHandle?${new URLSearchParams({ handle })}`,
    { method: 'GET', maxBytes: 64_000 }, operation));
  if (!didValid(result?.did)) throw schemaError(operation);
  return result.did;
}

export async function resolveBlueskyMentions(bodies: MentionText[], publicUrl: string, transport: Transport): Promise<void> {
  const handles = [...new Set(bodies.flatMap(b => b.mentions.map(m => m.handle)))];
  const resolved = new Map(await Promise.all(handles.map(async h => [h, await resolveHandle(transport, publicUrl, h, 'Bluesky mention resolution')] as const)));
  for (const body of bodies) for (const mention of body.mentions) mention.did = resolved.get(mention.handle);
}

function blueskyLinkFacets(text: string): BlueskyFacet[] {
  const facets: BlueskyFacet[] = [];
  for (const match of text.matchAll(/https?:\/\/[^\s<>"'\u3000]+/giu)) {
    let raw = match[0].replace(/[.,!?;:，。！？；：]+$/u, '');
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']] as const) {
      while (raw.endsWith(close) && raw.split(close).length > raw.split(open).length) raw = raw.slice(0, -1);
    }
    const uri = webUrl(raw);
    if (!uri) continue;
    const byteStart = Buffer.byteLength(text.slice(0, match.index));
    facets.push({ index: { byteStart, byteEnd: byteStart + Buffer.byteLength(raw) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri }] });
  }
  return facets;
}

/** Deterministic 13-char base32-sortable TID derived from idempotencyKey so retries hit RecordAlreadyExists. */
export function blueskyRecordKey(idempotencyKey: string): string {
  if (!nonempty(idempotencyKey)) throw new PlatformError('A durable idempotency key is required', { code: 'MissingIdempotencyKey' });
  let value = createHash('sha256').update(idempotencyKey).digest().readBigUInt64BE(0) & 0x7fffffffffffffffn;
  let key = '';
  for (let i = 0; i < 13; i++) { key = TID_ALPHABET[Number(value & 31n)] + key; value >>= 5n; }
  return key;
}

function publicDidUrl(did: string): string {
  if (/^did:plc:[a-z2-7]{24}$/.test(did)) return `https://plc.directory/${did}`;
  if (!did.startsWith('did:web:')) throw new PlatformError('Unsupported account DID method', { code: 'InvalidDID' });
  try {
    const parts = did.slice(8).split(':').map(decodeURIComponent);
    const authority = parts.shift();
    if (!authority || /[@/?#\\\s]/.test(authority)) throw new Error();
    const origin = new URL(`https://${authority}`);
    if (origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw new Error();
    if (parts.some(p => !/^[A-Za-z0-9._~-]+$/.test(p) || p === '.' || p === '..')) throw new Error();
    return parts.length ? `${origin.origin}/${parts.map(encodeURIComponent).join('/')}/did.json` : `${origin.origin}/.well-known/did.json`;
  } catch { throw new PlatformError('Invalid did:web document location', { code: 'InvalidDID' }); }
}

function blob(value: unknown): JsonObject | undefined {
  const item = object(value), ref = object(item?.ref);
  return item?.$type === 'blob' && cidValid(ref?.$link) && nonempty(item.mimeType) && positiveInteger(item.size)
    ? { $type: 'blob', ref: { $link: ref.$link }, mimeType: item.mimeType, size: item.size } : undefined;
}

/** Apps shorten the links they show, so the full address is only in the facets. */
function withFullLinks(text: string, facets: unknown): string {
  if (!Array.isArray(facets)) return text;
  const bytes = Buffer.from(text, 'utf8');
  const links = facets.map(object).flatMap(facet => {
    const index = object(facet?.index), start = index?.byteStart, end = index?.byteEnd;
    const uri = Array.isArray(facet?.features) ? webUrl(facet.features.map(object).find(f => f?.$type === 'app.bsky.richtext.facet#link')?.uri) : undefined;
    return uri && Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number(start) >= 0 && Number(end) > Number(start) && Number(end) <= bytes.length
      ? [{ start: Number(start), end: Number(end), uri }] : [];
  }).sort((a, b) => a.start - b.start);
  let out = '', cursor = 0;
  for (const { start, end, uri } of links) {
    if (start < cursor) continue;
    const shown = bytes.subarray(start, end).toString('utf8'), bare = uri.replace(/^https?:\/\/(?:www\.)?/, '');
    const shortened = shown.replace(/^https?:\/\/(?:www\.)?/, '').replace(/(?:\.{3}|…)$/, '').replace(/\/$/, '');
    out += bytes.subarray(cursor, start).toString('utf8') + (bare.startsWith(shortened) ? uri : `${shown} ${uri}`);
    cursor = end;
  }
  return out + bytes.subarray(cursor).toString('utf8');
}

function parsePost(entry: unknown, accountId: string, pds: string): { post?: SourcePost; valid: boolean } {
  const item = object(entry), view = object(item?.post), record = object(view?.record), author = object(view?.author);
  const parsedUri = parseUri(view?.uri);
  if (!item || !view || !record || !author || !parsedUri || !cidValid(view.cid)
    || record.$type !== collection || typeof record.text !== 'string' || !isoDate(record.createdAt)
    || !didValid(author.did) || author.did !== parsedUri.did) return { valid: false };
  let valid = true, repost = false;
  if (own(item, 'reason')) {
    const reason = object(item.reason);
    if (reason?.$type === 'app.bsky.feed.defs#reasonRepost') {
      repost = true;
      if (object(reason.by)?.did !== accountId || !isoDate(reason.indexedAt)) valid = false;
    } else if (reason?.$type !== 'app.bsky.feed.defs#reasonPin' || author.did !== accountId) valid = false;
  }
  if (author.did !== accountId && !repost) return { valid: false };

  let replyToId: string | null | undefined = null, replyToAuthorId: string | null | undefined = null, relationKnown = true;
  if (own(record, 'reply')) {
    const reply = object(record.reply), root = strong(reply?.root), parent = strong(reply?.parent);
    if (!root || !parent) { relationKnown = false; replyToId = undefined; replyToAuthorId = undefined; valid = false; }
    else { replyToId = parent.uri; replyToAuthorId = parseUri(parent.uri)!.did; }
  }

  const labels: string[] = [];
  const addLabels = (values: unknown, self: boolean): void => {
    if (!Array.isArray(values)) { valid = false; return; }
    for (const value of values) {
      const label = object(value);
      if (!label || !nonempty(label.val) || (!self && label.neg !== undefined && typeof label.neg !== 'boolean')) { valid = false; continue; }
      if (label.neg !== true) labels.push(label.val);
    }
  };
  addLabels(view.labels, false);
  if (own(author, 'labels')) addLabels(author.labels, false);
  if (own(record, 'labels')) {
    const self = object(record.labels);
    if (self?.$type !== 'com.atproto.label.defs#selfLabels') valid = false;
    addLabels(self?.values, true);
  }

  let text = withFullLinks(record.text, record.facets), quoteUrl: string | undefined;
  const attachments: Attachment[] = [];
  const rawBlobUrl = (value: unknown): string | undefined => {
    const file = blob(value), cid = object(file?.ref)?.$link;
    return author.did === accountId && typeof cid === 'string' ? `${pds}/xrpc/com.atproto.sync.getBlob?${new URLSearchParams({ did: accountId, cid })}` : undefined;
  };
  const parseEmbed = (raw: unknown, rendered: unknown): void => {
    const embed = object(raw), display = object(rendered);
    if (!embed) { valid = false; attachments.push({ kind: 'unknown', alt: '' }); return; }
    switch (embed.$type) {
      case 'app.bsky.embed.images':
      case 'app.bsky.embed.gallery': {
        const gallery = embed.$type === 'app.bsky.embed.gallery';
        const listed = gallery ? embed.items : embed.images, viewed = gallery ? display?.items : display?.images;
        if (!Array.isArray(listed) || listed.length < 1 || listed.length > (gallery ? 20 : 4)
          || display?.$type !== `${embed.$type}#view` || !Array.isArray(viewed) || viewed.length !== listed.length) valid = false;
        const images = Array.isArray(listed) ? listed : [], shown = Array.isArray(viewed) ? viewed : [];
        for (let i = 0; i < images.length; i++) {
          const img = object(images[i]), vis = object(shown[i]), file = blob(img?.image);
          const alt = typeof img?.alt === 'string' ? img.alt : '', url = webUrl(vis?.fullsize) ?? rawBlobUrl(img?.image);
          const mime = typeof file?.mimeType === 'string' ? file.mimeType : undefined;
          const ratio = object(img?.aspectRatio);
          if (!img || typeof img.alt !== 'string' || !file || !url || !mime?.startsWith('image/')) valid = false;
          if (gallery && (img?.$type !== 'app.bsky.embed.gallery#image' || vis?.$type !== 'app.bsky.embed.gallery#viewImage' || !own(img, 'aspectRatio'))) valid = false;
          if (img && own(img, 'aspectRatio') && (!positiveInteger(ratio?.width) || !positiveInteger(ratio?.height))) valid = false;
          if (vis && (typeof vis.alt !== 'string' || vis.alt !== alt)) valid = false;
          attachments.push({
            kind: 'image', url, alt, mimeType: mime, size: typeof file?.size === 'number' ? file.size : undefined,
            width: positiveInteger(ratio?.width) ? ratio.width : undefined, height: positiveInteger(ratio?.height) ? ratio.height : undefined,
            animated: mime === 'image/gif' ? true : undefined,
          });
        }
        if (!images.length) attachments.push({ kind: 'unknown', alt: '' });
        return;
      }
      case 'app.bsky.embed.external': {
        const external = object(embed.external), uri = webUrl(external?.uri);
        if (!uri || typeof external?.title !== 'string' || typeof external.description !== 'string') { valid = false; return; }
        if (!text.includes(uri)) text = `${text}${text ? '\n\n' : ''}${uri}`;
        if (/\.gif(?:[?#]|$)/i.test(uri) || /(?:^|\.)(?:tenor\.com|giphy\.com)$/i.test(new URL(uri).hostname)) {
          attachments.push({ kind: 'image', alt: external.title, url: uri, animated: true });
        }
        return;
      }
      case 'app.bsky.embed.record': {
        const ref = strong(embed.record);
        if (!ref) valid = false; else quoteUrl = postUrl(ref.uri);
        return;
      }
      case 'app.bsky.embed.recordWithMedia':
        if (object(embed.record)?.$type !== 'app.bsky.embed.record') valid = false;
        parseEmbed(embed.record, display?.record);
        if (!['app.bsky.embed.images', 'app.bsky.embed.gallery', 'app.bsky.embed.external', 'app.bsky.embed.video'].includes(String(object(embed.media)?.$type))) {
          valid = false; attachments.push({ kind: 'unknown', alt: '' });
        } else parseEmbed(embed.media, display?.media);
        return;
      case 'app.bsky.embed.video': {
        const file = blob(embed.video);
        if (!file || (embed.alt !== undefined && typeof embed.alt !== 'string')) valid = false;
        attachments.push({ kind: 'video', alt: typeof embed.alt === 'string' ? embed.alt : '', mimeType: 'video/mp4',
          url: rawBlobUrl(embed.video) ?? webUrl(display?.playlist), size: typeof file?.size === 'number' ? file.size : undefined });
        return;
      }
      default:
        valid = false; attachments.push({ kind: 'unknown', alt: '' });
    }
  };
  if (own(record, 'embed')) parseEmbed(record.embed, view.embed);
  else if (own(view, 'embed')) { valid = false; attachments.push({ kind: 'unknown', alt: '' }); }

  const restricted = labels.includes('!no-unauthenticated') || labels.includes('!hide');
  const contentLabels = [...new Set(labels.filter(l => l !== '!no-unauthenticated'))];
  const sensitiveLabels = BLUESKY_SENSITIVE_LABELS.filter(l => contentLabels.includes(l) || (l === 'graphic-media' && contentLabels.some(v => v === 'gore' || v === 'nsfl')));
  return {
    valid,
    post: {
      platform: 'bluesky', id: view.uri as string, authorId: author.did, createdAt: record.createdAt,
      text, url: postUrl(view.uri), replyToId, replyToAuthorId, relationKnown,
      visibility: restricted ? 'restricted' : 'public', repost, quoteUrl,
      poll: own(record, 'poll') && record.poll != null,
      sensitive: contentLabels.length > 0, cw: contentLabels.length ? `Bluesky labels: ${contentLabels.join(', ')}` : undefined,
      ...(sensitiveLabels.length ? { sensitiveLabels } : {}), attachments, metadataComplete: valid,
    },
  };
}

export class BlueskyClient implements Publisher, Collector {
  readonly destination = 'bluesky' as const;
  readonly platform = 'bluesky' as const;
  private readonly serviceUrl: string;
  private readonly publicUrl: string;
  private readonly now: () => Date;
  private identity?: Identity;
  private session?: BlueskySession;
  private inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly config: BlueskyConfig, private readonly transport: Transport, options: BlueskyOptions = {}) {
    this.serviceUrl = httpsBase(config.serviceUrl, 'Bluesky bootstrap service');
    this.publicUrl = httpsBase(config.publicUrl, 'Bluesky public AppView');
    this.now = options.now ?? (() => new Date());
    if (options.session) {
      const s = options.session;
      if (!didValid(s.did) || !nonempty(s.handle) || !nonempty(s.accessJwt) || !nonempty(s.refreshJwt)) throw schemaError('Stored Bluesky session');
      this.session = { ...s, pds: httpsBase(s.pds, 'Stored Bluesky PDS') };
    }
  }

  private once<T>(key: string, load: () => Promise<T>): Promise<T> {
    const active = this.inflight.get(key) as Promise<T> | undefined;
    if (active) return active;
    const promise = load().finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, promise);
    return promise;
  }

  private async resolvePds(did: string): Promise<string> {
    const doc = object(await requestJson(this.transport, publicDidUrl(did), { method: 'GET', maxBytes: 256_000 }, 'Bluesky DID discovery'));
    if (doc?.id !== did || !Array.isArray(doc.service)) throw schemaError('Bluesky DID discovery');
    const services = doc.service.map(object).filter(s => s?.type === 'AtprotoPersonalDataServer' && (s.id === '#atproto_pds' || s.id === `${did}#atproto_pds`));
    if (services.length !== 1 || !nonempty(services[0]?.serviceEndpoint)) throw schemaError('Bluesky PDS discovery');
    return httpsBase(services[0]!.serviceEndpoint as string, 'Discovered Bluesky PDS');
  }

  private decodeSession(value: unknown, pds: string, expectedDid?: string): BlueskySession {
    const s = object(value);
    if (!didValid(s?.did) || !nonempty(s?.handle) || !nonempty(s?.accessJwt) || !nonempty(s?.refreshJwt)
      || (expectedDid !== undefined && s.did !== expectedDid) || s.active === false) throw schemaError('Bluesky session');
    return { did: s.did, handle: s.handle, accessJwt: s.accessJwt, refreshJwt: s.refreshJwt, pds };
  }

  private discover(): Promise<Identity> {
    if (this.identity) return Promise.resolve(this.identity);
    return this.once('discover', async () => {
      let did = this.session?.did, handle = this.session?.handle ?? this.config.identifier, bootstrap: BlueskySession | undefined;
      const id = this.config.identifier;
      if (!did) {
        if (didValid(id)) did = id;
        else if (id.includes('@')) {
          if (!this.config.appPassword) throw new PlatformError('An app password is required for email-based Bluesky discovery', { code: 'MissingCredentials' });
          bootstrap = this.decodeSession(await requestJson(this.transport, `${this.serviceUrl}/xrpc/com.atproto.server.createSession`,
            jsonBody({ identifier: id, password: this.config.appPassword }), 'Bluesky login'), this.serviceUrl);
          did = bootstrap.did; handle = bootstrap.handle;
        } else if (looksLikeHandle(id)) {
          did = await resolveHandle(this.transport, this.publicUrl, id, 'Bluesky handle discovery');
        } else throw new PlatformError('Configure a Bluesky handle, DID or login email', { code: 'InvalidIdentifier' });
      }
      const pds = await this.resolvePds(did);
      if (bootstrap) this.session = { ...bootstrap, pds };
      else if (this.session && this.session.pds !== pds) this.session = { ...this.session, pds };
      return (this.identity = { did, handle, pds });
    });
  }

  async login(): Promise<BlueskySession> {
    return {
      ...await this.once('login', async () => {
        const identity = await this.discover();
        if (this.session) return this.session;
        if (!this.config.appPassword) throw new PlatformError('A Bluesky app password is required for publishing', { code: 'MissingCredentials' });
        const session = this.decodeSession(await requestJson(this.transport, `${identity.pds}/xrpc/com.atproto.server.createSession`,
          jsonBody({ identifier: this.config.identifier, password: this.config.appPassword }), 'Bluesky login'), identity.pds, identity.did);
        this.identity = { ...identity, handle: session.handle };
        return (this.session = session);
      }),
    };
  }

  async refreshSession(): Promise<BlueskySession> {
    return {
      ...await this.once('refresh', async () => {
        const current = await this.login();
        const pds = await this.resolvePds(current.did);
        const refreshed = this.decodeSession(await requestJson(this.transport, `${pds}/xrpc/com.atproto.server.refreshSession`,
          { method: 'POST', headers: { authorization: `Bearer ${current.refreshJwt}` } }, 'Bluesky session refresh'), pds, current.did);
        this.identity = { did: refreshed.did, handle: refreshed.handle, pds };
        return (this.session = refreshed);
      }),
    };
  }

  private async authenticated(method: string, options: HttpOptions, operation: string, mutation: boolean): Promise<unknown> {
    const session = await this.login();
    const request = (active: BlueskySession) => requestJson(this.transport, `${active.pds}/xrpc/${method}`,
      { ...options, headers: { ...options.headers, authorization: `Bearer ${active.accessJwt}` } }, operation, mutation);
    try { return await request(session); }
    catch (error) {
      const info = object(error);
      // PDS reports expired tokens as HTTP 400 ExpiredToken as well as 401.
      if (info?.uncertain !== false || (info.status !== 400 && info.status !== 401) || !['ExpiredToken', 'InvalidToken'].includes(String(info.code))) throw error;
      const current = this.session;
      return request(current && current.accessJwt !== session.accessJwt ? current : await this.refreshSession());
    }
  }

  private async uploadVideoBlob(video: PreparedVideo, { did, pds }: BlueskySession): Promise<JsonObject> {
    const exp = Math.floor(this.now().getTime() / 1000) + 30 * 60;
    const auth = object(await this.authenticated(
      `com.atproto.server.getServiceAuth?${new URLSearchParams({ aud: `did:web:${new URL(pds).host}`, lxm: 'com.atproto.repo.uploadBlob', exp: String(exp) })}`,
      { method: 'GET', maxBytes: 64_000 }, 'Bluesky video service auth', false));
    if (!nonempty(auth?.token)) throw schemaError('Bluesky video service auth', false);
    const serviceToken = auth.token, bytes = await readFile(video.path);
    const started = object(await requestJson(this.transport, `${videoServiceUrl}/xrpc/app.bsky.video.uploadVideo?${new URLSearchParams({ did, name: `${video.sha256}.mp4` })}`,
      { method: 'POST', headers: { authorization: `Bearer ${serviceToken}`, 'content-type': video.mimeType }, body: bytes, maxBytes: 64_000, timeoutMs: uploadTimeout(bytes.length) },
      'Bluesky video upload', false));
    const startStatus = object(started?.jobStatus) ?? started;
    const readyNow = blob(startStatus?.blob);
    if (readyNow) return readyNow;
    const jobId = nonempty(startStatus?.jobId) ? startStatus.jobId : undefined;
    if (!jobId) throw schemaError('Bluesky video upload', false);
    for (let attempt = 0; attempt < 60; attempt++) {
      await sleep(3000);
      const status = object(object(await requestJson(this.transport, `${videoServiceUrl}/xrpc/app.bsky.video.getJobStatus?${new URLSearchParams({ jobId })}`,
        { method: 'GET', headers: { authorization: `Bearer ${serviceToken}` }, maxBytes: 64_000 }, 'Bluesky video job status', false))?.jobStatus);
      if (status?.state === 'JOB_STATE_COMPLETED') {
        const ready = blob(status.blob);
        if (!ready) throw schemaError('Bluesky video job status', false);
        return ready;
      }
      if (status?.state === 'JOB_STATE_FAILED') throw new PlatformError(`Bluesky video processing failed: ${String(status.error ?? status.message ?? 'unknown')}`, { code: 'VideoProcessingFailed' });
    }
    throw new PlatformError('Bluesky video processing did not finish in time; retry later', { code: 'VideoTimedOut', status: 504 });
  }

  async publish(part: PublishPart, context: PublishContext): Promise<RemoteRef> {
    if (part.poll) throw new PlatformError('Bluesky has no native polls; render the X options and link before publishing', { code: 'PollNotSupported' });
    const key = blueskyRecordKey(context.idempotencyKey);
    if (part.media.length > DESTINATION_MAX_MEDIA.bluesky) throw new PlatformError(`Bluesky accepts at most ${DESTINATION_MAX_MEDIA.bluesky} images per part (a gallery past four)`, { code: 'TooManyImages' });
    const pictures = part.media.filter(item => item.mimeType !== 'video/mp4');
    const videos = part.media.filter(item => item.mimeType === 'video/mp4');
    if (videos.length > 1 || (videos.length && pictures.length)) throw new PlatformError('A Bluesky post embeds either images or a single video', { code: 'MixedMedia' });
    const video = videos[0];
    for (const image of pictures) validateImage(image, 2_000_000);
    if (part.sensitiveLabels?.some(l => !BLUESKY_SENSITIVE_LABELS.includes(l))) throw new PlatformError('Unsupported Bluesky sensitive label', { code: 'InvalidSensitiveLabel' });

    const sensitive = isSensitiveContent(part);
    const labels = sensitive ? [...new Set(part.sensitiveLabels?.length ? part.sensitiveLabels : [this.config.sensitiveLabel])] : [];
    const prefix = warningPrefix(part), text = `${prefix}${part.text}`;
    if (!validTextMentions(part.text, part.mentions ?? []) || part.mentions?.some(m => !didValid(m.did))) {
      throw new PlatformError('Bluesky mapped mentions require valid text ranges and resolved DIDs', { code: 'InvalidMention' });
    }
    const facets = blueskyLinkFacets(text);
    for (const { start, end, url } of part.links ?? []) {
      const uri = webUrl(url);
      if (!uri) throw new PlatformError('Bluesky links require a web URL', { code: 'InvalidLink' });
      facets.push({ index: { byteStart: Buffer.byteLength(prefix + part.text.slice(0, start)), byteEnd: Buffer.byteLength(prefix + part.text.slice(0, end)) }, features: [{ $type: 'app.bsky.richtext.facet#link', uri }] });
    }
    for (const m of part.mentions ?? []) {
      const byteStart = Buffer.byteLength(prefix + part.text.slice(0, m.start)), byteEnd = Buffer.byteLength(prefix + part.text.slice(0, m.end));
      if (facets.some(f => byteStart < f.index.byteEnd && byteEnd > f.index.byteStart)) throw new PlatformError('A mapped mention overlaps a URL', { code: 'InvalidMention' });
      facets.push({ index: { byteStart, byteEnd }, features: [{ $type: 'app.bsky.richtext.facet#mention', did: m.did! }] });
    }
    facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
    if (!text.trim() && !part.media.length) throw new PlatformError('Cannot publish an empty Bluesky post', { code: 'EmptyPost' });
    if (Buffer.byteLength(text) > 3000 || graphemes(text).length > 300) throw new PlatformError('Split Bluesky parts before publishing (300 graphemes / 3000 UTF-8 bytes)', { code: 'TextTooLong' });

    let reply: { root: StrongRef; parent: StrongRef } | undefined;
    if (context.parent) {
      const parent = strong({ uri: context.parent.uri ?? context.parent.id, cid: context.parent.cid });
      const rootRef = context.root ?? context.parent;
      const root = strong({ uri: rootRef.uri ?? rootRef.id, cid: rootRef.cid });
      if (!parent || !root) throw new PlatformError('Bluesky replies require root and parent URI/CID strong references', { code: 'InvalidReply' });
      reply = { root, parent };
    } else if (context.root) throw new PlatformError('A thread root without a parent is not a valid reply', { code: 'InvalidReply' });

    const session = await this.login();
    const images: JsonObject[] = [];
    for (const image of pictures) {
      const result = object(await this.authenticated('com.atproto.repo.uploadBlob',
        { method: 'POST', headers: { 'content-type': image.mimeType }, body: image.bytes, timeoutMs: uploadTimeout(image.bytes.length) }, 'Bluesky image upload', false));
      const uploaded = blob(result?.blob);
      if (!uploaded || uploaded.mimeType !== image.mimeType || uploaded.size !== image.bytes.length) throw schemaError('Bluesky image upload', false);
      images.push({ alt: image.alt, image: uploaded, aspectRatio: { width: image.width, height: image.height } });
    }
    const videoBlob = video ? await this.uploadVideoBlob(video, session) : undefined;
    const media = video && videoBlob
      ? { $type: 'app.bsky.embed.video', video: videoBlob, aspectRatio: { width: video.width, height: video.height }, ...(video.alt ? { alt: video.alt } : {}), ...(video.animated ? { presentation: 'gif' } : {}) }
      : images.length > 4 ? { $type: 'app.bsky.embed.gallery', items: images.map(img => ({ $type: 'app.bsky.embed.gallery#image', ...img })) }
      : images.length ? { $type: 'app.bsky.embed.images', images } : undefined;
    const quote = part.quote && strong({ uri: part.quote.uri ?? part.quote.id, cid: part.quote.cid });
    const quoteEmbed = quote && { $type: 'app.bsky.embed.record', record: quote };
    const embed = quoteEmbed && media ? { $type: 'app.bsky.embed.recordWithMedia', record: quoteEmbed, media } : quoteEmbed || media;
    const record: JsonObject = {
      $type: collection, text, createdAt: part.backdate ?? this.now().toISOString(),
      ...(labels.length ? { labels: { $type: 'com.atproto.label.defs#selfLabels', values: labels.map(val => ({ val })) } } : {}),
      ...(facets.length ? { facets } : {}), ...(reply ? { reply } : {}), ...(embed ? { embed } : {}),
    };
    const expectedUri = `at://${session.did}/${collection}/${key}`;
    try {
      const result = object(await this.authenticated('com.atproto.repo.createRecord',
        jsonBody({ repo: session.did, collection, rkey: key, record, validate: true }), 'Bluesky post creation', true));
      if (result?.uri !== expectedUri || !cidValid(result.cid) || result.validationStatus === 'invalid') throw schemaError('Bluesky post creation', true);
      return { id: result.uri, uri: result.uri, cid: result.cid, url: postUrl(result.uri) };
    } catch (error) {
      if (object(error)?.code !== 'RecordAlreadyExists') throw error;
      try {
        const existing = object(await this.authenticated(`com.atproto.repo.getRecord?${new URLSearchParams({ repo: session.did, collection, rkey: key })}`,
          { method: 'GET' }, 'Bluesky idempotency lookup', false));
        const actual = object(existing?.value);
        if (!actual || existing?.uri !== expectedUri || !cidValid(existing.cid) || !isoDate(actual.createdAt)) throw schemaError('Bluesky idempotency lookup');
        const { createdAt: _a, ...actualContent } = actual, { createdAt: _e, ...expectedContent } = record;
        if (canonicalJson(actualContent) !== canonicalJson(expectedContent)) throw new PlatformError('The deterministic Bluesky record key already belongs to different content', { code: 'IdempotencyConflict', uncertain: true });
        return { id: existing.uri, uri: existing.uri, cid: existing.cid, url: postUrl(existing.uri) };
      } catch (lookupError) {
        const d = object(lookupError);
        throw new PlatformError('Bluesky idempotency reconciliation: the remote outcome cannot be confirmed', {
          status: typeof d?.status === 'number' ? d.status : undefined,
          retryAfter: typeof d?.retryAfter === 'number' ? Math.ceil(d.retryAfter) : undefined,
          code: typeof d?.code === 'string' ? d.code : 'UnknownOutcome', uncertain: true,
        });
      }
    }
  }

  async retract(ref: RemoteRef): Promise<void> {
    const target = parseUri(ref.uri ?? ref.id);
    if (!target) throw new PlatformError('Not a Bluesky post reference', { code: 'InvalidReference' });
    await this.authenticated('com.atproto.repo.deleteRecord', jsonBody({ repo: target.did, collection, rkey: target.key }), 'Bluesky post deletion', false);
  }

  /** Asks the account's own server: unlike the public AppView, it says outright that a record does not exist. */
  async postState(id: string): Promise<XPostState | undefined> {
    const target = parseUri(id);
    if (!target) return undefined;
    try {
      const { pds } = await this.discover();
      const record = object(await requestJson(this.transport, `${pds}/xrpc/com.atproto.repo.getRecord?${new URLSearchParams({ repo: target.did, collection, rkey: target.key })}`, { method: 'GET' }, 'Bluesky post lookup'));
      return record?.uri === id ? { state: 'live' } : undefined;
    } catch (error) { return object(error)?.code === 'RecordNotFound' ? { state: 'gone' } : undefined; }
  }

  async collect(since?: string): Promise<SourceSnapshot> {
    const fetchedAt = this.now().toISOString();
    const warnings: string[] = [], seen = new Map<string, SourcePost>();
    let complete = true, accountId = this.session?.did ?? this.config.identifier, oldest: string | undefined, reachedWatermark = !since;
    try {
      const identity = await this.discover();
      accountId = identity.did;
      let cursor: string | undefined;
      const cursors = new Set<string>();
      for (let page = 0; page < 3; page++) {
        const query = new URLSearchParams({ actor: identity.did, limit: '100', filter: 'posts_with_replies', includePins: 'false', ...(cursor ? { cursor } : {}) });
        const result = object(await requestJson(this.transport, `${this.publicUrl}/xrpc/app.bsky.feed.getAuthorFeed?${query}`,
          { method: 'GET', maxBytes: 8_000_000 }, 'Bluesky author feed'));
        if (!result || !Array.isArray(result.feed) || result.feed.length > 100 || (own(result, 'cursor') && !nonempty(result.cursor))) {
          complete = false; warnings.push('Bluesky author feed schema is incomplete'); break;
        }
        for (const entry of result.feed) {
          const parsed = parsePost(entry, identity.did, identity.pds);
          if (!parsed.post) { complete = false; warnings.push('a Bluesky post had incomplete metadata (held individually)'); continue; }
          const reason = object(object(entry)?.reason);
          const orderedAt = reason?.$type === 'app.bsky.feed.defs#reasonRepost' && typeof reason.indexedAt === 'string' ? reason.indexedAt : parsed.post.createdAt;
          if (!parsed.valid && (!since || orderedAt > since)) warnings.push('a Bluesky post had incomplete metadata (held individually)');
          if (reason?.$type !== 'app.bsky.feed.defs#reasonPin' && (!oldest || orderedAt < oldest)) oldest = orderedAt;
          const previous = seen.get(parsed.post.id);
          if (!previous || (previous.repost && !parsed.post.repost)) seen.set(parsed.post.id, parsed.post);
        }
        if (since && oldest && oldest <= since) { reachedWatermark = true; break; }
        if (!result.cursor) { reachedWatermark = true; break; }
        const next = result.cursor as string;
        if (!result.feed.length || cursors.has(next)) { complete = false; warnings.push('Bluesky pagination did not make progress'); break; }
        cursors.add(next); cursor = next;
      }
    } catch (error) { complete = false; warnings.push(warning(error)); }
    const watermark = complete && !reachedWatermark ? oldest : undefined;
    if (complete && !reachedWatermark) { complete = false; warnings.push('Bluesky backlog since the last scan exceeds the page budget; scan more often'); }
    if (!complete && !warnings.length) warnings.push('Some Bluesky posts have incomplete relation, media or moderation metadata');
    return { platform: this.platform, accountId, posts: [...seen.values()], fetchedAt, complete, ...(watermark ? { watermark } : {}), warnings };
  }

  async close(): Promise<void> { this.session = undefined; this.identity = undefined; }
}
