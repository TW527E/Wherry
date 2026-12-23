import type { AppConfig } from '../config.js';
import { PLATFORM_NAMES } from '../labels.js';
import type { Store } from '../store.js';
import type { Destination, SourcePost, SourceSnapshot, StoredPost, XPostState } from '../types.js';
import type { Batches } from './batches.js';
import type { Intake } from './intake.js';

const DEADLINE_RETRY_MS = 5 * 60_000;

/** Asks a platform about one of its posts; undefined when it gives no clear answer. */
export type PostState = (id: string, platform: Destination) => Promise<XPostState | undefined>;

/** Finds posts that were deleted or edited at the source, and takes their copies down. */
export class Deletions {
  private readonly unanswered = new Map<string, number>();
  constructor(
    private readonly store: Store, private readonly config: AppConfig,
    private readonly batches: Batches, private readonly intake: Intake, private readonly postState: PostState,
  ) {}

  async dropVanished(snapshot: SourceSnapshot, now: string = new Date().toISOString()): Promise<number> {
    const shown = new Set(snapshot.posts.flatMap(post => [post.id, ...post.earlierVersions ?? []]));
    const { platform } = snapshot;
    const missing = this.store.collectingPosts(now, platform).filter(member => !shown.has(member.post.id));
    const answered = new Set<string>();
    const deleted = await this.recheck(missing.slice(0, 10), platform, this.newestLive(snapshot)?.id, now, answered, snapshot.posts);
    this.store.setSetting(`${platform}:unconfirmed`, missing.filter(member => !answered.has(member.key)).map(member => member.key));
    return deleted;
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

  private newestLive(snapshot: SourceSnapshot): SourcePost | undefined {
    return snapshot.posts.filter(post => !post.repost).sort((a, b) => a.createdAt.localeCompare(b.createdAt)).at(-1);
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
        if (this.store.transaction(() => this.intake.relink(latest, { ...latest.post, earlierVersions: history(latest.post) }, now))) { answered.add(member.key); continue; }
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
      const standing = this.store.deliveredCopies(member.post.id, undefined, member.post.platform).map(copy => copy.destination);
      if (own === 'sealed' && this.store.jobsForAggregate(latest!.batchId!).some(job => job.kind === 'publish' && standing.includes(job.destination) && !['succeeded', 'cancelled'].includes(job.state))) continue;
      this.store.transaction(() => {
        const destinations = this.batches.discard(member, result.state === 'edited' ? 'x_post_edited' : 'x_post_deleted', now);
        const what = result.state === 'edited' ? `was edited (now ${result.latestId})` : 'was deleted';
        this.store.event('info', `${PLATFORM_NAMES[platform]} post ${member.post.id} ${what}; removing its copies from ${destinations.join(', ') || 'nowhere (none delivered)'}`, member.key);
      });
      deleted++;
    }
    return deleted;
  }
}
