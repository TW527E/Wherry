import { readFile } from 'node:fs/promises';
import type { AppConfig } from '../config.js';
import { contentWarning, isSensitiveContent } from '../content-warning.js';
import { nativePollPayload } from '../poll.js';
import type { Attachment, Collector, PublishContext, PublishPart, Publisher, RemoteRef, SourcePost, SourceSnapshot, Transport, XPostState } from '../types.js';
import { DESTINATION_MAX_MEDIA } from '../media.js';
import {
  PlatformError, httpsBase, isoDate, jsonBody, multipart, nonempty, object, own, positiveInteger,
  requestJson, schemaError, uploadTimeout, validateImage, warning, webUrl, type JsonObject,
} from './parse.js';

export type SharkeyConfig = AppConfig['sharkey'];
export interface SharkeyOptions { now?: () => Date }
export interface SharkeyLimits { maxNoteTextLength: number; maxCwLength: number; maxAltTextLength: number; maxFileBytes?: number; canPublicNote: boolean }
interface SharkeyAccount { id: string; username: string; policies?: JsonObject }

const noteId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

function parseNote(value: unknown, accountId: string, baseUrl: string): { post?: SourcePost; valid: boolean; reason?: string } {
  const note = object(value), user = object(note?.user);
  if (!note || !noteId(note.id) || note.userId !== accountId || !isoDate(note.createdAt) || (note.text !== null && typeof note.text !== 'string')) {
    return { valid: false, reason: 'note id/userId/createdAt/text shape' };
  }
  let valid = true, reason: string | undefined;
  const fail = (field: string): void => { valid = false; reason ??= field; };
  if (!user || user.id !== accountId || (user.host !== null && user.host !== undefined)) fail('user.id/host');
  if (!own(note, 'cw') || (note.cw !== null && typeof note.cw !== 'string')) fail('cw');
  if (!own(note, 'replyId') || (note.replyId !== null && !noteId(note.replyId))) fail('replyId');
  if (!own(note, 'renoteId') || (note.renoteId !== null && !noteId(note.renoteId))) fail('renoteId');
  if (!Array.isArray(note.files) || note.files.length > 16) fail('files');
  if (typeof note.localOnly !== 'boolean') fail('localOnly');
  const knownVisibility = ['public', 'home', 'followers', 'specified'].includes(String(note.visibility));
  if (!knownVisibility) fail('visibility');
  if (own(note, 'isSensitive') && typeof note.isSensitive !== 'boolean') fail('isSensitive');

  const files = Array.isArray(note.files) ? note.files : [];
  let sensitive = note.isSensitive === true;
  const attachments: Attachment[] = [];
  for (const raw of files) {
    const file = object(raw), props = object(file?.properties);
    const mime = typeof file?.type === 'string' ? file.type : '';
    const url = webUrl(file?.url), alt = typeof file?.comment === 'string' ? file.comment : '';
    if (!file || !noteId(file.id) || !mime || !url || !positiveInteger(file.size)
      || !own(file, 'comment') || (file.comment !== null && typeof file.comment !== 'string') || typeof file.isSensitive !== 'boolean') fail('file shape');
    if (file?.isSensitive === true) sensitive = true;
    if (props && ((own(props, 'width') && !positiveInteger(props.width)) || (own(props, 'height') && !positiveInteger(props.height)))) fail('file dimensions');
    const kind = mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : 'unknown';
    attachments.push({
      kind, url, mimeType: mime || undefined, alt,
      size: positiveInteger(file?.size) ? file.size : undefined,
      width: positiveInteger(props?.width) ? props.width : undefined,
      height: positiveInteger(props?.height) ? props.height : undefined,
      animated: mime === 'image/gif' || mime === 'image/apng' || props?.isAnimated === true ? true : undefined,
    });
  }
  if (own(note, 'fileIds') && (!Array.isArray(note.fileIds) || note.fileIds.length !== files.length || note.fileIds.some((id, i) => !noteId(id) || id !== object(files[i])?.id))) fail('fileIds');

  let poll = false;
  if (own(note, 'poll') && note.poll !== null) {
    poll = true;
    const detail = object(note.poll);
    if (!detail || typeof detail.multiple !== 'boolean' || !Array.isArray(detail.choices) || detail.choices.length < 2
      || detail.choices.some(c => typeof object(c)?.text !== 'string' || !count(object(c)?.votes))) fail('poll');
    if (detail && own(detail, 'expiresAt') && detail.expiresAt !== null && !isoDate(detail.expiresAt)) fail('poll.expiresAt');
  }

  let relationKnown = own(note, 'replyId') && (note.replyId === null || noteId(note.replyId));
  let replyToAuthorId: string | null | undefined = note.replyId === null ? null : undefined;
  if (noteId(note.replyId)) {
    const parent = object(note.reply);
    if (!parent || parent.id !== note.replyId || !noteId(parent.userId)) relationKnown = false;
    else replyToAuthorId = parent.userId;
  }
  if (!relationKnown) fail('reply relation');
  const text = note.text ?? '';
  const cw = typeof note.cw === 'string' ? note.cw : undefined;
  const renote = noteId(note.renoteId) ? note.renoteId : undefined;
  const repost = Boolean(renote && !text && !files.length && !poll && !cw);
  const restricted = note.visibility !== 'public' || note.localOnly === true || note.channelId != null;
  return {
    valid, reason,
    post: {
      platform: 'sharkey', id: note.id, authorId: accountId, createdAt: note.createdAt, text,
      url: `${baseUrl}/notes/${encodeURIComponent(note.id)}`,
      replyToId: note.replyId === null ? null : noteId(note.replyId) ? note.replyId : undefined,
      replyToAuthorId, relationKnown,
      visibility: !knownVisibility ? 'unknown' : restricted ? 'restricted' : 'public',
      repost, quoteUrl: renote && !repost ? `${baseUrl}/notes/${encodeURIComponent(renote)}` : undefined,
      poll, cw, sensitive, attachments, metadataComplete: valid,
    },
  };
}

export class SharkeyClient implements Publisher, Collector {
  readonly destination = 'sharkey' as const;
  readonly platform = 'sharkey' as const;
  private readonly baseUrl: string;
  private readonly now: () => Date;
  private account?: SharkeyAccount;
  private limits?: SharkeyLimits;
  private folderId?: string | null;
  private inflight = new Map<string, Promise<unknown>>();

  constructor(private readonly config: SharkeyConfig, private readonly transport: Transport, options: SharkeyOptions = {}) {
    this.baseUrl = httpsBase(config.baseUrl, 'Sharkey instance');
    this.now = options.now ?? (() => new Date());
  }

  private once<T>(key: string, load: () => Promise<T>): Promise<T> {
    const active = this.inflight.get(key) as Promise<T> | undefined;
    if (active) return active;
    const promise = load().finally(() => { this.inflight.delete(key); });
    this.inflight.set(key, promise);
    return promise;
  }

  private api(method: string, body: JsonObject, mutation = false): Promise<unknown> {
    return requestJson(this.transport, `${this.baseUrl}/api/${method}`,
      jsonBody({ ...body, ...(this.config.token ? { i: this.config.token } : {}) }), `Sharkey ${method}`, mutation);
  }

  private discover(): Promise<SharkeyAccount> {
    if (this.account) return Promise.resolve(this.account);
    return this.once('account', async () => {
      if (!this.config.token && !this.config.userId && !this.config.username) throw new PlatformError('Configure a Sharkey token, user ID or username', { code: 'MissingAccount' });
      // Prefer public users/show when id/username is set so write-only tokens work without read:account.
      const useSelf = !this.config.userId && !this.config.username;
      const body: JsonObject = this.config.userId ? { userId: this.config.userId } : { username: this.config.username, host: null };
      const result = object(await this.api(useSelf ? 'i' : 'users/show', useSelf ? {} : body));
      if (!noteId(result?.id) || !nonempty(result?.username) || (result.host !== null && result.host !== undefined)) throw schemaError('Sharkey account discovery');
      if ((this.config.userId && this.config.userId !== result.id) || (this.config.username && this.config.username.toLowerCase() !== result.username.toLowerCase())) {
        throw new PlatformError('The Sharkey token belongs to a different configured account', { code: 'AccountMismatch' });
      }
      if (own(result, 'policies') && !object(result.policies)) throw schemaError('Sharkey account policies');
      return (this.account = { id: result.id, username: result.username, policies: object(result.policies) });
    });
  }

  /** Whose token this is, if it may tell: that takes read:account, which posting does not need. */
  async tokenOwner(): Promise<string | undefined> {
    try { const id = object(await this.api('i', {}))?.id; return noteId(id) ? id : undefined; }
    catch (error) { if ((error as PlatformError).status === 403) return undefined; throw error; }
  }

  private resolveFolder(): Promise<string | null> {
    if (this.folderId !== undefined) return Promise.resolve(this.folderId);
    const name = this.config.driveFolder;
    if (!name) return Promise.resolve(this.folderId = null);
    return this.once('folder', async () => {
      const found = await this.api('drive/folders/find', { name, folderId: null });
      if (!Array.isArray(found)) throw schemaError('Sharkey drive folder lookup');
      for (const raw of found) {
        const folder = object(raw);
        if (folder && noteId(folder.id) && folder.name === name && (folder.parentId === null || folder.parentId === undefined)) return (this.folderId = folder.id);
      }
      const created = object(await this.api('drive/folders/create', { name, parentId: null }, false));
      if (!created || !noteId(created.id)) throw schemaError('Sharkey drive folder creation', false);
      return (this.folderId = created.id);
    });
  }

  async getLimits(): Promise<SharkeyLimits> {
    if (this.limits) return { ...this.limits };
    return {
      ...await this.once('limits', async () => {
        const [account, metaRaw] = await Promise.all([this.discover(), this.api('meta', { detail: true })]);
        const meta = object(metaRaw);
        if (!meta || !positiveInteger(meta.maxNoteTextLength) || (own(meta, 'policies') && !object(meta.policies))) throw schemaError('Sharkey instance policies');
        const policies = { ...object(meta.policies), ...account.policies };
        const maxCwLength = meta.maxCwLength ?? 500, maxAltTextLength = meta.maxFileCommentLength ?? 20_000;
        if (!positiveInteger(maxCwLength) || !positiveInteger(maxAltTextLength)) throw schemaError('Sharkey text policies');
        if (own(policies, 'canPublicNote') && typeof policies.canPublicNote !== 'boolean') throw schemaError('Sharkey publication policy');
        const ceilings: number[] = [];
        if (own(meta, 'maxFileSize')) {
          if (!count(meta.maxFileSize)) throw schemaError('Sharkey instance file policy');
          ceilings.push(meta.maxFileSize);
        }
        if (own(policies, 'maxFileSizeMb')) {
          if (typeof policies.maxFileSizeMb !== 'number' || !Number.isFinite(policies.maxFileSizeMb) || policies.maxFileSizeMb < 0) throw schemaError('Sharkey role file policy');
          ceilings.push(Math.floor(policies.maxFileSizeMb * 1024 * 1024));
        }
        return (this.limits = {
          maxNoteTextLength: meta.maxNoteTextLength, maxCwLength, maxAltTextLength,
          maxFileBytes: ceilings.length ? Math.min(...ceilings) : undefined, canPublicNote: policies.canPublicNote !== false,
        });
      }),
    };
  }

  private async prepare(part: PublishPart, sent: NonNullable<RemoteRef['media']> = []) {
    if (!this.config.token) throw new PlatformError('A Sharkey API token is required for publishing', { code: 'MissingCredentials' });
    if (part.media.length > DESTINATION_MAX_MEDIA.sharkey) throw new PlatformError(`At most ${DESTINATION_MAX_MEDIA.sharkey} images or videos per note`, { code: 'TooManyImages' });
    if (part.poll) {
      if (part.media.length) throw new PlatformError('An X poll cannot be combined with media', { code: 'MixedMedia' });
      nativePollPayload(part.poll, 'sharkey', this.now().getTime());
    }
    if (!part.text.trim() && !part.media.length && !part.poll) throw new PlatformError('Cannot publish an empty Sharkey note', { code: 'EmptyPost' });
    const cw = contentWarning(part), sensitive = isSensitiveContent(part);
    for (const item of part.media) if (item.mimeType !== 'video/mp4') validateImage(item);
    const limits = await this.getLimits();
    if (!limits.canPublicNote) throw new PlatformError('The account role cannot create public notes', { code: 'PublicNotesNotAllowed' });
    if (part.text.length > limits.maxNoteTextLength || (cw?.length ?? 0) > limits.maxCwLength) throw new PlatformError('Split text/CW to the Sharkey instance limits before publishing', { code: 'TextTooLong' });
    for (const item of part.media) {
      const size = item.mimeType === 'video/mp4' ? item.size : item.bytes.length;
      if (limits.maxFileBytes !== undefined && size > limits.maxFileBytes) {
        throw new PlatformError(item.mimeType === 'video/mp4' ? 'Video exceeds the Sharkey instance file size limit' : `Image exceeds the ${limits.maxFileBytes}-byte destination limit`,
          { code: item.mimeType === 'video/mp4' ? 'VideoTooLarge' : 'ImageTooLarge' });
      }
      if (item.alt.length > limits.maxAltTextLength) throw new PlatformError(`${item.mimeType === 'video/mp4' ? 'Video' : 'Image'} alt text exceeds the Sharkey instance limit`, { code: 'AltTooLong' });
    }
    const fileIds: string[] = [];
    const folderId = part.media.length ? await this.resolveFolder() : null;
    const stamp = this.now().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
    for (const [index, item] of part.media.entries()) {
      const known = sent.find(e => e.sha256 === item.sha256 && Boolean(e.sensitive) === sensitive && noteId(e.id) && !fileIds.includes(e.id));
      if (known) { fileIds.push(known.id!); continue; }
      const video = item.mimeType === 'video/mp4';
      const ext = video ? 'mp4' : item.mimeType === 'image/png' ? 'png' : 'jpg';
      const bytes = video ? await readFile(item.path) : item.bytes;
      const filename = this.config.uploadName.replaceAll('{timestamp}', stamp).replaceAll('{index}', String(index)).replaceAll('{ext}', ext);
      const form = multipart({ i: this.config.token, comment: item.alt, isSensitive: String(sensitive), force: 'true', ...(folderId ? { folderId } : {}) },
        [{ field: 'file', filename, mimeType: item.mimeType, bytes }]);
      const op = video ? 'Sharkey video upload' : 'Sharkey image upload';
      const file = object(await requestJson(this.transport, `${this.baseUrl}/api/drive/files/create`,
        { method: 'POST', headers: { 'content-type': form.contentType }, body: form.body, timeoutMs: uploadTimeout(form.body.length) }, op, false));
      if (!noteId(file?.id) || (sensitive && file.isSensitive !== true) || (!video && file.comment !== undefined && (file.comment ?? '') !== item.alt)) throw schemaError(op, false);
      fileIds.push(file.id);
    }
    return { cw, fileIds, media: part.media.map((item, i) => ({ sha256: item.sha256, id: fileIds[i]!, ...(sensitive ? { sensitive } : {}) })) };
  }

  async publish(part: PublishPart, context: PublishContext): Promise<RemoteRef> {
    if (!nonempty(context.idempotencyKey)) throw new PlatformError('A durable idempotency key is required', { code: 'MissingIdempotencyKey' });
    if (context.parent && !noteId(context.parent.id)) throw new PlatformError('Sharkey replies require a note ID', { code: 'InvalidReply' });
    if (context.root && !context.parent) throw new PlatformError('A thread root without a parent is not a valid reply', { code: 'InvalidReply' });
    const { cw, fileIds, media } = await this.prepare(part);
    const result = object(await this.api('notes/create', {
      text: part.text || null, visibility: 'public', localOnly: false,
      ...(cw !== undefined ? { cw } : {}), ...(fileIds.length ? { fileIds } : {}),
      ...(part.poll ? { poll: nativePollPayload(part.poll, 'sharkey', this.now().getTime()) } : {}),
      ...(context.parent ? { replyId: context.parent.id } : {}),
      ...(part.quote && noteId(part.quote.id) ? { renoteId: part.quote.id } : {}),
    }, true));
    const note = object(result?.createdNote);
    if (!noteId(note?.id)) throw schemaError('Sharkey note creation', true);
    if (part.poll) {
      const created = object(note.poll);
      if (!created || created.multiple !== false || !isoDate(created.expiresAt)
        || Date.parse(created.expiresAt) !== Date.parse(part.poll.expiresAt!)
        || !Array.isArray(created.choices) || created.choices.length !== part.poll.options.length
        || created.choices.some((c, i) => object(c)?.text !== part.poll!.options[i]!.text)) throw schemaError('Sharkey poll creation', true);
    }
    return { id: note.id, uri: webUrl(note.uri), url: `${this.baseUrl}/notes/${encodeURIComponent(note.id)}`, ...(media.length ? { media } : {}) };
  }

  editable(_ref: RemoteRef, part: PublishPart): boolean { return !part.poll; }

  async edit(ref: RemoteRef, part: PublishPart): Promise<RemoteRef> {
    if (!noteId(ref.id)) throw new PlatformError('Not a Sharkey note reference', { code: 'InvalidReference' });
    const { cw, fileIds, media } = await this.prepare(part, ref.media);
    try {
      const result = object(await this.api('notes/edit', {
        editId: ref.id, text: part.text || ' ', visibility: 'public', localOnly: false,
        ...(cw !== undefined ? { cw } : {}), ...(fileIds.length ? { fileIds } : {}),
        ...(part.quote && noteId(part.quote.id) ? { renoteId: part.quote.id } : {}),
      }));
      if (object(result?.createdNote)?.id !== ref.id) throw schemaError('Sharkey note edit');
    } catch (error) { if (object(error)?.code !== 'NO_SUCH_NOTE') throw error; }
    const { media: _before, ...rest } = ref;
    return { ...rest, ...(media.length ? { media } : {}) };
  }

  async retract(ref: RemoteRef): Promise<void> {
    if (!noteId(ref.id)) throw new PlatformError('Not a Sharkey note reference', { code: 'InvalidReference' });
    await this.api('notes/delete', { noteId: ref.id }).catch(error => { if (object(error)?.code !== 'NO_SUCH_NOTE') throw error; });
  }

  async postState(id: string): Promise<XPostState | undefined> {
    try { return object(await this.api('notes/show', { noteId: id }))?.id === id ? { state: 'live' } : undefined; }
    catch (error) { return object(error)?.code === 'NO_SUCH_NOTE' ? { state: 'gone' } : undefined; }
  }

  async collect(since?: string): Promise<SourceSnapshot> {
    const fetchedAt = this.now().toISOString();
    let accountId = this.config.userId || this.config.username, complete = true, oldest: string | undefined, reachedWatermark = !since;
    const warnings: string[] = [], posts = new Map<string, SourcePost>();
    try {
      const account = await this.discover();
      accountId = account.id;
      let untilId: string | undefined;
      const cursors = new Set<string>();
      for (let page = 0; page < 3; page++) {
        const result = await this.api('users/notes', { userId: account.id, limit: 100, withReplies: true, withRenotes: true, withChannelNotes: true, ...(untilId ? { untilId } : {}) });
        if (!Array.isArray(result) || result.length > 100) { complete = false; warnings.push('Sharkey notes response is not a bounded note array'); break; }
        let progress = 0;
        for (const raw of result) {
          const parsed = parseNote(raw, account.id, this.baseUrl);
          if (!parsed.valid && parsed.reason && (!since || !parsed.post || parsed.post.createdAt > since)) warnings.push(`note incomplete: ${parsed.reason}${parsed.post ? ` (id ${parsed.post.id})` : ''}`);
          if (!parsed.post) { complete = false; continue; }
          if (parsed.post.createdAt && (!oldest || parsed.post.createdAt < oldest)) oldest = parsed.post.createdAt;
          if (!posts.has(parsed.post.id)) { posts.set(parsed.post.id, parsed.post); progress++; }
          else { complete = false; warnings.push('Sharkey feed repeated a note ID'); }
        }
        if (since && oldest && oldest <= since) { reachedWatermark = true; break; }
        if (result.length < 100) { reachedWatermark = true; break; }
        const next = object(result.at(-1))?.id;
        if (!noteId(next) || cursors.has(next) || !progress) { complete = false; warnings.push('Sharkey pagination did not make progress'); break; }
        cursors.add(next); untilId = next;
      }
    } catch (error) { complete = false; warnings.push(warning(error)); }
    const watermark = complete && !reachedWatermark ? oldest : undefined;
    if (complete && !reachedWatermark) { complete = false; warnings.push('Sharkey backlog since the last scan exceeds the page budget; scan more often'); }
    if (!complete && !warnings.length) warnings.push('Some Sharkey notes have incomplete relation, visibility or media metadata');
    return { platform: this.platform, accountId, posts: [...posts.values()], fetchedAt, complete, ...(watermark ? { watermark } : {}), warnings: [...new Set(warnings)] };
  }
}
