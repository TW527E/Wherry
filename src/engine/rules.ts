import { createHash } from 'node:crypto';
import { z } from 'zod';
import { BLUESKY_SENSITIVE_LABELS } from '../content-warning.js';
import { X_MAX_MEDIA } from '../media.js';
import { validTextMentions } from '../mentions.js';
import { pollSnapshotSchema, xPollUrl } from '../poll.js';
import { fixupUrl, splitText, X_WEIGHTED_LIMIT, xLength } from '../text.js';
import { PLATFORMS, type Batch, type Job, type SourcePost } from '../types.js';
import { MAX_VIDEO_SECONDS } from '../video.js';

/** What counts as a post, and which posts may go out without the owner looking at them. */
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
export const snapshotSchema = z.object({
  platform: z.enum(PLATFORMS), accountId: z.string().min(1), posts: z.array(sourcePostSchema).max(1000),
  fetchedAt: z.string().datetime(), complete: z.boolean(), watermark: z.string().datetime().optional(), warnings: z.array(z.string()),
});

export const HOUR_MS = 3600_000;
const SINGLE_PART_LIMIT = { graphemes: 300, utf8Bytes: 3000 } as const;
export const NO_VIDEO_SOURCE = 'x_video_has_no_downloadable_source';

export const exceedsXLimit = (text: string): boolean => xLength(text) > X_WEIGHTED_LIMIT;
const requiresSplit = (text: string): boolean => { try { return splitText(text, SINGLE_PART_LIMIT).length > 1; } catch { return true; } };
export const holdIsApprovable = (reason: string | undefined): boolean => reason === 'long_x_post_requires_manual_review';
export const isDecided = (batch: Batch): boolean => batch.state === 'mirror' || ['owner_override', 'owner_retracted'].includes(batch.reason);
export const stepPrefix = (id: string): string => createHash('sha256').update(id).digest('hex').slice(0, 16);
export const sourceId = (job: Job): string => job.aggregateId.slice(job.aggregateId.indexOf(':') + 1);

/** Where the owner's own post can be read, as linked from its copies. */
export const originalUrl = (post: SourcePost): string | undefined =>
  post.platform === 'x' ? fixupUrl(post.url || `https://x.com/${post.authorId}/status/${post.id}`) : post.platform === 'local' ? undefined : post.url;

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
