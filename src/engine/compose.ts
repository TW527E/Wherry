import type { AppConfig } from '../config.js';
import { contentWarning, isSensitiveContent } from '../content-warning.js';
import { FORMATS, pollText, type PostBody } from '../formats.js';
import { QUOTE_MEDIA_MISSING } from '../labels.js';
import { prepareImage } from '../media.js';
import { renderNativeMentions, renderXMentions, type MentionText } from '../mentions.js';
import { resolveBlueskyMentions } from '../platforms/bluesky.js';
import { nativePollPayload } from '../poll.js';
import type { Store } from '../store.js';
import { articleUrl, cleanXLinks, fixupUrl, plainMfm } from '../text.js';
import type { Attachment, Destination, Job, PartSection, PreparedMedia, PublishPart, RemoteRef, SourcePost, Transport } from '../types.js';
import { MAX_VIDEO_SECONDS, prepareVideo } from '../video.js';
import type { Batches } from './batches.js';
import type { Notices } from './notices.js';
import { holdIsApprovable, originalUrl, stepPrefix, unsupportedReason } from './rules.js';

/** Turns a job into the parts to send: text, mentions, quotes, polls and prepared files. */
export class Composer {
  constructor(
    private readonly store: Store, private readonly config: AppConfig, private readonly transport: Transport,
    private readonly batches: Batches, private readonly notices: Notices,
  ) {}

  async parts(job: Job, now: string = new Date().toISOString()): Promise<PublishPart[]> {
    if (job.kind === 'ops') {
      const batch = this.store.getBatch(job.aggregateId);
      if (!batch) throw new Error('Job source not found');
      return [{ key: 'notice', sourcePostId: batch.rootId, text: this.notices.reviewNoticeText(batch), media: [], buttons: this.notices.reviewNoticeButtons(batch.id) }];
    }
    const batch = this.store.getBatch(job.aggregateId);
    const members = job.kind === 'publish' || batch ? this.batches.members(job.aggregateId).map(p => p.post) : [this.store.postByKey(job.aggregateId)?.post].filter((p): p is SourcePost => Boolean(p));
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
        post, media, key: stepPrefix(post.id), text: base.text, written: base.text, mentions: base.mentions, links: [], sourceUrl: originalUrl(post),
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
    if (job.kind === 'reminder') output.unshift(this.notices.reminderNotice(members));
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
    const filedUnder = destination === 'argon' ? this.batches.members(own.batchId)[0]?.post.id : own.post.id;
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
