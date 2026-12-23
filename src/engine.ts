import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from './config.js';
import { inWrittenOrder, MIRROR_PENDING_MS, Store } from './store.js';
import { BLUESKY_SENSITIVE_LABELS, contentWarning, isSensitiveContent } from './content-warning.js';
import { articleUrl, cleanXLinks, fixupUrl, normalizeText, plainMfm, similarity, splitText, X_WEIGHTED_LIMIT, xLength } from './text.js';
import { FORMATS, pollText, type PostBody } from './formats.js';
import { hashDistance, photoHash, prepareImage, sourceBytes, X_MAX_MEDIA } from './media.js';
import { prepareVideo, MAX_VIDEO_SECONDS } from './video.js';
import { nativePollPayload, pollSnapshotSchema, xPollUrl } from './poll.js';
import { renderNativeMentions, renderXMentions, validTextMentions, type MentionText } from './mentions.js';
import { describe, PLATFORM_NAMES, QUOTE_MEDIA_MISSING } from './labels.js';
import { resolveBlueskyMentions } from './platforms/bluesky.js';
import { telegramMessageLinks } from './platforms/telegram.js';
import { PLATFORMS, type Attachment, type Batch, type Collector, type Destination, type InlineButton, type Job, type PartSection, type PreparedMedia, type PublishPart, type Publisher, type RemoteRef, type SourcePlatform, type SourcePost, type SourceSnapshot, type StoredPost, type Transport, type XPostState } from './types.js';

const mediaUrl = z.string().url().refine(value => /^https?:\/\//i.test(value), 'Media URLs must be http(s)');
const mediaPath = z.string().refine(value => !value.split(/[\\/]/).includes('..'), 'Media paths must not traverse');
const attachmentSchema = z.object({
  kind: z.enum(['image', 'video', 'audio', 'unknown']), url: mediaUrl.optional(), path: mediaPath.optional(),
  mimeType: z.string().optional(), alt: z.string().default(''), sha256: z.string().optional(),
  width: z.number().positive().optional(), height: z.number().positive().optional(), size: z.number().nonnegative().optional(),
  animated: z.boolean().optional(), durationSeconds: z.number().positive().optional(),
});
export const sourcePostSchema = z.object({
  platform: z.enum([...PLATFORMS, 'local']), id: z.string().min(1), authorId: z.string().min(1),
  createdAt: z.string().datetime(), text: z.string().max(100_000), url: z.string().url().optional(),
  earlierVersions: z.array(z.string().regex(/^\d{1,25}$/)).max(20).optional(),
  mentions: z.array(z.object({ handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/), start: z.number().int().nonnegative(), end: z.number().int().positive() })).max(1000).optional(),
  replyToId: z.string().nullable().optional(), replyToAuthorId: z.string().nullable().optional(), relationKnown: z.boolean(),
  visibility: z.enum(['public', 'restricted', 'unknown']), repost: z.boolean().optional(), quoteUrl: mediaUrl.optional(),
  quoted: z.object({ author: z.string().min(1), text: z.string().max(100_000), sensitive: z.boolean().optional(), attachments: z.array(attachmentSchema).max(100) }).optional(),
  poll: z.boolean().optional(), pollData: pollSnapshotSchema.optional(),
  cw: z.string().optional(), sensitive: z.boolean().optional(), sensitiveLabels: z.array(z.enum(BLUESKY_SENSITIVE_LABELS)).max(4).optional(),
  attachments: z.array(attachmentSchema).max(100), metadataComplete: z.boolean(),
}).refine(post => !post.mentions?.length || (post.platform === 'x' && validTextMentions(post.text, post.mentions)), 'Invalid source mention ranges');
const snapshotSchema = z.object({
  platform: z.enum(PLATFORMS), accountId: z.string().min(1), posts: z.array(sourcePostSchema).max(1000),
  fetchedAt: z.string().datetime(), complete: z.boolean(), watermark: z.string().datetime().optional(), warnings: z.array(z.string()),
});

const DEGRADE_SEAL_FRESHNESS_AFTER_FAILURES = 3;
const SEAL_STUCK_ALERT_MS = 30 * 60_000;
const DEADLINE_RETRY_MS = 5 * 60_000;
// UTF-8 bytes so CJK sentences (~3 bytes/char) and Latin phrases share a comparable floor.
const MIRROR_MATCH_MIN_TEXT_BYTES = 20;
/** Telegram refuses a button whose address is longer. */
const MAX_BUTTON_URL = 2000;
/** Far above what one person writes; reaching it means copies are being taken for new posts. */
const MAX_SYNCED_PER_HOUR = 30;
const HOUR_MS = 3600_000;
const SINGLE_PART_LIMIT = { graphemes: 300, utf8Bytes: 3000 } as const;
const NO_VIDEO_SOURCE = 'x_video_has_no_downloadable_source';
const CALLED_OFF = 'Batch no longer approved for publication';
const DIFFERENT_PHOTO_BITS = 24;
const PHOTO_TIMEOUT_MS = 10_000;
const MAX_PHOTOS_COMPARED = 60;
export const MAX_SCHEDULED_POSTS = 25;

export const exceedsXLimit = (text: string): boolean => xLength(text) > X_WEIGHTED_LIMIT;
const requiresSplit = (text: string): boolean => { try { return splitText(text, SINGLE_PART_LIMIT).length > 1; } catch { return true; } };
export const holdIsApprovable = (reason: string | undefined): boolean => reason === 'long_x_post_requires_manual_review';
const isDecided = (batch: Batch): boolean => batch.state === 'mirror' || ['owner_override', 'owner_retracted'].includes(batch.reason);
const stepPrefix = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 16);
const sourceId = (job: Job): string => job.aggregateId.slice(job.aggregateId.indexOf(':') + 1);
const photoKey = (a: Attachment): string => a.path ?? a.url ?? '';
const isTransient = (error: unknown): boolean => {
  const { status, transient } = error as { status?: number; transient?: boolean };
  return transient === true || status === 408 || status === 429 || (status !== undefined && status >= 500);
};
const retryDue = (attempts: number, retryAfter: number | undefined, now: string): string =>
  new Date(Date.parse(now) + Math.max(retryAfter || 0, 30 * 2 ** attempts) * 1000).toISOString();

export function unsupportedReason(post: SourcePost, videoEnabled = false): string | undefined {
  if (!post.metadataComplete) return 'incomplete_metadata';
  if (post.visibility !== 'public') return 'non_public_content';
  if (post.poll || post.pollData !== undefined) {
    if (post.platform !== 'x') return 'poll_not_supported';
    if (!pollSnapshotSchema.safeParse(post.pollData).success) return 'poll_details_unavailable';
    if (!xPollUrl(post)) return 'poll_source_url_invalid';
  }
  if (post.attachments.length > X_MAX_MEDIA) return 'more_than_twenty_attachments';
  const videos = post.attachments.filter(a => a.kind === 'video');
  if (videos.length) {
    if (!videoEnabled) return 'video_sync_disabled';
    if (videos.some(v => v.durationSeconds !== undefined && v.durationSeconds > MAX_VIDEO_SECONDS)) return 'video_exceeds_duration_limit';
    if (videos.some(v => !v.url && !v.path)) return NO_VIDEO_SOURCE;
  }
  if (post.attachments.some(a => a.kind !== 'video' && (a.kind !== 'image' || a.animated))) return 'only_static_images_or_video';
  if (post.platform === 'x' && exceedsXLimit(post.text) && requiresSplit(post.text)) return 'long_x_post_requires_manual_review';
  if (!post.text.trim() && !post.attachments.length && !post.pollData) return 'empty_content';
  return undefined;
}

function compatibleMedia(a: Attachment[], b: Attachment[]): 'same' | 'possible' | 'different' {
  if (!a.length && !b.length) return 'same';
  if (a.length !== b.length) return 'different';
  if (a.every((m, i) => m.sha256 && b[i]?.sha256 === m.sha256)) return 'same';
  return a.some((m, i) => m.kind !== b[i]?.kind) ? 'different' : 'possible';
}

export type PhotoHashes = ReadonlyMap<string, bigint>;
function photosDiffer(a: Attachment[], b: Attachment[], hashes: PhotoHashes): boolean {
  const left = a.map(item => hashes.get(photoKey(item))), right = b.map(item => hashes.get(photoKey(item)));
  return left.length > 0 && right.length > 0
    && left.every(x => x !== undefined && right.every(y => y !== undefined && hashDistance(x, y) > DIFFERENT_PHOTO_BITS));
}

export interface MirrorDecision { state: 'none' | 'match' | 'review'; mirrorId?: string; reason: string }
export function decideMirror(posts: SourcePost[], candidates: ReturnType<Store['mirrors']>, hashes: PhotoHashes = new Map()): MirrorDecision {
  const text = normalizeText(posts.map(p => p.text).join(''));
  const spaced = normalizeText(posts.map(p => p.text).join('\n'));
  const media = posts.flatMap(p => p.attachments);
  const mediaHashes = new Set(media.map(a => a.sha256).filter((h): h is string => Boolean(h)));
  const postHasPoll = posts.some(p => p.poll || p.pollData);
  const exact: string[] = [];
  let possible = false;
  for (const candidate of candidates) {
    const expected = normalizeText(candidate.post.text);
    if (!text && photosDiffer(media, candidate.post.attachments, hashes)) continue;
    const textEqual = expected === text || expected === spaced;
    const mediaMatch = compatibleMedia(candidate.post.attachments, media);
    const hasPoll = postHasPoll || candidate.post.poll || candidate.post.pollData;
    const evidence = (Boolean(expected) && Buffer.byteLength(expected, 'utf8') >= MIRROR_MATCH_MIN_TEXT_BYTES)
      || (media.length > 0 && mediaMatch === 'same');
    if (textEqual && mediaMatch === 'same' && evidence && !candidate.expired && !hasPoll) { exact.push(candidate.id); continue; }
    const sameMediaHash = mediaHashes.size > 0 && candidate.post.attachments.some(b => Boolean(b.sha256 && mediaHashes.has(b.sha256)));
    const shorter = Math.min(expected.length, spaced.length), longer = Math.max(expected.length, spaced.length);
    const containment = longer > 0 && shorter / longer >= 0.3 && (expected.includes(spaced) || spaced.includes(expected));
    if ((expected && spaced && (similarity(expected, spaced) >= 0.5 || containment))
      || (textEqual && !evidence)
      || (!text && media.length > 0 && candidate.post.attachments.length > 0)
      || sameMediaHash) possible = true;
  }
  if (exact.length > 0) return exact.length === 1 && !possible
    ? { state: 'match', mirrorId: exact[0], reason: 'unique_text_and_media_match' }
    : { state: 'review', reason: 'multiple_possible_manual_mirrors' };
  return possible ? { state: 'review', reason: 'possible_manual_mirror' } : { state: 'none', reason: 'no_mirror_evidence' };
}

export interface ScheduleInput {
  text: string;
  attachments?: Attachment[];
  thread?: Array<{ text: string; attachments?: Attachment[] }>;
  dueAt: string;
  destinations?: Destination[];
  replace?: string;
  /** Id of one press of the button; sending it again returns the same schedule. */
  submission?: string;
}

export class Engine {
  private readonly photoHashes = new Map<string, bigint>();
  private readonly unanswered = new Map<string, number>();
  constructor(
    readonly store: Store, readonly config: AppConfig, readonly transport: Transport,
    private readonly postState: (id: string, platform: Destination) => Promise<XPostState | undefined> = async () => undefined,
  ) {}

  /** Everywhere a post goes: not back where it came from, nor where the owner already put it by hand. */
  destinationsFor(batch: Pick<Batch, 'id' | 'platform'>): Destination[] {
    const byHand = this.store.nativeCopyPlatforms(batch.id);
    return this.config.destinations.filter(d => d !== batch.platform && !byHand.has(d));
  }

  ingest(value: unknown, now: string = new Date().toISOString()): { added: number; baseline: boolean } {
    const snapshot = snapshotSchema.parse(value) as SourceSnapshot;
    if (!snapshot.complete && !snapshot.watermark) throw new Error(`Incomplete ${snapshot.platform} snapshot; checkpoint unchanged${snapshot.warnings.length ? ` (${snapshot.warnings.join('; ')})` : ''}`);
    if (Date.parse(snapshot.fetchedAt) > Date.parse(now) + 60_000) throw new Error('Snapshot clock is in the future');
    if (snapshot.posts.some(p => p.platform !== snapshot.platform || (!p.repost && p.authorId.toLowerCase() !== snapshot.accountId.toLowerCase()))) {
      throw new Error('Snapshot contains mismatched platform/account');
    }
    const identity = this.store.setting<string | undefined>(`account:${snapshot.platform}`, undefined);
    if (identity && identity !== snapshot.accountId) throw new Error('Collector account changed; manual reconfiguration required');
    return this.store.transaction(() => {
      if (!this.store.setting<string | undefined>('mixed_media_since', undefined)) this.store.setSetting('mixed_media_since', now);
      this.store.setSetting(`account:${snapshot.platform}`, snapshot.accountId);
      const baselineAt = this.store.setting<string | undefined>(`baseline:${snapshot.platform}`, undefined);
      let added = 0;
      const sorted = snapshot.posts.map(post => this.withHistory(post)).sort(inWrittenOrder);
      for (const post of sorted) {
        let stored = this.store.getPost(post.platform, post.id);
        if (stored && post.platform !== 'x') this.refreshCollecting(stored, post);
        // Kept out only because the post above it had not rendered yet; now that one is here, so it can join.
        if (stored?.reason === 'self_reply_outside_new_batch' && post.replyToId && this.canJoin(post.platform, post.replyToId)) { this.store.forget(stored); stored = undefined; }
        if (stored) { if (!this.relink(stored, post, now)) this.recoverVideo(stored, post); continue; }
        // A stale timeline can still show the text from before an edit already collected.
        if (post.platform === 'x' && this.store.newerVersion(post.id)) { this.store.addPost(post, 'deleted', 'x_post_edited', now); continue; }
        if (!baselineAt || post.createdAt <= baselineAt) {
          if (this.store.addPost(post, 'baseline', 'first_snapshot_no_backfill', now)) added++;
          // Only baseline posts inside the pending window could still be manually copied to X.
          if (post.platform !== 'x' && post.replyToId === null && !post.repost && !post.quoteUrl && post.visibility === 'public'
            && Date.parse(now) - Date.parse(post.createdAt) < MIRROR_PENDING_MS) this.store.addMirror(post, post.createdAt);
          continue;
        }
        if (Date.parse(post.createdAt) > Date.parse(snapshot.fetchedAt) + 60_000) {
          this.parkWithoutBatch(post, 'source_clock_invalid', now); added++; continue;
        }
        const outbound = this.store.outbound(post);
        if (outbound === 'pending') continue;
        if (outbound) this.store.addPost(post, outbound === 'known' ? 'ignored' : 'mirror_review', `outbound_${outbound}`, now);
        else if (this.config.sources.includes(snapshot.platform)) this.ingestSource(post, now);
        else if (post.platform === 'x') this.store.addPost(post, 'ignored', 'source_not_synced', now);
        else this.ingestNative(post, now);
        added++;
      }
      if (!baselineAt) this.store.setSetting(`baseline:${snapshot.platform}`, snapshot.fetchedAt);
      const priorFresh = this.store.setting<string | undefined>(`fresh:${snapshot.platform}`, undefined);
      const advanceTo = snapshot.complete ? snapshot.fetchedAt
        : [snapshot.watermark!, priorFresh].filter((v): v is string => Boolean(v)).sort().at(-1)!;
      this.store.setSetting(`fresh:${snapshot.platform}`, advanceTo);
      if (!snapshot.complete && snapshot.platform === 'x' && priorFresh && advanceTo > priorFresh) {
        this.store.event('error', `X posts between ${priorFresh} and ${advanceTo} were out of reach and will not sync; post any you still want by hand`);
      }
      const newest = sorted.at(-1)?.createdAt ?? '(none)';
      this.store.event('info', `${snapshot.platform}: ${added} new records from ${snapshot.posts.length} collected${baselineAt ? '' : ' (baseline only)'}; newest=${newest} baseline=${baselineAt ?? snapshot.fetchedAt}${snapshot.warnings.length ? ` — ${snapshot.warnings.join('; ')}` : ''}`);
      return { added, baseline: !baselineAt };
    });
  }

  /** An edit made before a post goes out, on the platforms that keep its id. */
  private refreshCollecting(stored: StoredPost, seen: SourcePost): void {
    if (stored.classification !== 'collecting' || seen.text === stored.post.text || unsupportedReason(seen, this.config.media.video)) return;
    this.store.refreshPost(stored.key, { ...stored.post, text: seen.text }, stored.reason);
    this.noteMirror(stored.batchId!);
  }

  /** Keep this thread findable, so a copy the owner makes by hand elsewhere is recognised and not synced back. */
  private noteMirror(batchId: string, now?: string): void {
    const posts = this.members(batchId).map(m => m.post), root = posts[0];
    if (!root || (root.platform === 'x' && this.config.sources.length < 2)) return;
    const whole = { ...root, text: posts.map(p => p.text).join('\n'), attachments: posts.flatMap(p => p.attachments) };
    if (now) this.store.addMirror(whole, now); else this.store.updateMirror(batchId, whole);
  }

  private canJoin(platform: SourcePlatform, postId: string): boolean {
    const parent = (platform === 'x' ? this.store.newerVersion(postId) : undefined) ?? this.store.getPost(platform, postId);
    return ['open', 'review'].includes(this.store.getBatch(parent?.batchId ?? '')?.state ?? '');
  }

  private recoverVideo(stored: StoredPost, post: SourcePost): void {
    if (stored.classification !== 'unsupported' || stored.reason !== NO_VIDEO_SOURCE || !stored.batchId) return;
    if (this.store.getBatch(stored.batchId)?.state !== 'review' || !post.metadataComplete || post.attachments.length < stored.post.attachments.length) return;
    const refreshed: SourcePost = { ...stored.post, attachments: post.attachments, quoteUrl: stored.post.quoteUrl ?? post.quoteUrl, quoted: stored.post.quoted ?? post.quoted };
    const hold = unsupportedReason(refreshed, this.config.media.video);
    if (hold === NO_VIDEO_SOURCE) return;
    this.store.refreshPost(stored.key, refreshed, hold ?? 'video_source_recovered');
    const remaining = this.holdReason(stored.batchId);
    this.store.updateBatch(stored.batchId, 'review', remaining ?? 'video_source_recovered');
    if (!remaining) this.store.event('error', `The video of held X post ${post.id} can be downloaded now. If you have not posted it by hand, send /approve ${stored.batchId} to publish it`, stored.batchId);
  }

  private ingestNative(post: SourcePost, now: string): void {
    if (!post.relationKnown || post.replyToId === undefined) { this.store.addPost(post, 'mirror_review', 'native_relationship_unknown', now); return; }
    if (post.replyToId !== null || post.repost || post.quoteUrl || post.visibility !== 'public') {
      this.store.addPost(post, 'ignored', 'ignored_native_non_root_or_private', now); return;
    }
    const unsupported = unsupportedReason(post, this.config.media.video);
    const key = Store.postKey(post.platform, post.id);
    this.store.addPost(post, unsupported ? 'unsupported' : 'ready', unsupported || 'manual_x_reminder', now);
    this.store.addMirror(post, now);
    if (unsupported) { this.store.event('error', `Native post held: ${unsupported}`, key); return; }
    if (this.canNotifyOwner()) this.store.enqueue('reminder', key, 'telegram', now);
  }

  private parkWithoutBatch(post: SourcePost, reason: string, now: string): void {
    this.store.addPost(post, 'mirror_review', reason, now);
    this.store.event('error', `${post.platform} post ${post.id} is held for your decision (${reason}) and has no batch to attach a notice to; it will not sync until you handle it`, Store.postKey(post.platform, post.id));
  }

  /** Original creation time of an edited post, falling back to its X snowflake timestamp. */
  private originalTime(post: SourcePost): string {
    const first = post.earlierVersions![0]!;
    const known = this.store.getPost('x', first)?.post.createdAt;
    const made = known ? Date.parse(known) : Math.floor(Number((BigInt(first) >> 22n) + 1288834974657n) / 1000) * 1000;
    return new Date(Math.min(made, Date.parse(post.createdAt))).toISOString();
  }

  private withHistory(post: SourcePost): SourcePost {
    if (!post.earlierVersions?.length) return post;
    const all = new Set(post.earlierVersions.flatMap(id => [...this.store.getPost('x', id)?.post.earlierVersions ?? [], id]));
    const linked = { ...post, earlierVersions: [...all].sort((a, b) => a.length - b.length || a.localeCompare(b)) };
    return { ...linked, createdAt: this.originalTime(linked) };
  }

  /** Re-link a post ingested as new once later edit history ties it to an earlier version. */
  private relink(stored: StoredPost, seen: SourcePost, now: string): boolean {
    if (seen.platform !== 'x' || stored.classification === 'deleted' || (seen.earlierVersions ?? []).every(id => stored.post.earlierVersions?.includes(id))) return false;
    const post = this.withHistory({ ...stored.post, earlierVersions: [...stored.post.earlierVersions ?? [], ...seen.earlierVersions ?? []] });
    const batch = stored.batchId ? this.store.getBatch(stored.batchId) : undefined;
    const mirrored = [post.id, ...post.earlierVersions!].some(id => this.store.mirrorMatchesXId(id));
    const decided = post.earlierVersions!.map(id => this.store.getBatch(this.store.getPost('x', id)?.batchId ?? '')).find(each => each && isDecided(each));
    if ((mirrored || decided) && batch && this.unsent(batch)) {
      this.store.refreshPost(stored.key, post, stored.reason);
      if (mirrored) this.closeAsMirror(batch.id);
      else this.callOff(batch, decided!.state === 'mirror' ? 'mirror' : 'ignored', decided!.reason);
      return true;
    }
    const older = post.earlierVersions!.map(id => this.store.getPost('x', id))
      .filter((old): old is StoredPost => Boolean(old?.batchId) && old!.batchId !== stored.batchId && old!.classification !== 'deleted');
    if (!older.length || (batch && batch.state !== 'open')) {
      this.store.refreshPost(stored.key, post, stored.reason);
      const waiting = older.filter(old => ['open', 'review'].includes(this.store.getBatch(old.batchId!)?.state ?? ''));
      for (const old of waiting) this.discard(old, 'x_post_edited', now);
      return older.length > 0 && waiting.length === older.length;
    }
    const posts = batch ? this.members(batch.id).map(member => member.post) : [stored.post];
    this.store.forget(stored);
    for (const each of posts) this.ingestSource(each.id === post.id ? post : each, now);
    return true;
  }

  private unsent(batch: Batch): boolean {
    return ['open', 'review'].includes(batch.state) || (batch.state === 'sealed' && !this.hasInFlightDelivery(this.store.jobsForAggregate(batch.id)));
  }

  private ingestEdited(post: SourcePost, now: string): boolean {
    const replaced = (post.earlierVersions ?? []).map(id => this.store.getPost('x', id)).filter((old): old is StoredPost => old !== undefined);
    const previous = replaced.filter(old => old.batchId).at(-1);
    const batch = previous?.batchId ? this.store.getBatch(previous.batchId) : undefined;
    if (!previous || !batch) return false;
    const batches = new Map(replaced.map(old => this.store.getBatch(old.batchId ?? '')).filter(b => b !== undefined).map(b => [b.id, b]));
    const decided = isDecided(batch) ? batch : this.unsent(batch) ? [...batches.values()].find(isDecided) : undefined;
    if (decided) {
      const state = decided.state === 'mirror' ? 'mirror' : 'ignored';
      for (const other of batches.values()) if (!isDecided(other) && this.unsent(other)) this.callOff(other, state, decided.reason);
      this.store.addPost(post, state === 'mirror' ? 'manual_mirror' : 'ignored', decided.reason, now);
      return true;
    }
    const isReply = Boolean(previous.post.replyToId), sealed = batch.state === 'sealed';
    if (!sealed && !['open', 'review'].includes(batch.state)) {
      if (isReply) this.store.addPost(post, 'ignored', 'x_edit_not_synced', now);
      return isReply;
    }
    const unsupported = unsupportedReason(post, this.config.media.video);
    if (sealed && unsupported && !(holdIsApprovable(unsupported) && unsupportedReason(previous.post, this.config.media.video) === unsupported)) {
      this.store.addPost(post, 'ignored', 'x_edit_not_synced', now); return true;
    }
    const heldFor = batch.state === 'review' && this.holdReason(batch.id) === batch.reason ? batch.reason : undefined;
    const versions = new Set(post.earlierVersions);
    const next: SourcePost = {
      ...post, replyToId: previous.post.replyToId, replyToAuthorId: previous.post.replyToAuthorId, relationKnown: true,
      ...(!post.quoted && previous.post.quoted && post.quoteUrl === previous.post.quoteUrl ? { quoted: previous.post.quoted } : {}),
    };
    const id = isReply ? batch.id : Store.postKey('x', post.id);
    for (const old of replaced) {
      if (old.batchId && old.batchId !== batch.id) { if (['open', 'review'].includes(this.store.getBatch(old.batchId)?.state ?? '')) this.discard(old, 'x_post_edited', now); }
      else this.store.updatePost(old.key, 'deleted', sealed ? 'x_edit_replaced' : 'x_post_edited');
    }
    if (!isReply) this.store.renameBatch(batch.id, id, post.id);
    for (const member of this.members(id)) {
      if (member.post.replyToId && versions.has(member.post.replyToId)) this.store.refreshPost(member.key, { ...member.post, replyToId: post.id }, member.reason);
    }
    if (sealed) {
      this.store.addPost(next, 'ready', batch.reason, now, id);
      for (const job of this.store.jobsForAggregate(id)) if (job.kind === 'publish' && ['succeeded', 'failed', 'running'].includes(job.state)) this.store.requeueJob(job.id, now);
      this.store.event('info', `X post ${previous.post.id} was edited (now ${post.id}) after it went out; bringing its copies up to date`, Store.postKey('x', post.id));
      return true;
    }
    this.store.addPost(next, unsupported ? 'unsupported' : batch.state === 'review' ? 'mirror_review' : 'collecting', unsupported || (isReply ? 'initial_self_thread' : 'root'), now, id);
    this.store.event('info', `X post ${previous.post.id} was edited (now ${post.id}) before it went out; the new version takes its place`, Store.postKey('x', post.id));
    this.noteMirror(id);
    this.store.refreshReviewNotice(id);
    if (unsupported) {
      if (batch.state === 'open' || heldFor) this.holdThread(id, this.holdReason(id) ?? unsupported);
      this.notifyHeldBatch(id, now);
    } else if (heldFor && !this.holdReason(id)) {
      const byHand = this.store.batchPosts(id).map(m => unsupportedReason(m.post, this.config.media.video)).some(r => r && !holdIsApprovable(r));
      if (!byHand) {
        this.store.updateBatch(id, 'open', 'collecting_initial_thread');
        for (const member of this.members(id)) this.store.updatePost(member.key, 'collecting', member.reason);
      } else {
        this.store.updateBatch(id, 'review', 'x_edit_publishable');
        this.store.event('error', `The edited version of held X post ${post.id} can be published now. If you have not posted it by hand, send /approve ${id} to publish it`, id);
      }
    }
    return true;
  }

  private ingestSource(post: SourcePost, now: string): void {
    const { platform } = post, name = PLATFORM_NAMES[platform] ?? platform;
    if (post.repost) { this.store.addPost(post, 'ignored', 'repost_or_non_public', now); return; }
    if (post.earlierVersions?.length) {
      if ([post.id, ...post.earlierVersions].some(id => this.store.mirrorMatchesXId(id))) {
        for (const id of post.earlierVersions) {
          const batchId = this.store.getPost('x', id)?.batchId;
          if (batchId && this.store.getBatch(batchId)?.state !== 'mirror') this.closeAsMirror(batchId);
        }
        this.store.addPost(post, 'ignored', 'manual_mirror_registered', now); return;
      }
      if (this.ingestEdited(post, now)) return;
    }
    if (post.visibility !== 'public') { this.store.addPost(post, 'ignored', 'repost_or_non_public', now); return; }
    const current = post.replyToId && platform === 'x' ? this.store.newerVersion(post.replyToId) : undefined;
    if (current) post = { ...post, replyToId: current.post.id };
    if (!post.relationKnown || post.replyToId === undefined) { this.parkWithoutBatch(post, 'reply_relationship_unknown', now); return; }
    if (platform === 'x' && this.store.mirrorMatchesXId(post.id)) { this.store.addPost(post, 'ignored', 'manual_mirror_registered', now); return; }
    if (post.replyToId === null) {
      const id = Store.postKey(platform, post.id);
      const unsupported = unsupportedReason(post, this.config.media.video);
      const cutoff = Date.parse(post.createdAt) + this.config.threadWindowSeconds * 1000;
      this.store.addBatch({
        id, platform, rootId: post.id, rootCreatedAt: post.createdAt,
        cutoffAt: new Date(cutoff).toISOString(),
        settleAt: new Date(Math.max(cutoff, Date.parse(now)) + this.config.settleSeconds * 1000).toISOString(),
        state: unsupported ? 'review' : 'open', reason: unsupported || 'collecting_initial_thread',
      });
      this.store.addPost(post, unsupported ? 'unsupported' : 'collecting', unsupported || 'root', now, id);
      this.noteMirror(id, now);
      if (unsupported) this.notifyHeldBatch(id, now);
      return;
    }
    if (!post.replyToAuthorId || post.replyToAuthorId.toLowerCase() !== post.authorId.toLowerCase()) {
      if (post.replyToAuthorId) this.store.addPost(post, 'ignored', 'reply_to_other', now);
      else this.parkWithoutBatch(post, 'parent_author_unknown', now);
      return;
    }
    const parent = this.store.getPost(platform, post.replyToId);
    const batch = parent?.batchId ? this.store.getBatch(parent.batchId) : undefined;
    if (!batch || !parent) {
      this.store.addPost(post, 'ignored', 'self_reply_outside_new_batch', now);
      if (!parent) this.store.event('warn', `${name} self-reply ${post.id} continues ${post.replyToId}, which was never collected; not synced${platform === 'x' ? ' (raise X_MAX_PAGES or scan more often)' : ''}`, Store.postKey(platform, post.id));
      return;
    }
    if (!['open', 'review'].includes(batch.state) || post.createdAt > batch.cutoffAt || post.createdAt < parent.post.createdAt) {
      this.store.addPost(post, 'ignored', 'skipped_late_self_reply', now);
      const late = Math.round((Date.parse(post.createdAt) - Date.parse(batch.cutoffAt)) / 1000);
      this.store.event('warn', late > 0
        ? `${name} self-reply ${post.id} came ${late}s after its thread window closed (THREAD_WINDOW_SECONDS=${this.config.threadWindowSeconds}); not synced, and the rest of the thread will be dropped too`
        : `${name} self-reply ${post.id} could not join batch ${batch.id} (state ${batch.state}); not synced`,
        Store.postKey(platform, post.id));
      return;
    }
    if (this.members(batch.id).at(-1)?.post.id !== post.replyToId) {
      this.store.addPost(post, 'mirror_review', 'branch_in_thread', now, batch.id);
      this.holdThread(batch.id, 'thread_is_not_linear');
      this.notifyHeldBatch(batch.id, now);
      return;
    }
    const unsupported = unsupportedReason(post, this.config.media.video);
    this.store.addPost(post, unsupported ? 'unsupported' : batch.state === 'review' ? 'mirror_review' : 'collecting', unsupported || 'initial_self_thread', now, batch.id);
    this.noteMirror(batch.id);
    if (unsupported) { this.holdThread(batch.id, this.holdReason(batch.id) ?? unsupported); this.notifyHeldBatch(batch.id, now); }
  }

  private holdThread(batchId: string, reason: string): void {
    for (const member of this.members(batchId)) if (member.classification === 'collecting') this.store.updatePost(member.key, 'mirror_review', member.reason);
    this.store.updateBatch(batchId, 'review', reason);
  }

  private members(batchId: string): StoredPost[] {
    return this.store.batchPosts(batchId).filter(member => member.classification !== 'deleted');
  }

  holdReason(batchId: string): string | undefined {
    const members = this.members(batchId);
    if (members.some(member => this.collectedBeforeMixedMedia(member))) return 'collected_before_mixed_media';
    const reasons = members.map(member => unsupportedReason(member.post, this.config.media.video)).filter(Boolean);
    return reasons.find(reason => !holdIsApprovable(reason)) ?? reasons[0];
  }

  /** Pre-mixed-media collector rows may carry a video poster alongside only one video; never auto-publish them. */
  private collectedBeforeMixedMedia(member: StoredPost): boolean {
    const since = this.store.setting<string | undefined>('mixed_media_since', undefined);
    const { platform, attachments } = member.post;
    return platform === 'x' && attachments.length > 1 && attachments.some(a => a.kind === 'video') && (!since || member.firstSeenAt < since);
  }

  private canNotifyOwner(): boolean {
    return this.config.mode === 'live'
      ? this.config.telegram.enabled && Boolean(this.config.telegram.token)
      : this.config.destinations.includes('telegram');
  }

  private notifyHeldBatch(batchId: string, now: string): void {
    if (!this.canNotifyOwner() || this.store.hasReviewNotice(batchId)) return;
    this.store.enqueue('ops', batchId, 'telegram', now);
  }

  /** `cycleStart` anchors freshness so a slow browser scan does not age out sources collected in the same cycle. */
  sealReady(now: string = new Date().toISOString(), cycleStart: string = now): number {
    if (this.store.setting('paused', false)) return 0;
    let count = 0;
    const hourAgo = new Date(Date.parse(now) - HOUR_MS).toISOString();
    let budget = this.config.sources.length > 1 ? MAX_SYNCED_PER_HOUR - this.store.syncedBatchesSince(hourAgo) : Infinity;
    for (const batch of this.store.openBatches()) {
      if (batch.settleAt > now) continue;
      if (budget <= 0) {
        if (this.store.setting<string>('sync_burst_alerted_at', '') < hourAgo) {
          this.store.setSetting('sync_burst_alerted_at', now);
          this.store.event('error', `More than ${MAX_SYNCED_PER_HOUR} threads were synced within an hour; the rest wait. If copies are being synced back and forth, pause publishing and check`);
        }
        break;
      }
      // Its own platform decides when the thread is closed; the others only have to be seen recently enough to recognise a copy made by hand.
      const sources = [...new Set([batch.platform as Destination, ...this.config.destinations.filter(d => d === 'bluesky' || d === 'sharkey'), ...this.config.sources])];
      const degradedStale: string[] = [];
      const blocker = sources.find(source => {
        const fresh = this.store.setting<string>(`fresh:${source}`, '');
        if (!fresh) return true;
        const stale = Date.parse(cycleStart) - Date.parse(fresh) > this.config.sourceFreshnessSeconds * 1000;
        if (source === batch.platform) return stale || fresh < batch.cutoffAt;
        if (!stale) return false;
        if (this.store.setting<number>(`collect_failures:${source}`, 0) >= DEGRADE_SEAL_FRESHNESS_AFTER_FAILURES) { degradedStale.push(source); return false; }
        return true;
      });
      if (blocker) {
        const alerted = `seal_stuck:${batch.id}`;
        if (Date.parse(now) - Date.parse(batch.settleAt) > SEAL_STUCK_ALERT_MS && !this.store.setting(alerted, false)) {
          this.store.setSetting(alerted, true);
          this.store.event('error', `${batch.id} is still unpublished ${Math.round((Date.parse(now) - Date.parse(batch.settleAt)) / 60_000)} min after it should have sealed: no fresh enough ${blocker} scan (last ${this.store.setting<string>(`fresh:${blocker}`, '') || 'never'}, SOURCE_FRESHNESS_SECONDS=${this.config.sourceFreshnessSeconds}). Send /approve ${batch.id} to publish it now`, batch.id);
        }
        continue;
      }
      const unconfirmed = this.store.setting<string[]>(`${batch.platform}:unconfirmed`, []);
      if (this.members(batch.id).some(member => unconfirmed.includes(member.key))) {
        if (Date.parse(now) - Date.parse(batch.settleAt) <= SEAL_STUCK_ALERT_MS) continue;
        this.store.transaction(() => {
          this.store.updateBatch(batch.id, 'review', 'x_post_unconfirmed');
          for (const member of this.members(batch.id)) this.store.updatePost(member.key, 'mirror_review', 'x_post_unconfirmed');
          this.store.event(this.store.hasReviewNotice(batch.id) ? 'error' : 'warn', `${PLATFORM_NAMES[batch.platform]} batch held: x_post_unconfirmed`, batch.id);
          this.notifyHeldBatch(batch.id, now);
        });
        continue;
      }
      if (degradedStale.length) this.store.event('warn', `Sealing ${batch.id} with stale downstream mirror data (${degradedStale.join(', ')} unreachable); manual-mirror detection may be incomplete`, batch.id);
      const posts = this.members(batch.id).map(p => p.post);
      const mirror = decideMirror(posts, this.store.mirrors(now, batch.platform), this.photoHashes);
      this.store.transaction(() => {
        if (mirror.state !== 'none') {
          this.store.updateBatch(batch.id, mirror.state === 'match' ? 'mirror' : 'review', mirror.reason);
          for (const post of posts) this.store.updatePost(Store.postKey(post.platform, post.id), mirror.state === 'match' ? 'manual_mirror' : 'mirror_review', mirror.reason);
          if (mirror.mirrorId) {
            this.store.matchMirror(mirror.mirrorId, batch.rootId, batch.platform);
            this.store.dropPendingMirror(batch.id);
          }
          this.store.event(mirror.state === 'review' && this.store.hasReviewNotice(batch.id) ? 'error' : 'warn', `${PLATFORM_NAMES[batch.platform]} batch held: ${mirror.reason}`, batch.id);
          if (mirror.state === 'review') this.notifyHeldBatch(batch.id, now);
        } else {
          this.store.updateBatch(batch.id, 'sealed', 'thread_closed');
          for (const post of posts) this.store.updatePost(Store.postKey(post.platform, post.id), 'ready', 'thread_closed');
          this.enqueueAll(batch, now);
          count++; budget--;
        }
      });
    }
    return count;
  }

  private enqueueAll(batch: Batch, now: string): void {
    const destinations = this.destinationsFor(batch);
    for (const destination of destinations) this.store.enqueue('publish', batch.id, destination, now);
    // X stays by hand unless the owner turned posting there on.
    if (batch.platform !== 'x' && !this.config.destinations.includes('x') && this.canNotifyOwner() && !this.store.nativeCopyPlatforms(batch.id).has('x')) this.store.enqueue('reminder', batch.id, 'telegram', now);
  }

  async comparePhotos(now: string = new Date().toISOString()): Promise<void> {
    if (this.store.setting('paused', false)) return;
    const wordless = this.store.openBatches().filter(b => b.settleAt <= now)
      .map(b => this.members(b.id).map(m => m.post))
      .filter(posts => !normalizeText(posts.map(p => p.text).join('')))
      .map(posts => posts.flatMap(p => p.attachments)).filter(m => m.length && m.every(i => i.kind === 'image'));
    if (!wordless.length) return;
    const candidates = this.store.mirrors(now).map(c => c.post.attachments).filter(m => m.length && m.every(i => i.kind === 'image'));
    if (!candidates.length) return;
    const wanted = new Map([...wordless, ...candidates].flat().map(item => [photoKey(item), item]));
    for (const key of this.photoHashes.keys()) if (!wanted.has(key)) this.photoHashes.delete(key);
    const unread = [...wanted].filter(([key]) => key && !this.photoHashes.has(key)).slice(0, MAX_PHOTOS_COMPARED);
    for (let i = 0; i < unread.length; i += 6) {
      await Promise.all(unread.slice(i, i + 6).map(async ([key, item]) => {
        try { this.photoHashes.set(key, await photoHash(await sourceBytes(item, this.config, this.transport, PHOTO_TIMEOUT_MS))); } catch { /* stays unknown */ }
      }));
    }
  }

  async dropVanished(snapshot: SourceSnapshot, now: string = new Date().toISOString()): Promise<number> {
    const shown = new Set(snapshot.posts.flatMap(post => [post.id, ...post.earlierVersions ?? []]));
    const { platform } = snapshot;
    const missing = this.store.collectingPosts(now, platform).filter(member => !shown.has(member.post.id));
    const answered = new Set<string>();
    const deleted = await this.recheck(missing.slice(0, 10), platform, this.newestLive(snapshot)?.id, now, answered, snapshot.posts);
    this.store.setSetting(`${platform}:unconfirmed`, missing.filter(member => !answered.has(member.key)).map(member => member.key));
    return deleted;
  }

  private newestLive(snapshot: SourceSnapshot): SourcePost | undefined {
    return snapshot.posts.filter(post => !post.repost).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
  }

  async retractDeleted(snapshot: SourceSnapshot, now: string = new Date().toISOString()): Promise<number> {
    const live = this.newestLive(snapshot), { platform } = snapshot;
    if (live && platform === 'x') this.store.setSetting('x:deletion_oracle', live.id);
    return this.recheck(this.store.postsToRecheck(now, 5, this.unanswered, platform), platform, live?.id, now);
  }

  /** Posts whose Telegram copy is about to become undeletable. */
  telegramDeadlines(now: string = new Date().toISOString()): StoredPost[] {
    return this.config.sources.flatMap(platform => this.store.telegramPostsToRecheck(now, platform));
  }

  async checkTelegramDeadlines(now: string = new Date().toISOString()): Promise<number> {
    if (this.store.setting<string>('telegram_deadline_retry_at', '') > now) return 0;
    if (!this.telegramDeadlines(now).length) return 0;
    let deleted = 0;
    for (const platform of this.config.sources) {
      deleted += await this.recheck(this.store.telegramPostsToRecheck(now, platform), platform, this.store.setting<string | undefined>('x:deletion_oracle', undefined), now);
    }
    if (this.telegramDeadlines(now).length) {
      this.store.setSetting('telegram_deadline_retry_at', new Date(Date.parse(now) + DEADLINE_RETRY_MS).toISOString());
    }
    return deleted;
  }

  private async recheck(due: StoredPost[], platform: Destination, oracleId: string | undefined, now: string, answered = new Set<string>(), incoming: SourcePost[] = []): Promise<number> {
    if (!due.length) return 0;
    // The APIs say outright that a post does not exist. X's pages do not, so a post known to be live has to read as live first.
    if (platform === 'x') {
      const liveState = oracleId && await this.postState(oracleId, platform);
      if (!liveState || liveState.state === 'gone') {
        this.store.event('warn', 'X deletion check skipped: X did not confirm a post that is live on the timeline');
        return 0;
      }
    }
    let deleted = 0;
    for (const member of due) {
      const result = await this.postState(member.post.id, platform);
      if (!result) { this.unanswered.set(member.key, Date.parse(now)); continue; }
      this.unanswered.delete(member.key);
      this.store.markChecked(member.key, now);
      const latest = result.state === 'edited' ? this.store.getPost('x', result.latestId) : undefined;
      if (result.state === 'edited') {
        const history = (post: SourcePost): string[] => [...new Set([...post.earlierVersions ?? [], member.post.id])];
        const arriving = incoming.find(post => post.id === result.latestId);
        if (arriving) { arriving.earlierVersions = history(arriving); answered.add(member.key); continue; }
        if (!latest) continue;
        if (this.store.transaction(() => this.relink(latest, { ...latest.post, earlierVersions: history(latest.post) }, now))) { answered.add(member.key); continue; }
      }
      answered.add(member.key);
      if (result.state === 'live') continue;
      const published = member.batchId && this.store.getBatch(member.batchId)?.state === 'sealed';
      const own = latest?.batchId && latest.batchId !== member.batchId ? this.store.getBatch(latest.batchId)?.state : undefined;
      if (result.state === 'edited' && published && (member.post.replyToId || own !== 'sealed')) {
        if (member.reason !== 'x_edit_not_synced' && own !== 'review') {
          this.store.updatePost(member.key, member.classification, 'x_edit_not_synced');
          this.store.event('error', `X post ${member.post.id} was edited (now ${result.latestId}) after it went out; its copies could not be replaced and still show the old text`, member.key);
        }
        continue;
      }
      // The new version may still be on its way (paused, retrying): until it is out, the old copy is the only one.
      const standing = this.store.deliveredCopies(member.post.id).map(copy => copy.destination);
      if (own === 'sealed' && this.store.jobsForAggregate(latest!.batchId!).some(job => job.kind === 'publish' && standing.includes(job.destination) && !['succeeded', 'cancelled'].includes(job.state))) continue;
      this.store.transaction(() => {
        const destinations = this.discard(member, result.state === 'edited' ? 'x_post_edited' : 'x_post_deleted', now);
        const what = result.state === 'edited' ? `was edited (now ${result.latestId})` : 'was deleted';
        this.store.event('info', `${PLATFORM_NAMES[platform]} post ${member.post.id} ${what}; removing its copies from ${destinations.join(', ') || 'nowhere (none delivered)'}`, member.key);
      });
      deleted++;
    }
    return deleted;
  }

  private discard(member: StoredPost, reason: 'x_post_edited' | 'x_post_deleted', now: string): Destination[] {
    this.store.updatePost(member.key, 'deleted', reason);
    const copies = [...member.post.earlierVersions ?? [], member.post.id].flatMap(id => this.store.deliveredCopies(id).map(copy => ({ id, destination: copy.destination })));
    for (const { id, destination } of copies) this.store.enqueue('retract', Store.postKey(member.post.platform, id), destination, now);
    if (member.batchId && this.store.batchPosts(member.batchId).every(post => post.classification === 'deleted')) {
      this.store.dropPendingMirror(member.batchId);
      for (const job of this.store.jobsForAggregate(member.batchId)) {
        if (job.kind === 'publish' && ['pending', 'failed', 'review'].includes(job.state)) this.store.updateJob(job.id, 'cancelled', 'x_post_deleted');
      }
      if (['open', 'review'].includes(this.store.getBatch(member.batchId)?.state ?? '')) this.store.updateBatch(member.batchId, 'ignored', 'x_post_deleted');
    }
    return [...new Set(copies.map(copy => copy.destination))];
  }

  schedule(input: ScheduleInput, now: string = new Date().toISOString()): string {
    if (input.submission !== undefined && !/^[\w-]{16,64}$/.test(input.submission)) throw new Error('submission must be 16 to 64 letters, digits, - or _');
    if (input.submission && this.store.getBatch(Store.postKey('local', input.submission))) return Store.postKey('local', input.submission);
    const due = new Date(input.dueAt).toISOString();
    if (due < now) throw new Error('Schedule must be in the future');
    const destinations = input.destinations === undefined ? this.config.destinations : [...new Set(input.destinations)];
    if (!Array.isArray(destinations) || !destinations.length || destinations.some(d => !this.config.destinations.includes(d))) {
      throw new Error(`destinations must be a non-empty subset of: ${this.config.destinations.join(', ')}`);
    }
    if (input.thread !== undefined && !Array.isArray(input.thread)) throw new Error('thread must be a list of posts');
    const contents = [{ text: input.text, attachments: input.attachments }, ...(input.thread ?? [])];
    if (contents.length > MAX_SCHEDULED_POSTS) throw new Error(`A scheduled thread holds at most ${MAX_SCHEDULED_POSTS} posts`);
    const posts: SourcePost[] = [];
    for (const [index, content] of contents.entries()) {
      const previous = posts.at(-1);
      const post = sourcePostSchema.parse({
        platform: 'local', id: (index === 0 && input.submission) || randomUUID(), authorId: 'owner', text: content?.text,
        createdAt: new Date(Date.parse(now) + index).toISOString(), replyToId: previous?.id ?? null, ...(previous ? { replyToAuthorId: 'owner' } : {}),
        relationKnown: true, visibility: 'public', attachments: content?.attachments || [], metadataComplete: true,
      }) as SourcePost;
      const unsupported = unsupportedReason(post, this.config.media.video);
      if (unsupported) throw new Error(unsupported);
      posts.push(post);
    }
    const root = posts[0]!;
    const id = Store.postKey('local', root.id);
    this.store.transaction(() => {
      if (input.replace !== undefined) this.replaceScheduled(input.replace);
      this.store.addBatch({ id, platform: 'local', rootId: root.id, rootCreatedAt: now, cutoffAt: now, settleAt: due, state: 'sealed', reason: 'scheduled_no_x_url_yet' });
      for (const post of posts) this.store.addPost(post, 'ready', 'local_scheduled', now, id);
      this.store.addMirror({ ...root, text: posts.map(p => p.text).join('\n'), attachments: posts.flatMap(p => p.attachments) }, due);
      for (const destination of destinations) this.store.enqueue('publish', id, destination, now, due);
      if (this.canNotifyOwner() && !this.config.destinations.includes('x')) this.store.enqueue('reminder', id, 'telegram', now, due);
    });
    return id;
  }

  private replaceScheduled(id: string): void {
    const batch = typeof id === 'string' ? this.store.getBatch(id) : undefined;
    if (!batch || batch.platform !== 'local' || batch.state !== 'sealed') throw new Error('Only a scheduled post that has not gone out can be edited');
    const jobs = this.store.jobsForAggregate(id);
    if (this.hasInFlightDelivery(jobs) || !jobs.some(job => job.kind === 'publish' && job.state === 'pending')) throw new Error('This scheduled post has already started going out and can no longer be edited');
    this.callOff(batch, 'ignored', 'schedule_replaced');
    this.store.closeReminders(batch.id);
  }

  private callOff(batch: Batch, state: 'mirror' | 'ignored', reason: string): void {
    this.store.updateBatch(batch.id, state, reason);
    for (const member of this.members(batch.id)) {
      this.store.updatePost(member.key, state === 'mirror' ? 'manual_mirror' : 'ignored', reason);
      if (batch.platform === 'local') this.store.dropPendingMirror(member.key);
    }
    for (const job of this.store.jobsForAggregate(batch.id)) if (['pending', 'failed', 'review'].includes(job.state)) this.store.updateJob(job.id, 'cancelled', reason);
  }

  setPaused(paused: boolean): void {
    if (typeof paused !== 'boolean') throw new Error('paused must be true or false');
    if (this.store.setting('paused', false) === paused) return;
    this.store.setSetting('paused', paused);
    this.store.event('info', paused ? 'Owner paused publishing' : 'Owner resumed publishing');
  }

  private withdraw(batch: Batch, now: string): void {
    const members = this.store.batchPosts(batch.id).filter(m => m.classification !== 'deleted' || m.reason === 'x_edit_replaced');
    const destinations = new Map(members.map(m => [m, [...new Set(this.store.deliveredCopies(m.post.id).map(c => c.destination))]]));
    const jobs = this.store.jobsForAggregate(batch.id).filter(j => j.kind !== 'retract');
    if (![...destinations.values()].flat().length && !jobs.some(j => j.kind === 'publish' && j.state === 'running')) throw new Error('Nothing of this batch is published, so there is nothing to withdraw');
    this.store.transaction(() => {
      this.store.updateBatch(batch.id, 'ignored', 'owner_retracted');
      for (const [member, list] of destinations) {
        this.store.updatePost(member.key, 'deleted', 'owner_retracted');
        for (const destination of list) this.store.enqueue('retract', member.key, destination, now);
      }
      for (const job of jobs) if (['pending', 'failed', 'review'].includes(job.state)) this.store.updateJob(job.id, 'cancelled', 'owner_retracted');
      this.store.closeReminders(batch.id);
      this.store.event('info', `Owner withdrew ${batch.id} from ${[...new Set([...destinations.values()].flat())].join(', ') || 'a delivery in progress'}`, batch.id);
    });
  }

  private closeAsMirror(batchId: string): void {
    this.store.updateBatch(batchId, 'mirror', 'manual_mirror_registered');
    for (const member of this.store.batchPosts(batchId)) this.store.updatePost(member.key, 'manual_mirror', 'manual_mirror_registered');
    for (const job of this.store.jobsForAggregate(batchId)) if (['pending', 'failed', 'review'].includes(job.state)) this.store.updateJob(job.id, 'cancelled', 'manual_mirror_registered');
  }

  private hasInFlightDelivery(jobs: ReturnType<Store['jobsForAggregate']>): boolean {
    return jobs.some(job => job.kind === 'publish' && (['running', 'succeeded', 'unknown'].includes(job.state) || this.store.hasDeliveryEvidence(job.id)));
  }

  registerManualMirror(aggregateId: string, xId: string, now: string = new Date().toISOString()): { alreadyDelivered: boolean } {
    if (!/^[1-9]\d{0,24}$/.test(xId)) throw new Error('Invalid X post ID');
    const source = this.store.postByKey(aggregateId);
    if (!source || source.post.platform === 'x') throw new Error('Native reminder source not found');
    const existing = this.store.newerVersion(xId) ?? this.store.getPost('x', xId);
    if (existing && existing.post.replyToId !== null) throw new Error('Please register the X thread root, not a reply');
    const batchId = existing?.batchId ?? `x:${xId}`;
    const alreadyDelivered = this.hasInFlightDelivery(this.store.jobsForAggregate(batchId));
    const toX = this.store.jobsForAggregate(aggregateId).filter(job => job.kind === 'publish' && job.destination === 'x' && ['pending', 'failed', 'review'].includes(job.state));
    this.store.transaction(() => {
      for (const job of toX) this.store.updateJob(job.id, 'cancelled', 'manual_mirror_registered');
      this.store.addMirror(source.post, now);
      this.store.matchMirror(`mirror:${aggregateId}`, xId);
      this.closeAsMirror(batchId);
      if (existing) this.store.updatePost(existing.key, 'manual_mirror', 'manual_mirror_registered');
      this.store.event(alreadyDelivered ? 'error' : 'info', alreadyDelivered
        ? 'Manual mirror registered after delivery started; inspect remote posts, no automatic deletion was attempted'
        : 'Manual X mirror registered; pending echo deliveries cancelled', aggregateId);
    });
    return { alreadyDelivered };
  }

  telegramDeletionLinks(job: Job): string[] {
    if (job.kind !== 'retract' || job.destination !== 'telegram') return [];
    return [...new Set(this.store.deliveredCopies(sourceId(job), 'telegram').flatMap(copy => telegramMessageLinks(copy.ref)))];
  }

  action(action: 'skip' | 'mirror' | 'approve' | 'retry' | 'reconcile' | 'cancel' | 'deleted' | 'retract', id: string, now: string = new Date().toISOString()): void {
    if (!['skip', 'mirror', 'approve', 'retry', 'reconcile', 'cancel', 'deleted', 'retract'].includes(action)) throw new Error('action must be one of skip|mirror|approve|retry|reconcile|cancel|deleted|retract');
    if (typeof id !== 'string' || !/^[A-Za-z0-9:_./%-]{1,512}$/.test(id)) throw new Error('id must be a plain identifier');
    if (['deleted', 'retry', 'cancel', 'reconcile'].includes(action)) {
      const job = this.store.getJob(id);
      if (action === 'deleted') {
        if (!job || job.kind !== 'retract' || job.destination !== 'telegram' || !['failed', 'review', 'unknown'].includes(job.state)) throw new Error('Only failed Telegram deletions can be confirmed as manually deleted');
        this.store.transaction(() => {
          for (const copy of this.store.deliveredCopies(sourceId(job), 'telegram')) this.store.retractStep(copy.jobId, copy.key);
          this.store.updateJob(id, 'succeeded', 'owner_manually_deleted');
          this.store.event('info', 'Owner confirmed the Telegram copies were manually deleted', id);
        });
      } else if (action === 'retry') {
        const interruptedDeletion = job?.kind === 'retract' && job.destination === 'telegram' && job.state === 'unknown';
        if (!job || (!['failed', 'review'].includes(job.state) && !interruptedDeletion)) throw new Error('Only failed/review jobs or interrupted Telegram deletions can retry; unknown deliveries require reconciliation');
        this.assertStillPublishing(job);
        this.store.requeueJob(id, now);
      } else if (action === 'cancel') {
        if (!job || !['failed', 'review', 'unknown'].includes(job.state)) throw new Error('Only failed/review/unknown jobs can be cancelled');
        this.store.updateJob(id, 'cancelled', job.error);
        this.store.event('info', 'Owner cancelled a job; it will not be sent or retried', id);
      } else {
        if (!job || job.state !== 'unknown') throw new Error('Only unknown deliveries can be reconciled; use retry for failed jobs');
        this.assertStillPublishing(job);
        this.store.transaction(() => {
          this.store.discardStartedSteps(id);
          this.store.requeueJob(id, now);
          this.store.event('warn', 'Owner reconciled an unknown delivery; unconfirmed parts will be re-sent', id);
        });
      }
      return;
    }
    const batch = this.store.getBatch(id);
    if (!batch) throw new Error('Batch not found');
    if (action === 'retract') { this.withdraw(batch, now); return; }
    if (this.hasInFlightDelivery(this.store.jobsForAggregate(id))) throw new Error('Already delivered/in-flight batch cannot be rewritten; inspect remote posts first');
    if (action === 'approve') {
      if (!['open', 'review', 'sealed'].includes(batch.state)) throw new Error('Only open/review/sealed batches can be approved');
      const members = this.members(id);
      if (members.map(m => unsupportedReason(m.post, this.config.media.video)).some(r => r && !holdIsApprovable(r))) throw new Error('Unsupported/private/incomplete content cannot be force-published');
      if (members.some(m => !m.post.relationKnown)) throw new Error('Unknown reply relationship cannot be force-published');
      if (members.some(m => this.collectedBeforeMixedMedia(m))) throw new Error('This post was collected before mixed media was supported and its media list may be wrong; post it manually, then skip it');
      this.store.transaction(() => {
        this.store.updateBatch(id, 'sealed', 'owner_confirmed_new_content');
        for (const member of members) this.store.updatePost(member.key, 'ready', 'owner_confirmed_new_content');
        this.enqueueAll(batch, now);
      });
    } else {
      this.store.transaction(() => this.callOff(batch, action === 'mirror' ? 'mirror' : 'ignored', 'owner_override'));
    }
    this.store.event('info', `Owner action: ${action}`, id);
  }

  private assertStillPublishing(job: Job): void {
    if (job.kind === 'publish' && this.store.getBatch(job.aggregateId)?.state !== 'sealed') throw new Error('This batch is no longer being published; cancel the job instead');
  }

  backfillCandidates(limit = 200): Array<{ id: string; rootCreatedAt: string; text: string; url?: string; count: number; missing: Destination[] }> {
    const output = [];
    for (const batch of this.store.deliveredBatches()) {
      const missing = this.destinationsFor(batch).filter(d => !batch.destinations.includes(d));
      if (!missing.length) continue;
      const posts = this.members(batch.id).map(m => m.post);
      output.push({ id: batch.id, rootCreatedAt: batch.rootCreatedAt, text: posts[0]?.text ?? '', url: posts[0]?.url, count: posts.length, missing });
      if (output.length >= limit) break;
    }
    return output;
  }

  backfill(batchId: string, destinations: Destination[] | undefined, now: string = new Date().toISOString()): Destination[] {
    if (typeof batchId !== 'string' || !/^[a-z]+:/.test(batchId) || batchId.startsWith('local:')) throw new Error('id must be the batch id of a synced post');
    const candidate = this.store.deliveredBatches(batchId)[0];
    if (!candidate) throw new Error('Only posts already synced to another platform can be backfilled');
    const missing = this.destinationsFor(candidate).filter(d => !candidate.destinations.includes(d));
    const wanted = destinations === undefined ? missing : destinations;
    if (!Array.isArray(wanted) || !wanted.length || wanted.some(d => !missing.includes(d))) {
      throw new Error(`destinations must be a non-empty subset of the platforms this post never reached: ${missing.join(', ') || '(none)'}`);
    }
    const hold = this.holdReason(batchId);
    if (hold && !holdIsApprovable(hold)) throw new Error(`This post can no longer be published: ${hold}`);
    const queued = [...new Set(wanted)];
    this.store.transaction(() => {
      for (const destination of queued) this.store.enqueue('publish', batchId, destination, now);
      this.store.event('info', `Owner backfilled ${batchId} to ${queued.join(', ')}`, batchId);
    });
    return queued;
  }

  /** Posts on other platforms that one on `platform` could be a copy of. */
  mirrorCandidates(now: string = new Date().toISOString(), platform: SourcePlatform = 'x'): Array<{ id: string; platform: SourcePost['platform']; postId: string; text: string; createdAt: string }> {
    return this.store.mirrors(now, platform).filter(c => !c.expired)
      .map(c => ({ id: c.id, platform: c.post.platform, postId: c.post.id, text: c.post.text, createdAt: c.post.createdAt }));
  }

  jobSummary(job: Job): { text: string; url?: string } {
    const post = ['publish', 'ops'].includes(job.kind) ? (this.members(job.aggregateId)[0] ?? this.store.batchPosts(job.aggregateId)[0])?.post : this.store.postByKey(job.aggregateId)?.post;
    return { text: post ? Array.from(cleanXLinks(post.text)).slice(0, 120).join('') : '', url: post?.url };
  }

  confirmReviewMirror(batchId: string, replyText: string, now: string = new Date().toISOString()): { matched: number } {
    const batch = this.store.getBatch(batchId);
    if (!batch || batch.platform === 'local') throw new Error('Review batch not found');
    if (!['review', 'open'].includes(batch.state)) throw new Error('This batch is no longer awaiting a decision');
    const codes = [...new Set((replyText.match(/mirror:[^\s]+/gu) ?? []).map(c => c.replace(/[).,!?;、，。]+$/u, '')))]
      .filter(code => this.store.getMirror(code, now));
    if (!codes.length) return { matched: 0 };
    this.store.transaction(() => {
      for (const code of codes) this.store.matchMirror(code, batch.rootId, batch.platform);
      this.store.dropPendingMirror(batchId);
      this.closeAsMirror(batchId);
      this.store.event('info', `${PLATFORM_NAMES[batch.platform]} batch confirmed as manual mirror of ${codes.length} downstream post(s); reverse sync blocked`, batchId);
    });
    return { matched: codes.length };
  }

  reviewNoticeText(batch: Batch, now: string = new Date().toISOString()): string {
    const posts = this.members(batch.id).map(p => p.post);
    const root = posts[0];
    const url = root && this.originalUrl(root), name = PLATFORM_NAMES[batch.platform] ?? batch.platform;
    const excerpt = root ? Array.from(cleanXLinks(root.text)).slice(0, 100).join('') : '';
    const hold = this.holdReason(batch.id);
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
    const candidates = this.mirrorCandidates(now, batch.platform);
    lines.push(candidates.length
      ? `• 按「這是我手動鏡像的」＝這則是你從其他平台手動搬來的；接著點選對應的下游貼文（目前有 ${candidates.length} 則候選），即可阻止反向同步。`
      : '• 按「這是我手動鏡像的」＝這則是你從其他平台手動搬來的，直接登記並阻止反向同步。');
    return lines.filter((line, index) => line !== '' || lines[index - 1] !== '').join('\n');
  }

  reviewNoticeButtons(batchId: string): InlineButton[] {
    const hold = this.holdReason(batchId);
    return [
      ...(!hold || holdIsApprovable(hold) ? [{ text: hold ? '✅ 仍要發送到其他平台' : '✅ 發送到其他平台', data: 'rev:a' }] : []),
      { text: '🚫 略過', data: 'rev:s' },
      { text: '🪞 這是我手動鏡像的', data: 'rev:m' },
    ];
  }

  private prepare(attachment: Attachment): Promise<PreparedMedia> {
    if (attachment.kind !== 'video') return prepareImage(attachment, this.config, this.transport);
    return prepareVideo(attachment, { dataDir: this.config.dataDir, maxDownloadBytes: this.config.maxDownloadBytes, ffmpegPath: this.config.media.ffmpegPath, ffprobePath: this.config.media.ffprobePath }, this.transport);
  }

  private async prepareAll(attachments: Attachment[]): Promise<PreparedMedia[]> {
    // Images download/resize in parallel; videos transcode sequentially to avoid stacking ffmpeg runs.
    const results = new Array<PreparedMedia>(attachments.length);
    const settled = await Promise.allSettled(attachments.map(async (a, i) => { if (a.kind !== 'video') results[i] = await this.prepare(a); }));
    // The first failure in post order decides between retrying and review, not whichever download failed fastest.
    const failed = settled.find(r => r.status === 'rejected');
    if (failed) throw failed.reason;
    for (const [i, a] of attachments.entries()) if (a.kind === 'video') results[i] = await this.prepare(a);
    return results;
  }

  /** The copy of one of the owner's own posts, in its current version and wherever it sits in a thread. */
  private ownCopy(postId: string, destination: Destination): RemoteRef | undefined {
    const own = this.store.newerVersion(postId) ?? this.store.getPost('x', postId);
    if (!own?.batchId) return undefined;
    // Argon puts a whole thread into one 說說, filed under its first post.
    const filedUnder = destination === 'argon' ? this.members(own.batchId)[0]?.post.id : own.post.id;
    return filedUnder && this.store.deliveredStep(own.batchId, destination, `${stepPrefix(filedUnder)}:0`) || undefined;
  }

  private async quoteDrawer(post: SourcePost, copyUrl?: string): Promise<PartSection['quote']> {
    const id = post.quoteUrl?.match(/\/status\/(\d+)/)?.[1];
    if (!id) return undefined;
    const own = this.store.newerVersion(id) ?? this.store.getPost('x', id);
    if (own?.classification === 'deleted') return undefined;
    const quoted = post.quoted ?? (own?.post.visibility === 'public' && !own.post.repost ? { ...own.post, author: own.post.authorId } : undefined);
    if (!quoted) return undefined;
    const media: PreparedMedia[] = [];
    let missing = false;
    for (const attachment of quoted.attachments) {
      if (attachment.kind === 'video' && (!this.config.media.video || (attachment.durationSeconds ?? 0) > MAX_VIDEO_SECONDS)) { missing = true; continue; }
      try { media.push(await this.prepare(attachment)); } catch { missing = true; }
    }
    if (!quoted.text.trim() && !media.length) return undefined;
    const warning = contentWarning(quoted);
    return {
      summary: `引用 ${quoted.author} 的推文${warning ? `（CW: ${warning}）` : ''}`, text: quoted.text, media,
      link: { label: `${copyUrl ? '原說說' : 'X 原文'}${missing ? QUOTE_MEDIA_MISSING : ''}`, url: copyUrl ?? fixupUrl(post.quoteUrl!) ?? post.quoteUrl! },
    };
  }

  async parts(job: Job, now: string = new Date().toISOString()): Promise<PublishPart[]> {
    if (job.kind === 'ops') {
      const batch = this.store.getBatch(job.aggregateId);
      if (!batch) throw new Error('Job source not found');
      return [{ key: 'notice', sourcePostId: batch.rootId, text: this.reviewNoticeText(batch), media: [], buttons: this.reviewNoticeButtons(batch.id) }];
    }
    const batch = this.store.getBatch(job.aggregateId);
    const members = job.kind === 'publish' || batch ? this.members(job.aggregateId).map(p => p.post) : [this.store.postByKey(job.aggregateId)?.post].filter((p): p is SourcePost => Boolean(p));
    if (!members.length) throw new Error('Job source not found');
    const format = FORMATS[job.destination];
    const written = job.kind === 'publish' ? await this.mentionPlan(job, members) : undefined;
    const lateMs = (this.config.threadWindowSeconds + this.config.settleSeconds + 3600) * 1000;
    const bodies: PostBody[] = [];
    for (const [postIndex, post] of members.entries()) {
      const unsupported = unsupportedReason(post, this.config.media.video);
      if (unsupported && !holdIsApprovable(unsupported)) throw new Error(unsupported);
      const poll = post.platform === 'x' ? post.pollData : undefined;
      if (poll && format.nativePolls) {
        if (post.attachments.length) throw new Error('A native X poll cannot be combined with media');
        if (job.destination === 'telegram' && isSensitiveContent(post)) throw new Error('Telegram cannot hide native poll questions/options with a spoiler; sensitive polls require review');
      }
      const media = await this.prepareAll(post.attachments);
      const base = written?.[post.id] ?? { text: this.plainText(post, job.destination), mentions: [] };
      const body: PostBody = {
        post, media, key: stepPrefix(post.id), text: base.text, written: base.text, mentions: base.mentions, links: [], sourceUrl: this.originalUrl(post),
        ...(post.platform !== 'local' && Date.parse(now) - Date.parse(post.createdAt) > lateMs ? { backdate: post.createdAt } : {}),
      };
      const addLink = (label: string, url: string): void => {
        if (body.text) body.text += '\n\n';
        const shown = format.link(label, url);
        if (shown.linked) body.links.push({ start: body.text.length, end: body.text.length + shown.text.length, url });
        body.text += shown.text;
      };
      const quotedId = post.platform === 'x' ? post.quoteUrl?.match(/\/status\/(\d+)/)?.[1] : undefined;
      if (quotedId && (job.destination !== 'telegram' || postIndex === 0)) body.quoted = this.ownCopy(quotedId, job.destination);
      if (job.destination === 'argon' && post.platform === 'x') body.drawer = await this.quoteDrawer(post, body.quoted?.url);
      if (!body.drawer && post.quoteUrl && !body.quoted) {
        const author = post.quoteUrl.match(/^https?:\/\/[^/]+\/(\w{1,15})\/status\//)?.[1];
        const tweet = fixupUrl(post.quoteUrl);
        addLink(post.platform !== 'x' ? '引用貼文' : author && author !== 'i' ? `引用 ${author} 的推文` : '引用推文',
          !tweet ? post.quoteUrl : job.destination === 'telegram' ? articleUrl(tweet) : tweet);
      } else if (!body.drawer && body.quoted?.url && job.destination === 'argon') addLink('引用說說', body.quoted.url);
      if (poll) body.text += `${body.text ? '\n\n' : ''}${pollText(poll, post, job.destination)}`;
      bodies.push(body);
    }
    const output = format.layout(bodies, this.config);
    if (job.kind === 'reminder') output.unshift(this.reminderNotice(members));
    if (format.nativePolls) {
      for (const part of output) {
        if (!part.poll) continue;
        const prior = this.store.getStep(job.id, part.key);
        if (prior?.state === 'started' || (prior?.state === 'succeeded' && prior.result)) continue;
        nativePollPayload(part.poll, job.destination as 'sharkey' | 'telegram', Date.parse(now));
      }
    }
    return output;
  }

  private reminderNotice(members: SourcePost[]): PublishPart {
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

  private originalUrl(post: SourcePost): string | undefined {
    return post.platform === 'x' ? fixupUrl(post.url || `https://x.com/${post.authorId}/status/${post.id}`) : post.platform === 'local' ? undefined : post.url;
  }

  private plainText(post: SourcePost, destination: Destination): string {
    return cleanXLinks(post.platform === 'sharkey' && destination !== 'sharkey' ? plainMfm(post.text) : post.text);
  }

  /** Mentions as each post goes out with them. Saved with the job, so a retry says the same as the parts already sent. */
  private async mentionPlan(job: Job, members: SourcePost[]): Promise<Record<string, MentionText> | undefined> {
    const planKey = `mention-plan:${job.id}`;
    const savedPlan = this.store.setting<MentionText[] | Record<string, MentionText> | undefined>(planKey, undefined);
    // 5a0505b stored positional arrays; only reuse them when no member was deleted since.
    let bodies: Record<string, MentionText> | undefined = Array.isArray(savedPlan)
      ? (savedPlan.length === members.length ? Object.fromEntries(members.map((p, i) => [p.id, savedPlan[i]!])) : undefined)
      : savedPlan;
    const unplanned = members.filter(p => !bodies?.[p.id] && !this.store.hasDeliveryEvidence(job.id, p.id));
    if (unplanned.some(p => p.mentions?.length || (!['x', 'local'].includes(p.platform) && p.text.includes('@')))) {
      const mappings = this.store.mentionMappings(), host = new URL(this.config.sharkey.baseUrl).hostname;
      const rendered = unplanned.map(p => p.platform === 'x' ? renderXMentions(p, job.destination, mappings)
        : renderNativeMentions(p, this.plainText(p, job.destination), job.destination, mappings, host));
      if (job.destination === 'bluesky' && this.config.mode === 'live') await resolveBlueskyMentions(rendered, this.config.bluesky.publicUrl, this.transport);
      bodies = { ...bodies, ...Object.fromEntries(unplanned.map((p, i) => [p.id, rendered[i]!])) };
      this.store.setSetting(planKey, bodies);
    }
    return bodies;
  }
}

export class Worker {
  private stopping = false;
  private active?: Promise<number>;
  /** The current time on the clock `run` was given: a run can last minutes, and a wait counts from the answer that asked for it. */
  private clock: () => string = () => new Date().toISOString();
  constructor(readonly engine: Engine, readonly publishers: Map<Destination, Publisher>) {}
  async stop(): Promise<void> { this.stopping = true; await this.active; }
  run(now: string = new Date().toISOString()): Promise<number> {
    if (this.stopping) return Promise.resolve(0);
    if (this.active) return this.active;
    const began = Date.now();
    this.clock = () => new Date(Date.parse(now) + Date.now() - began).toISOString();
    this.active = this.deliver(now).finally(() => { this.active = undefined; });
    return this.active;
  }

  private async deliver(now: string): Promise<number> {
    const { store } = this.engine;
    let count = 0;
    for (const { id } of store.dueJobs(now, store.setting('paused', false))) {
      if (this.stopping) break;
      const job = store.getJob(id)!;
      if (job.state !== 'pending') continue;
      if (['publish', 'reminder'].includes(job.kind) && store.setting('paused', false)) continue;
      if (job.kind === 'publish' && this.engine.config.mode === 'live' && store.hasPreviewReceipt(job.id)) {
        store.updateJob(job.id, 'review', 'Preview receipts cannot be used for live replies; use a separate live DATA_DIR');
        continue;
      }
      const publisher = this.publishers.get(job.destination);
      if (!publisher) {
        store.updateJob(job.id, 'failed', `No ${job.destination} publisher is configured for this destination`);
        store.event('error', `No publisher configured for ${job.destination}`, job.id);
        continue;
      }
      if (job.kind === 'retract') { if (store.claimJob(job.id) && await this.retract(job, publisher, now)) count++; continue; }
      if (this.calledOff(job)) { store.updateJob(job.id, 'cancelled', CALLED_OFF); continue; }
      if (job.kind === 'ops' && !['open', 'review'].includes(store.getBatch(job.aggregateId)?.state ?? '')) { store.updateJob(job.id, 'cancelled', 'already_decided'); continue; }
      if (job.destination === 'x' && this.holdForXLimit(job, now)) continue;
      if (!store.claimJob(job.id)) continue;
      let activeKey: string | undefined;
      const requeued = (): boolean => store.getJob(job.id)?.state !== 'running';
      try {
        let parts = await this.engine.parts(job, now);
        if (job.kind === 'publish' && this.takeEditsIn(job, publisher, parts)) parts = await this.engine.parts(job, now);
        if (job.kind === 'publish' && !requeued() && !await this.remove(job, publisher, store.staleCopies(job.id), 'a post edited on X', now)) continue;
        let root: RemoteRef | undefined, parent: RemoteRef | undefined;
        let interrupted = false, updated = 0, sent = 0;
        for (const part of parts) {
          if (requeued()) { interrupted = true; break; }
          if (this.stopping) { store.updateJob(job.id, 'pending', undefined, now); interrupted = true; break; }
          if (this.calledOff(job)) { store.updateJob(job.id, 'cancelled', CALLED_OFF); interrupted = true; break; }
          if (['publish', 'reminder'].includes(job.kind) && store.setting('paused', false)) { store.requeueJob(job.id, now); interrupted = true; break; }
          if (job.kind === 'reminder') {
            const notice = store.getStep(job.id, 'notice')?.result;
            if (notice?.chatId && notice.messageIds?.[0] && store.getReminder(notice.messageIds[0], notice.chatId)?.state === 'declined') {
              store.updateJob(job.id, 'cancelled', 'Owner declined X reminder'); interrupted = true; break;
            }
          }
          activeKey = part.key;
          const prior = store.getStep(job.id, part.key);
          if (prior?.state === 'succeeded' && prior.result) {
            if (part.key === 'notice' && prior.result.chatId && prior.result.messageIds?.[0]) {
              if (job.kind === 'ops') store.armReviewNotice(job.aggregateId, prior.result.chatId, prior.result.messageIds[0], now);
              else store.armReminder(prior.result.messageIds[0], prior.result.chatId, job.aggregateId, `mirror:${job.aggregateId}`, now);
            } else { parent = prior.result; root ??= prior.result; }
            continue;
          }
          const content = { text: part.text, sourcePostId: part.sourcePostId, mediaHashes: part.media.map(m => m.sha256), ...(part.covers ? { covers: part.covers } : {}), ...(part.poll ? { poll: part.poll } : {}) };
          if (prior?.state === 'editing' && prior.result) {
            const before = prior.result;
            const ref = await this.attempt(job, 'edit a copy of a post edited on X', () => publisher.edit!(before, part));
            if (!ref) { interrupted = true; break; }
            store.finishEdit(job.id, part.key, content, ref);
            parent = ref; root ??= ref; updated++;
            continue;
          }
          if (prior?.state === 'started') throw Object.assign(new Error('Uncertain previous remote delivery; reconciliation required'), { uncertain: true });
          // Deleted on X while the parts before it were going out.
          if (job.kind === 'publish' && store.getPost(store.getBatch(job.aggregateId)?.platform ?? 'x', part.sourcePostId)?.classification === 'deleted') continue;
          store.beginStep(job.id, part.key, content, now);
          sent++;
          const again = store.timesSuperseded(job.id, part.key);
          const ref = await publisher.publish(part, {
            root: part.key === 'notice' ? undefined : root, parent: part.key === 'notice' ? undefined : parent,
            audience: job.kind === 'reminder' || job.kind === 'ops' ? 'private' : 'public',
            idempotencyKey: `${job.id}:${part.key}${again ? `:${again}` : ''}`,
          });
          store.transaction(() => {
            store.finishStep(job.id, part.key, ref);
            if (job.kind === 'publish' && part.key !== 'notice') {
              const source = store.getPost(store.getBatch(job.aggregateId)?.platform ?? 'x', part.sourcePostId);
              if (source?.classification === 'deleted' && source.reason !== 'x_edit_replaced') store.enqueue('retract', source.key, job.destination, now);
            }
            if (part.key === 'notice' && ref.chatId && ref.messageIds?.[0]) {
              if (job.kind === 'ops') store.armReviewNotice(job.aggregateId, ref.chatId, ref.messageIds[0], now);
              else if (job.kind === 'reminder') {
                store.armReminder(ref.messageIds[0], ref.chatId, job.aggregateId, `mirror:${job.aggregateId}`, now);
                if (this.calledOff(job)) store.closeReminders(job.aggregateId);
              }
            }
          });
          if (part.key !== 'notice') { parent = ref; root ??= ref; }
        }
        if (interrupted || requeued()) continue;
        store.updateJob(job.id, 'succeeded');
        store.event('info', updated && !sent ? `${job.destination}: updated ${updated} parts to the edited version` : `${job.destination}: delivered ${parts.length} parts`, job.id);
        count++;
      } catch (error) {
        const value = error as { status?: number; retryAfter?: number; uncertain?: boolean };
        this.noteXRefusal(error);
        const message = safeError(error);
        let retrying = false;
        if (value.uncertain || (activeKey && value.uncertain !== false && !value.status)) {
          store.updateJob(job.id, 'unknown', message);
        } else {
          if (activeKey) store.rejectStep(job.id, activeKey);
          if (requeued()) { this.holdOff(job, value.retryAfter); continue; }
          if (this.calledOff(job)) { store.updateJob(job.id, 'cancelled', CALLED_OFF); continue; }
          retrying = isTransient(error) && job.attempts + 1 < this.engine.config.maxAttempts;
          if (retrying) store.updateJob(job.id, 'pending', message, retryDue(job.attempts, value.retryAfter, this.clock()));
          else store.updateJob(job.id, activeKey ? 'failed' : 'review', message);
        }
        store.event(retrying ? 'warn' : 'error', `${job.destination}: ${message}${retrying ? ' (will retry)' : ''}`, job.id);
      }
    }
    return count;
  }

  /** Posting to X is automation X does not allow, so it stays rare: past the daily limit, or once X has objected, posts wait. */
  private holdForXLimit(job: Job, now: string): boolean {
    const { store, config } = this.engine, limit = config.x.publishDailyLimit;
    const refusedUntil = store.setting('x:refused_until', '');
    if (refusedUntil > now) { store.updateJob(job.id, 'pending', 'x_refused', refusedUntil); return true; }
    if (store.deliveriesSince('x', new Date(Date.parse(now) - 24 * HOUR_MS).toISOString()) < limit) return false;
    if (job.error !== 'x_daily_limit') store.event('error', `X: ${limit} posts went out within a day (X_PUBLISH_DAILY_LIMIT); the rest wait`, job.id);
    store.updateJob(job.id, 'pending', 'x_daily_limit', new Date(Date.parse(now) + HOUR_MS).toISOString());
    return true;
  }

  private noteXRefusal(error: unknown): void {
    const { code, retryAfter } = error as { code?: string; retryAfter?: number };
    if (code !== 'X_REFUSED') return;
    const until = new Date(Date.parse(this.clock()) + (retryAfter ?? 0) * 1000).toISOString();
    this.engine.store.setSetting('x:refused_until', until);
    this.engine.store.event('error', `X refused an automatic post; nothing else is posted to X until ${until}`);
  }

  private calledOff(job: Job): boolean {
    const batch = this.engine.store.getBatch(job.aggregateId);
    return job.kind === 'publish' ? batch?.state !== 'sealed' : job.kind === 'reminder' && batch !== undefined && batch.state !== 'sealed';
  }

  private async retract(job: Job, publisher: Publisher, now: string): Promise<boolean> {
    const { store } = this.engine;
    const what = store.postByKey(job.aggregateId)?.reason === 'owner_retracted' ? 'a post you withdrew' : `a post deleted on ${PLATFORM_NAMES[store.postByKey(job.aggregateId)?.post.platform ?? 'x']}`;
    if (!await this.remove(job, publisher, store.deliveredCopies(sourceId(job), job.destination), what, now)) return false;
    store.updateJob(job.id, 'succeeded');
    store.event('info', `${job.destination}: removed the copies of ${what}`, job.id);
    return true;
  }

  private takeEditsIn(job: Job, publisher: Publisher, parts: PublishPart[]): boolean {
    const { store } = this.engine;
    const steps = store.sentSteps(job.id);
    const first = steps.findIndex(step => step.outdated);
    if (first < 0) return false;
    if (steps.slice(first).some(step => step.state === 'started')) throw Object.assign(new Error('Uncertain previous remote delivery; reconciliation required'), { uncertain: true });
    const current = new Map([...new Set(parts.map(p => p.sourcePostId))].flatMap(id => (store.getPost('x', id)?.post.earlierVersions ?? []).map(old => [old, id] as const)));
    const edits: Array<{ rowid: number; key: string; sourcePostId: string }> = [];
    let replaceFrom = steps.length;
    for (let at = first; at < replaceFrom;) {
      const { outdated, sourcePostId } = steps[at]!;
      if (!outdated) { at++; continue; }
      let end = at;
      while (steps[end]?.sourcePostId === sourcePostId) end++;
      const wanted = parts.filter(part => part.sourcePostId === (current.get(sourcePostId) ?? sourcePostId));
      if (!wanted.length) { at = end; continue; }
      if (wanted.length > end - at) replaceFrom = end;
      for (const [index, step] of steps.slice(at, end).entries()) {
        const part = wanted[index];
        if (!part || !step.ref || !['succeeded', 'editing'].includes(step.state) || !publisher.edit || publisher.editable?.(step.ref, part) === false) { replaceFrom = at + index; break; }
        edits.push({ rowid: step.rowid, key: part.key, sourcePostId: part.sourcePostId });
      }
      at = end;
    }
    store.supersedeSteps(edits, steps.slice(replaceFrom).map(step => step.rowid));
    return replaceFrom < steps.length;
  }

  private async remove(job: Job, publisher: Publisher, copies: Array<{ jobId: string; key: string; ref: RemoteRef }>, what: string, now: string): Promise<boolean> {
    const { store } = this.engine;
    return await this.attempt(job, `remove a copy of ${what}`, async () => {
      if (copies.length && !publisher.retract) throw new Error(`${job.destination} cannot delete posts`);
      for (const copy of copies) {
        if (job.kind === 'publish' && store.setting('paused', false)) { store.requeueJob(job.id, now); return false; }
        await publisher.retract!(copy.ref);
        store.retractStep(copy.jobId, copy.key);
      }
      return true;
    }) ?? false;
  }

  private holdOff(job: Job, seconds: number | undefined): void {
    if (seconds && this.engine.store.getJob(job.id)?.state === 'pending') {
      this.engine.store.updateJob(job.id, 'pending', undefined, new Date(Date.parse(this.clock()) + seconds * 1000).toISOString());
    }
  }

  private async attempt<T>(job: Job, what: string, run: () => Promise<T>): Promise<T | undefined> {
    const { store } = this.engine;
    try { return await run(); } catch (error) {
      if (store.getJob(job.id)?.state !== 'running') { this.holdOff(job, (error as { retryAfter?: number }).retryAfter); return undefined; }
      const value = error as { status?: number; retryAfter?: number };
      const retrying = (value.status === undefined || isTransient(error)) && job.attempts + 1 < this.engine.config.maxAttempts;
      if (retrying) store.updateJob(job.id, 'pending', safeError(error), retryDue(job.attempts, value.retryAfter, this.clock()));
      else store.updateJob(job.id, 'failed', safeError(error));
      store.event(retrying ? 'warn' : 'error', `${job.destination}: could not ${what}: ${safeError(error)}${retrying ? ' (will retry)' : ''}`, job.id);
      return undefined;
    }
  }
}

export function safeError(error: unknown): string {
  return (error instanceof Error ? error.message : 'Unknown error')
    .replace(/https?:\/\/\S+/g, '[redacted-url]')
    .replace(/(?:bearer\s+)[\w.-]+/gi, 'Bearer [redacted]')
    .replace(/\b\d{6,}:[A-Za-z0-9_-]+/g, '[bot-token]').slice(0, 350);
}

export async function collectCycle(engine: Engine, collectors: Collector[], now?: string, signal?: AbortSignal): Promise<void> {
  const downstream = collectors.filter(c => c.platform !== 'x');
  const xCollectors = collectors.filter(c => c.platform === 'x');
  const recordFailure = (platform: Collector['platform'], error: unknown): void => {
    const failures = engine.store.setting<number>(`collect_failures:${platform}`, 0) + 1;
    engine.store.setSetting(`collect_failures:${platform}`, failures);
    if (platform === 'x') engine.store.setSetting('x:session_state', 'error');
    engine.store.event(failures === DEGRADE_SEAL_FRESHNESS_AFTER_FAILURES ? 'error' : 'warn', `${platform} collection failed: ${safeError(error)}`);
  };
  if (!signal?.aborted && downstream.length) {
    // Downstream collectors are independent HTTP APIs and run in parallel before X.
    const settled = await Promise.allSettled(downstream.map(c => c.collect(engine.store.setting<string | undefined>(`fresh:${c.platform}`, undefined), signal)));
    for (const [index, result] of settled.entries()) {
      if (signal?.aborted) break;
      const collector = downstream[index]!;
      try {
        if (result.status === 'rejected') throw result.reason;
        const synced = engine.config.sources.includes(collector.platform) && Boolean(collector.postState);
        if (synced && result.value.complete) await engine.dropVanished(result.value, now);
        engine.ingest(result.value, now);
        engine.store.setSetting(`collect_failures:${collector.platform}`, 0);
        if (synced) await engine.retractDeleted(result.value, now);
      } catch (error) { if (!signal?.aborted) recordFailure(collector.platform, error); }
    }
  }
  for (const collector of xCollectors) {
    if (signal?.aborted) break;
    const since = engine.store.setting<string | undefined>(`fresh:${collector.platform}`, undefined);
    try {
      const snapshot = await collector.collect(since, signal);
      await engine.dropVanished(snapshot, now);
      engine.ingest(snapshot, now);
      engine.store.setSetting(`collect_failures:${collector.platform}`, 0);
      engine.store.setSetting('x:session_state', 'authenticated');
      await engine.retractDeleted(snapshot, now);
    } catch (error) { if (!signal?.aborted) recordFailure(collector.platform, error); }
  }
}
