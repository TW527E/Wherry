import type { AppConfig } from '../config.js';
import { PLATFORM_NAMES } from '../labels.js';
import { telegramMessageLinks } from '../platforms/telegram.js';
import type { Store } from '../store.js';
import { cleanXLinks } from '../text.js';
import type { Batch, Destination, Job } from '../types.js';
import type { Batches } from './batches.js';
import { holdIsApprovable, sourceId, unsupportedReason } from './rules.js';

/** What the owner decides, from the web page, Telegram or the command line, and the lists they decide from. */
export class Owner {
  constructor(private readonly store: Store, private readonly config: AppConfig, private readonly batches: Batches) {}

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
    if (this.batches.hasInFlightDelivery(this.store.jobsForAggregate(id))) throw new Error('Already delivered/in-flight batch cannot be rewritten; inspect remote posts first');
    if (action === 'approve') {
      if (!['open', 'review', 'sealed'].includes(batch.state)) throw new Error('Only open/review/sealed batches can be approved');
      const members = this.batches.members(id);
      if (members.map(m => unsupportedReason(m.post, this.config.media.video)).some(r => r && !holdIsApprovable(r))) throw new Error('Unsupported/private/incomplete content cannot be force-published');
      if (members.some(m => !m.post.relationKnown)) throw new Error('Unknown reply relationship cannot be force-published');
      if (members.some(m => this.batches.collectedBeforeMixedMedia(m))) throw new Error('This post was collected before mixed media was supported and its media list may be wrong; post it manually, then skip it');
      this.store.transaction(() => {
        this.store.updateBatch(id, 'sealed', 'owner_confirmed_new_content');
        for (const member of members) this.store.updatePost(member.key, 'ready', 'owner_confirmed_new_content');
        this.batches.enqueueAll(batch, now);
      });
    } else {
      this.store.transaction(() => this.batches.callOff(batch, action === 'mirror' ? 'mirror' : 'ignored', 'owner_override'));
    }
    this.store.event('info', `Owner action: ${action}`, id);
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

  private assertStillPublishing(job: Job): void {
    if (job.kind === 'publish' && this.store.getBatch(job.aggregateId)?.state !== 'sealed') throw new Error('This batch is no longer being published; cancel the job instead');
  }

  setPaused(paused: boolean): void {
    if (typeof paused !== 'boolean') throw new Error('paused must be true or false');
    if (this.store.setting('paused', false) === paused) return;
    this.store.setSetting('paused', paused);
    this.store.event('info', paused ? 'Owner paused publishing' : 'Owner resumed publishing');
  }

  registerManualMirror(aggregateId: string, xId: string, now: string = new Date().toISOString()): { alreadyDelivered: boolean } {
    if (!/^[1-9]\d{0,24}$/.test(xId)) throw new Error('Invalid X post ID');
    const source = this.store.postByKey(aggregateId);
    if (!source || source.post.platform === 'x') throw new Error('Native reminder source not found');
    const existing = this.store.newerVersion(xId) ?? this.store.getPost('x', xId);
    if (existing && existing.post.replyToId !== null) throw new Error('Please register the X thread root, not a reply');
    const batchId = existing?.batchId ?? `x:${xId}`;
    const alreadyDelivered = this.batches.hasInFlightDelivery(this.store.jobsForAggregate(batchId));
    const toX = this.store.jobsForAggregate(aggregateId).filter(job => job.kind === 'publish' && job.destination === 'x' && ['pending', 'failed', 'review'].includes(job.state));
    this.store.transaction(() => {
      for (const job of toX) this.store.updateJob(job.id, 'cancelled', 'manual_mirror_registered');
      this.store.addMirror(source.post, now);
      this.store.matchMirror(`mirror:${aggregateId}`, xId);
      this.batches.closeAsMirror(batchId);
      if (existing) this.store.updatePost(existing.key, 'manual_mirror', 'manual_mirror_registered');
      this.store.event(alreadyDelivered ? 'error' : 'info', alreadyDelivered
        ? 'Manual mirror registered after delivery started; inspect remote posts, no automatic deletion was attempted'
        : 'Manual X mirror registered; pending echo deliveries cancelled', aggregateId);
    });
    return { alreadyDelivered };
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
      this.batches.closeAsMirror(batchId);
      this.store.event('info', `${PLATFORM_NAMES[batch.platform]} batch confirmed as manual mirror of ${codes.length} downstream post(s); reverse sync blocked`, batchId);
    });
    return { matched: codes.length };
  }

  backfillCandidates(limit = 200): Array<{ id: string; rootCreatedAt: string; text: string; url?: string; count: number; missing: Destination[] }> {
    const output = [];
    for (const batch of this.store.deliveredBatches()) {
      const missing = this.batches.destinationsFor(batch).filter(d => !batch.destinations.includes(d));
      if (!missing.length) continue;
      const posts = this.batches.members(batch.id).map(m => m.post);
      output.push({ id: batch.id, rootCreatedAt: batch.rootCreatedAt, text: posts[0]?.text ?? '', url: posts[0]?.url, count: posts.length, missing });
      if (output.length >= limit) break;
    }
    return output;
  }

  backfill(batchId: string, destinations: Destination[] | undefined, now: string = new Date().toISOString()): Destination[] {
    if (typeof batchId !== 'string' || !/^[a-z]+:/.test(batchId) || batchId.startsWith('local:')) throw new Error('id must be the batch id of a synced post');
    const candidate = this.store.deliveredBatches(batchId)[0];
    if (!candidate) throw new Error('Only posts already synced to another platform can be backfilled');
    const missing = this.batches.destinationsFor(candidate).filter(d => !candidate.destinations.includes(d));
    const wanted = destinations === undefined ? missing : destinations;
    if (!Array.isArray(wanted) || !wanted.length || wanted.some(d => !missing.includes(d))) {
      throw new Error(`destinations must be a non-empty subset of the platforms this post never reached: ${missing.join(', ') || '(none)'}`);
    }
    const hold = this.batches.holdReason(batchId);
    if (hold && !holdIsApprovable(hold)) throw new Error(`This post can no longer be published: ${hold}`);
    const queued = [...new Set(wanted)];
    this.store.transaction(() => {
      for (const destination of queued) this.store.enqueue('publish', batchId, destination, now);
      this.store.event('info', `Owner backfilled ${batchId} to ${queued.join(', ')}`, batchId);
    });
    return queued;
  }

  /** Threads waiting for the owner's decision. */
  heldBatches() {
    return this.store.heldBatches().map(b => {
      const posts = this.batches.members(b.id).map(p => p.post);
      const hold = this.batches.holdReason(b.id);
      return { ...b, approvable: !hold || holdIsApprovable(hold), count: posts.length, text: posts[0]?.text ?? '', url: posts[0]?.url };
    });
  }

  jobSummary(job: Job): { text: string; url?: string } {
    const post = ['publish', 'ops'].includes(job.kind) ? (this.batches.members(job.aggregateId)[0] ?? this.store.batchPosts(job.aggregateId)[0])?.post : this.store.postByKey(job.aggregateId)?.post;
    return { text: post ? Array.from(cleanXLinks(post.text)).slice(0, 120).join('') : '', url: post?.url };
  }

  telegramDeletionLinks(job: Job): string[] {
    if (job.kind !== 'retract' || job.destination !== 'telegram') return [];
    return [...new Set(this.store.deliveredCopies(sourceId(job), 'telegram').flatMap(copy => telegramMessageLinks(copy.ref)))];
  }
}
