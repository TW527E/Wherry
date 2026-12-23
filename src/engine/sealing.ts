import type { AppConfig } from '../config.js';
import { PLATFORM_NAMES } from '../labels.js';
import { photoHash, sourceBytes } from '../media.js';
import { Store } from '../store.js';
import { normalizeText } from '../text.js';
import type { Destination, Transport } from '../types.js';
import type { Batches } from './batches.js';
import { decideMirror, photoKey } from './matching.js';
import { HOUR_MS } from './rules.js';

export const DEGRADE_SEAL_FRESHNESS_AFTER_FAILURES = 3;
const SEAL_STUCK_ALERT_MS = 30 * 60_000;
/** Far above what one person writes; reaching it means copies are being taken for new posts. */
const MAX_SYNCED_PER_HOUR = 30;
const PHOTO_TIMEOUT_MS = 10_000;
const MAX_PHOTOS_COMPARED = 60;

/** Closes a thread once nothing more can join it, and sends it out unless the owner already copied it by hand. */
export class Sealing {
  private readonly photoHashes = new Map<string, bigint>();
  constructor(private readonly store: Store, private readonly config: AppConfig, private readonly transport: Transport, private readonly batches: Batches) {}

  /** `cycleStart` anchors freshness so a slow browser scan does not age out sources collected in the same cycle. */
  sealReady(now: string = new Date().toISOString(), cycleStart: string = now): number {
    if (this.store.setting('paused', false)) return 0;
    let count = 0;
    const hourAgo = new Date(Date.parse(now) - HOUR_MS).toISOString();
    let budget = this.config.sources.length > 1 ? MAX_SYNCED_PER_HOUR - this.store.syncedBatchesSince(hourAgo) : Infinity;
    for (const batch of this.store.openBatches()) {
      if (batch.platform !== 'local' && !this.config.sources.includes(batch.platform)) {
        this.store.transaction(() => this.batches.dropSource(batch));
        continue;
      }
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
      if (this.batches.members(batch.id).some(member => unconfirmed.includes(member.key))) {
        if (Date.parse(now) - Date.parse(batch.settleAt) <= SEAL_STUCK_ALERT_MS) continue;
        this.store.transaction(() => {
          this.store.updateBatch(batch.id, 'review', 'x_post_unconfirmed');
          for (const member of this.batches.members(batch.id)) this.store.updatePost(member.key, 'mirror_review', 'x_post_unconfirmed');
          this.store.event(this.store.hasReviewNotice(batch.id) ? 'error' : 'warn', `${PLATFORM_NAMES[batch.platform]} batch held: x_post_unconfirmed`, batch.id);
          this.batches.notifyHeldBatch(batch.id, now);
        });
        continue;
      }
      if (degradedStale.length) this.store.event('warn', `Sealing ${batch.id} with stale downstream mirror data (${degradedStale.join(', ')} unreachable); manual-mirror detection may be incomplete`, batch.id);
      const posts = this.batches.members(batch.id).map(p => p.post);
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
          if (mirror.state === 'review') this.batches.notifyHeldBatch(batch.id, now);
        } else {
          this.store.updateBatch(batch.id, 'sealed', 'thread_closed');
          for (const post of posts) this.store.updatePost(Store.postKey(post.platform, post.id), 'ready', 'thread_closed');
          this.batches.enqueueAll(batch, now);
          count++; budget--;
        }
      });
    }
    return count;
  }

  async comparePhotos(now: string = new Date().toISOString()): Promise<void> {
    if (this.store.setting('paused', false)) return;
    const wordless = this.store.openBatches().filter(b => b.settleAt <= now)
      .map(b => this.batches.members(b.id).map(m => m.post))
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
}
