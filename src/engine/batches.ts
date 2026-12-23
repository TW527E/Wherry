import type { AppConfig } from '../config.js';
import { PLATFORM_NAMES } from '../labels.js';
import { Store } from '../store.js';
import type { Batch, Destination, SourcePlatform, SourcePost, StoredPost } from '../types.js';
import { holdIsApprovable, unsupportedReason } from './rules.js';

/** What the other parts share: one batch is one thread, with its posts, its jobs and why it is held. */
export class Batches {
  constructor(private readonly store: Store, private readonly config: AppConfig) {}

  /** Everywhere a post goes: not back where it came from, nor where the owner already put it by hand. */
  destinationsFor(batch: Pick<Batch, 'id' | 'platform'>): Destination[] {
    const byHand = this.store.nativeCopyPlatforms(batch.id);
    return this.config.destinations.filter(d => d !== batch.platform && !byHand.has(d));
  }

  members(batchId: string): StoredPost[] {
    return this.store.batchPosts(batchId).filter(member => member.classification !== 'deleted');
  }

  holdReason(batchId: string): string | undefined {
    const members = this.members(batchId);
    if (members.some(member => this.collectedBeforeMixedMedia(member))) return 'collected_before_mixed_media';
    const reasons = members.map(member => unsupportedReason(member.post, this.config.media.video)).filter(Boolean);
    return reasons.find(reason => !holdIsApprovable(reason)) ?? reasons[0];
  }

  /** Pre-mixed-media collector rows may carry a video poster alongside only one video; never auto-publish them. */
  collectedBeforeMixedMedia(member: StoredPost): boolean {
    const since = this.store.setting<string | undefined>('mixed_media_since', undefined);
    const { platform, attachments } = member.post;
    return platform === 'x' && attachments.length > 1 && attachments.some(a => a.kind === 'video') && (!since || member.firstSeenAt < since);
  }

  unsent(batch: Batch): boolean {
    return ['open', 'review'].includes(batch.state) || (batch.state === 'sealed' && !this.hasInFlightDelivery(this.store.jobsForAggregate(batch.id)));
  }

  hasInFlightDelivery(jobs: ReturnType<Store['jobsForAggregate']>): boolean {
    return jobs.some(job => job.kind === 'publish' && (['running', 'succeeded', 'unknown'].includes(job.state) || this.store.hasDeliveryEvidence(job.id)));
  }

  /** Posts on other platforms that one on `platform` could be a copy of. */
  mirrorCandidates(now: string = new Date().toISOString(), platform: SourcePlatform = 'x'): Array<{ id: string; platform: SourcePost['platform']; postId: string; text: string; createdAt: string }> {
    return this.store.mirrors(now, platform).filter(c => !c.expired)
      .map(c => ({ id: c.id, platform: c.post.platform, postId: c.post.id, text: c.post.text, createdAt: c.post.createdAt }));
  }

  /** Keep this thread findable, so a copy the owner makes by hand elsewhere is recognised and not synced back. */
  noteMirror(batchId: string, now?: string): void {
    const posts = this.members(batchId).map(m => m.post), root = posts[0];
    if (!root || (root.platform === 'x' && this.config.sources.length < 2)) return;
    const whole = { ...root, text: posts.map(p => p.text).join('\n'), attachments: posts.flatMap(p => p.attachments) };
    if (now) this.store.addMirror(whole, now); else this.store.updateMirror(batchId, whole);
  }

  enqueueAll(batch: Batch, now: string): void {
    const destinations = this.destinationsFor(batch);
    for (const destination of destinations) this.store.enqueue('publish', batch.id, destination, now);
    // X stays by hand unless the owner turned posting there on.
    if (batch.platform !== 'x' && !this.config.destinations.includes('x') && this.canNotifyOwner() && !this.store.nativeCopyPlatforms(batch.id).has('x')) this.store.enqueue('reminder', batch.id, 'telegram', now);
  }

  canNotifyOwner(): boolean {
    return this.config.mode === 'live'
      ? this.config.telegram.enabled && Boolean(this.config.telegram.token)
      : this.config.destinations.includes('telegram');
  }

  notifyHeldBatch(batchId: string, now: string): void {
    if (!this.canNotifyOwner() || this.store.hasReviewNotice(batchId)) return;
    this.store.enqueue('ops', batchId, 'telegram', now);
  }

  holdThread(batchId: string, reason: string): void {
    for (const member of this.members(batchId)) if (member.classification === 'collecting') this.store.updatePost(member.key, 'mirror_review', member.reason);
    this.store.updateBatch(batchId, 'review', reason);
  }

  dropSource(batch: Batch): void {
    this.callOff(batch, 'ignored', 'source_turned_off');
    this.store.event('info', `${PLATFORM_NAMES[batch.platform]} batch dropped: posts from there are no longer synced`, batch.id);
  }

  callOff(batch: Batch, state: 'mirror' | 'ignored', reason: string): void {
    this.store.updateBatch(batch.id, state, reason);
    for (const member of this.members(batch.id)) {
      this.store.updatePost(member.key, state === 'mirror' ? 'manual_mirror' : 'ignored', reason);
      if (batch.platform === 'local') this.store.dropPendingMirror(member.key);
    }
    for (const job of this.store.jobsForAggregate(batch.id)) if (['pending', 'failed', 'review'].includes(job.state)) this.store.updateJob(job.id, 'cancelled', reason);
  }

  closeAsMirror(batchId: string): void {
    this.store.updateBatch(batchId, 'mirror', 'manual_mirror_registered');
    for (const member of this.store.batchPosts(batchId)) this.store.updatePost(member.key, 'manual_mirror', 'manual_mirror_registered');
    for (const job of this.store.jobsForAggregate(batchId)) if (['pending', 'failed', 'review'].includes(job.state)) this.store.updateJob(job.id, 'cancelled', 'manual_mirror_registered');
  }

  discard(member: StoredPost, reason: 'x_post_edited' | 'x_post_deleted', now: string): Destination[] {
    this.store.updatePost(member.key, 'deleted', reason);
    const copies = [...member.post.earlierVersions ?? [], member.post.id].flatMap(id => this.store.deliveredCopies(id, undefined, member.post.platform).map(copy => ({ id, destination: copy.destination })));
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
}
