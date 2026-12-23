import type { AppConfig } from '../config.js';
import { PLATFORM_NAMES } from '../labels.js';
import { inWrittenOrder, MIRROR_PENDING_MS, Store } from '../store.js';
import type { SourcePlatform, SourcePost, SourceSnapshot, StoredPost } from '../types.js';
import type { Batches } from './batches.js';
import { holdIsApprovable, isDecided, NO_VIDEO_SOURCE, snapshotSchema, unsupportedReason } from './rules.js';

/** Takes in what the collectors read: new posts, replies that continue a thread, and edits. */
export class Intake {
  constructor(private readonly store: Store, private readonly config: AppConfig, private readonly batches: Batches) {}

  ingest(value: unknown, now: string = new Date().toISOString()): { added: number; baseline: boolean } {
    const snapshot = snapshotSchema.parse(value) as SourceSnapshot;
    // A scan started before the switch must not consume new posts as manual copies.
    if (!this.config.sources.includes(snapshot.platform) && this.store.setting<string[]>('synced_sources', []).includes(snapshot.platform)) return { added: 0, baseline: false };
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
        if (stored && post.platform !== 'x') this.refreshCollecting(stored, post, now);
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

  /** A platform whose posts start being synced does so from now on: what was posted there while it was off is not sent out late. */
  startSources(now: string = new Date().toISOString(), config = this.config): void {
    const active = config.sources.filter(platform => config[platform].enabled);
    this.store.transaction(() => {
      const before = this.store.setting<string[] | undefined>('synced_sources', undefined);
      for (const platform of before ? active.filter(platform => !before.includes(platform)) : []) {
        this.store.setSetting(`baseline:${platform}`, now);
      }
      for (const batch of this.store.openBatches()) {
        if (batch.platform !== 'local' && !active.includes(batch.platform)) this.batches.dropSource(batch);
      }
      this.store.setSetting('synced_sources', active);
    });
  }

  private ingestSource(post: SourcePost, now: string): void {
    const { platform } = post, name = PLATFORM_NAMES[platform] ?? platform;
    if (post.repost) { this.store.addPost(post, 'ignored', 'repost_or_non_public', now); return; }
    if (post.earlierVersions?.length) {
      if ([post.id, ...post.earlierVersions].some(id => this.store.mirrorMatchesXId(id))) {
        for (const id of post.earlierVersions) {
          const batchId = this.store.getPost('x', id)?.batchId;
          if (batchId && this.store.getBatch(batchId)?.state !== 'mirror') this.batches.closeAsMirror(batchId);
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
      this.batches.noteMirror(id, now);
      if (unsupported) this.batches.notifyHeldBatch(id, now);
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
    if (this.batches.members(batch.id).at(-1)?.post.id !== post.replyToId) {
      this.store.addPost(post, 'mirror_review', 'branch_in_thread', now, batch.id);
      this.batches.holdThread(batch.id, 'thread_is_not_linear');
      this.batches.notifyHeldBatch(batch.id, now);
      return;
    }
    const unsupported = unsupportedReason(post, this.config.media.video);
    this.store.addPost(post, unsupported ? 'unsupported' : batch.state === 'review' ? 'mirror_review' : 'collecting', unsupported || 'initial_self_thread', now, batch.id);
    this.batches.noteMirror(batch.id);
    if (unsupported) { this.batches.holdThread(batch.id, this.batches.holdReason(batch.id) ?? unsupported); this.batches.notifyHeldBatch(batch.id, now); }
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
    if (this.batches.canNotifyOwner()) this.store.enqueue('reminder', key, 'telegram', now);
  }

  private ingestEdited(post: SourcePost, now: string): boolean {
    const replaced = (post.earlierVersions ?? []).map(id => this.store.getPost('x', id)).filter((old): old is StoredPost => old !== undefined);
    const previous = replaced.filter(old => old.batchId).at(-1);
    const batch = previous?.batchId ? this.store.getBatch(previous.batchId) : undefined;
    if (!previous || !batch) return false;
    const batches = new Map(replaced.map(old => this.store.getBatch(old.batchId ?? '')).filter(b => b !== undefined).map(b => [b.id, b]));
    const decided = isDecided(batch) ? batch : this.batches.unsent(batch) ? [...batches.values()].find(isDecided) : undefined;
    if (decided) {
      const state = decided.state === 'mirror' ? 'mirror' : 'ignored';
      for (const other of batches.values()) if (!isDecided(other) && this.batches.unsent(other)) this.batches.callOff(other, state, decided.reason);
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
    const heldFor = batch.state === 'review' && this.batches.holdReason(batch.id) === batch.reason ? batch.reason : undefined;
    const versions = new Set(post.earlierVersions);
    const next: SourcePost = {
      ...post, replyToId: previous.post.replyToId, replyToAuthorId: previous.post.replyToAuthorId, relationKnown: true,
      ...(!post.quoted && previous.post.quoted && post.quoteUrl === previous.post.quoteUrl ? { quoted: previous.post.quoted } : {}),
    };
    const id = isReply ? batch.id : Store.postKey('x', post.id);
    for (const old of replaced) {
      if (old.batchId && old.batchId !== batch.id) { if (['open', 'review'].includes(this.store.getBatch(old.batchId)?.state ?? '')) this.batches.discard(old, 'x_post_edited', now); }
      else this.store.updatePost(old.key, 'deleted', sealed ? 'x_edit_replaced' : 'x_post_edited');
    }
    if (!isReply) this.store.renameBatch(batch.id, id, post.id);
    for (const member of this.batches.members(id)) {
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
    this.batches.noteMirror(id);
    this.store.refreshReviewNotice(id);
    if (unsupported) {
      if (batch.state === 'open' || heldFor) this.batches.holdThread(id, this.batches.holdReason(id) ?? unsupported);
      this.batches.notifyHeldBatch(id, now);
    } else if (heldFor && !this.batches.holdReason(id)) {
      const byHand = this.store.batchPosts(id).map(m => unsupportedReason(m.post, this.config.media.video)).some(r => r && !holdIsApprovable(r));
      if (!byHand) {
        this.store.updateBatch(id, 'open', 'collecting_initial_thread');
        for (const member of this.batches.members(id)) this.store.updatePost(member.key, 'collecting', member.reason);
      } else {
        this.store.updateBatch(id, 'review', 'x_edit_publishable');
        this.store.event('error', `The edited version of held X post ${post.id} can be published now. If you have not posted it by hand, send /approve ${id} to publish it`, id);
      }
    }
    return true;
  }

  /** An edit made before a post goes out, on the platforms that keep its id. */
  private refreshCollecting(stored: StoredPost, seen: SourcePost, now: string): void {
    if (!stored.batchId || !['collecting', 'mirror_review'].includes(stored.classification) || JSON.stringify(seen) === JSON.stringify(stored.post)) return;
    if (seen.repost) return;
    const hold = unsupportedReason(seen, this.config.media.video);
    this.store.refreshPost(stored.key, seen, hold ?? stored.reason);
    if (hold) {
      this.batches.holdThread(stored.batchId, hold);
      this.batches.notifyHeldBatch(stored.batchId, now);
    }
    if (seen.visibility !== 'public') this.store.dropPendingMirror(stored.batchId);
    else this.batches.noteMirror(stored.batchId);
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
    const remaining = this.batches.holdReason(stored.batchId);
    this.store.updateBatch(stored.batchId, 'review', remaining ?? 'video_source_recovered');
    if (!remaining) this.store.event('error', `The video of held X post ${post.id} can be downloaded now. If you have not posted it by hand, send /approve ${stored.batchId} to publish it`, stored.batchId);
  }

  private parkWithoutBatch(post: SourcePost, reason: string, now: string): void {
    this.store.addPost(post, 'mirror_review', reason, now);
    this.store.event('error', `${post.platform} post ${post.id} is held for your decision (${reason}) and has no batch to attach a notice to; it will not sync until you handle it`, Store.postKey(post.platform, post.id));
  }

  private withHistory(post: SourcePost): SourcePost {
    if (!post.earlierVersions?.length) return post;
    const all = new Set(post.earlierVersions.flatMap(id => [...this.store.getPost('x', id)?.post.earlierVersions ?? [], id]));
    const linked = { ...post, earlierVersions: [...all].sort((a, b) => a.length - b.length || a.localeCompare(b)) };
    return { ...linked, createdAt: this.originalTime(linked) };
  }

  /** Original creation time of an edited post, falling back to its X snowflake timestamp. */
  private originalTime(post: SourcePost): string {
    const first = post.earlierVersions![0]!;
    const known = this.store.getPost('x', first)?.post.createdAt;
    const made = known ? Date.parse(known) : Math.floor(Number((BigInt(first) >> 22n) + 1288834974657n) / 1000) * 1000;
    return new Date(Math.min(made, Date.parse(post.createdAt))).toISOString();
  }

  /** Re-link a post ingested as new once later edit history ties it to an earlier version. */
  relink(stored: StoredPost, seen: SourcePost, now: string): boolean {
    if (seen.platform !== 'x' || stored.classification === 'deleted' || (seen.earlierVersions ?? []).every(id => stored.post.earlierVersions?.includes(id))) return false;
    const post = this.withHistory({ ...stored.post, earlierVersions: [...stored.post.earlierVersions ?? [], ...seen.earlierVersions ?? []] });
    const batch = stored.batchId ? this.store.getBatch(stored.batchId) : undefined;
    if (batch && this.batches.unsent(batch) && this.store.outbound(post) === 'known') {
      this.store.refreshPost(stored.key, post, 'outbound_known');
      this.store.dropPendingMirror(batch.id);
      this.batches.callOff(batch, 'ignored', 'outbound_known');
      return true;
    }
    const mirrored = [post.id, ...post.earlierVersions!].some(id => this.store.mirrorMatchesXId(id));
    const decided = post.earlierVersions!.map(id => this.store.getBatch(this.store.getPost('x', id)?.batchId ?? '')).find(each => each && isDecided(each));
    if ((mirrored || decided) && batch && this.batches.unsent(batch)) {
      this.store.refreshPost(stored.key, post, stored.reason);
      if (mirrored) this.batches.closeAsMirror(batch.id);
      else this.batches.callOff(batch, decided!.state === 'mirror' ? 'mirror' : 'ignored', decided!.reason);
      return true;
    }
    const older = post.earlierVersions!.map(id => this.store.getPost('x', id))
      .filter((old): old is StoredPost => Boolean(old?.batchId) && old!.batchId !== stored.batchId && old!.classification !== 'deleted');
    if (!older.length || (batch && batch.state !== 'open')) {
      this.store.refreshPost(stored.key, post, stored.reason);
      const waiting = older.filter(old => ['open', 'review'].includes(this.store.getBatch(old.batchId!)?.state ?? ''));
      for (const old of waiting) this.batches.discard(old, 'x_post_edited', now);
      return older.length > 0 && waiting.length === older.length;
    }
    const posts = batch ? this.batches.members(batch.id).map(member => member.post) : [stored.post];
    this.store.forget(stored);
    for (const each of posts) this.ingestSource(each.id === post.id ? post : each, now);
    return true;
  }
}
