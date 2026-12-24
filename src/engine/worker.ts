import { safeError } from '../errors.js';
import type { Engine } from '../engine.js';
import { PLATFORM_NAMES } from '../labels.js';
import type { Destination, Job, Publisher, PublishPart, RemoteRef } from '../types.js';
import { HOUR_MS, sourceId } from './rules.js';

const CALLED_OFF = 'Batch no longer approved for publication';
const isTransient = (error: unknown): boolean => {
  const { status, transient } = error as { status?: number; transient?: boolean };
  return transient === true || status === 408 || status === 429 || (status !== undefined && status >= 500);
};
const retryDue = (attempts: number, retryAfter: number | undefined, now: string): string =>
  new Date(Date.parse(now) + Math.max(retryAfter || 0, 30 * 2 ** attempts) * 1000).toISOString();

/** Sends what is due, one job at a time, and records every step so nothing goes out twice. */
export class Worker {
  private stopping = false;
  private signingIn = false;
  private active?: Promise<number>;
  /** The current time on the clock `run` was given: a run can last minutes, and a wait counts from the answer that asked for it. */
  private clock: () => string = () => new Date().toISOString();
  constructor(readonly engine: Engine, readonly publishers: Map<Destination, Publisher>) {}
  async stop(): Promise<void> { this.stopping = true; await this.active; }
  /** The web and Telegram controls can also start deliveries outside the scheduled cycle. */
  async duringLogin<T>(task: () => Promise<T>): Promise<T> {
    this.signingIn = true;
    try { await this.active; return await task(); }
    finally { this.signingIn = false; }
  }
  run(now: string = new Date().toISOString()): Promise<number> {
    if (this.stopping || this.signingIn) return Promise.resolve(0);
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
      if (this.disabled(job) || !publisher) continue;
      if (job.kind === 'retract') { if (store.claimJob(job.id) && await this.retract(job, publisher, now)) count++; continue; }
      if (this.calledOff(job)) { store.updateJob(job.id, 'cancelled', CALLED_OFF); continue; }
      if (job.kind === 'ops' && !['open', 'review'].includes(store.getBatch(job.aggregateId)?.state ?? '')) { store.updateJob(job.id, 'cancelled', 'already_decided'); continue; }
      if (job.destination === 'x' && this.holdForXLimit(job, this.clock())) continue;
      if (!store.claimJob(job.id)) continue;
      let activeKey: string | undefined;
      const requeued = (): boolean => store.getJob(job.id)?.state !== 'running';
      try {
        let parts = await this.engine.parts(job, now);
        if (!requeued() && this.disabled(job)) continue;
        if (job.kind === 'publish' && this.takeEditsIn(job, publisher, parts)) parts = await this.engine.parts(job, now);
        if (job.kind === 'publish' && !requeued() && !await this.remove(job, publisher, store.staleCopies(job.id), 'a post edited on X', now)) continue;
        let root: RemoteRef | undefined, parent: RemoteRef | undefined;
        let interrupted = false, updated = 0, sent = 0;
        for (const part of parts) {
          if (requeued()) { interrupted = true; break; }
          if (this.disabled(job)) { interrupted = true; break; }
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
          const startedAt = this.clock();
          if (sent && job.destination === 'x' && this.holdForXLimit(job, startedAt)) { interrupted = true; break; }
          store.beginStep(job.id, part.key, content, startedAt);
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

  private disabled(job: Job): boolean {
    if (this.publishers.has(job.destination) && (job.kind !== 'publish' || this.engine.config.destinations.includes(job.destination))) return false;
    this.engine.store.updateJob(job.id, 'failed', `No ${job.destination} publisher is configured for this destination`);
    this.engine.store.event('error', `No publisher configured for ${job.destination}`, job.id);
    return true;
  }

  private calledOff(job: Job): boolean {
    const batch = this.engine.store.getBatch(job.aggregateId);
    return job.kind === 'publish' ? batch?.state !== 'sealed' : job.kind === 'reminder' && batch !== undefined && batch.state !== 'sealed';
  }

  private async retract(job: Job, publisher: Publisher, now: string): Promise<boolean> {
    const { store } = this.engine;
    const what = store.postByKey(job.aggregateId)?.reason === 'owner_retracted' ? 'a post you withdrew' : `a post deleted on ${PLATFORM_NAMES[store.postByKey(job.aggregateId)?.post.platform ?? 'x']}`;
    if (!await this.remove(job, publisher, store.deliveredCopies(sourceId(job), job.destination, job.aggregateId.split(':')[0]), what, now)) return false;
    store.updateJob(job.id, 'succeeded');
    store.event('info', `${job.destination}: removed the copies of ${what}`, job.id);
    return true;
  }

  private takeEditsIn(job: Job, publisher: Publisher, parts: PublishPart[]): boolean {
    const { store } = this.engine;
    if (!job.aggregateId.startsWith('x:')) return false;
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
        if (this.disabled(job)) return false;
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
      this.noteXRefusal(error);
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
