import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { Store } from '../store.js';
import type { Attachment, Destination, SourcePost } from '../types.js';
import type { Batches } from './batches.js';
import { sourcePostSchema, unsupportedReason } from './rules.js';

export const MAX_SCHEDULED_POSTS = 25;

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

/** Posts written here, to go out now or later. */
export class Schedule {
  constructor(private readonly store: Store, private readonly config: AppConfig, private readonly batches: Batches) {}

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
      if (this.batches.canNotifyOwner() && !this.config.destinations.includes('x')) this.store.enqueue('reminder', id, 'telegram', now, due);
    });
    return id;
  }

  private replaceScheduled(id: string): void {
    const batch = typeof id === 'string' ? this.store.getBatch(id) : undefined;
    if (!batch || batch.platform !== 'local' || batch.state !== 'sealed') throw new Error('Only a scheduled post that has not gone out can be edited');
    const jobs = this.store.jobsForAggregate(id);
    if (this.batches.hasInFlightDelivery(jobs) || !jobs.some(job => job.kind === 'publish' && job.state === 'pending')) throw new Error('This scheduled post has already started going out and can no longer be edited');
    this.batches.callOff(batch, 'ignored', 'schedule_replaced');
    this.store.closeReminders(batch.id);
  }
}
