export type SourcePlatform = 'x' | 'bluesky' | 'sharkey' | 'local';
export type Destination = 'bluesky' | 'sharkey' | 'telegram' | 'argon';
export type SensitiveLabel = 'porn' | 'sexual' | 'nudity' | 'graphic-media';
export type Classification = 'baseline' | 'collecting' | 'ready' | 'manual_mirror' | 'mirror_review' | 'ignored' | 'unsupported' | 'deleted';
export type JobState = 'pending' | 'running' | 'succeeded' | 'failed' | 'unknown' | 'review' | 'cancelled';

export interface Attachment {
  kind: 'image' | 'video' | 'audio' | 'unknown';
  url?: string;
  path?: string;
  mimeType?: string;
  alt: string;
  sha256?: string;
  width?: number;
  height?: number;
  size?: number;
  animated?: boolean;
  /** Source duration for video, so an over-length clip is held before its bytes are downloaded. */
  durationSeconds?: number;
}

export interface PollOption {
  text: string;
  percentage?: number;
}

export interface PollSnapshot {
  options: PollOption[];
  status: 'open' | 'closed' | 'unknown';
  capturedAt: string;
  /** Absolute deadline derived from the source, not a duration restarted by delivery/retries. */
  expiresAt?: string;
  expiresAtEstimated?: boolean;
  totalVotes?: number;
  /** Preserve abbreviated counts as displayed; never infer exact counts from percentages or "1.2K". */
  totalVotesText?: string;
  statusText?: string;
}

export interface TextRange { start: number; end: number }

/** UTF-16 offsets in the accompanying text; source mentions come only from X profile anchors. */
export interface TextMention extends TextRange {
  handle: string;
  did?: string;
}

export interface SourcePost {
  platform: SourcePlatform;
  id: string;
  authorId: string;
  createdAt: string;
  text: string;
  mentions?: TextMention[];
  url?: string;
  rootId?: string;
  replyToId?: string | null;
  replyToAuthorId?: string | null;
  relationKnown: boolean;
  visibility: 'public' | 'restricted' | 'unknown';
  repost?: boolean;
  quoteUrl?: string;
  poll?: boolean;
  /** A complete read-only snapshot; poll=true without details remains non-publishable. */
  pollData?: PollSnapshot;
  cw?: string;
  sensitive?: boolean;
  sensitiveLabels?: SensitiveLabel[];
  attachments: Attachment[];
  metadataComplete: boolean;
}

export interface SourceSnapshot {
  platform: Exclude<SourcePlatform, 'local'>;
  accountId: string;
  posts: SourcePost[];
  fetchedAt: string;
  complete: boolean;
  /**
   * How far back the scan actually reached, as an ISO time (the oldest non-pinned post rendered).
   * Set only when `complete` is false because the page budget ran out BEFORE covering the whole
   * gap — the posts still parsed cleanly, the scan just did not scroll far enough. The engine then
   * advances the checkpoint to this point so the next scan resumes here instead of re-scrolling the
   * same range forever (the doom loop that otherwise blocks the queue). Left undefined for a
   * structural failure (nothing rendered, schema broken), where the checkpoint must NOT advance.
   */
  watermark?: string;
  warnings: string[];
}

export interface PreparedImage {
  bytes: Uint8Array;
  mimeType: 'image/jpeg' | 'image/png';
  alt: string;
  width: number;
  height: number;
  sha256: string;
}

export interface PreparedVideo {
  path: string;            // transcoded MP4 on disk (may be large; not held in memory)
  mimeType: 'video/mp4';
  alt: string;
  width: number;
  height: number;
  durationSeconds: number;
  size: number;
  sha256: string;
  /** An X GIF: publishers present it as a looping, silent animation where they can, not as a clip. */
  animated?: boolean;
}

/** One prepared attachment; `mimeType` tells an image (bytes in memory) from a video (file on disk). */
export type PreparedMedia = PreparedImage | PreparedVideo;

export interface InlineButton {
  text: string;
  data: string;
}

export interface PublishPart {
  key: string;
  sourcePostId: string;
  text: string;
  /** Explicit mapped mentions only; never inferred from arbitrary @text. */
  mentions?: TextMention[];
  /** Source metadata for native creation; original votes are never seeded into the new poll. */
  poll?: PollSnapshot;
  /** Source warning, separate from the body so publishers can apply native CW or a length-budgeted prefix. */
  cw?: string;
  sensitive?: boolean;
  /** Preserve known source categories; publishers use the configured fallback only when these are absent. */
  sensitiveLabels?: SensitiveLabel[];
  /**
   * Attachments in source order, images and transcoded videos alike (an X post may mix up to four).
   * Bluesky cannot mix them in one post, so its parts each carry one run of images or a single video.
   * Videos appear only when VIDEO_ENABLED and a downloadable source exists — X's HLS/blob video has no
   * direct URL, so those posts are held rather than reaching here.
   */
  media: PreparedMedia[];
  sourceUrl?: string;
  /** This destination's copy of the quoted X post, quoted natively (embed / renote / reply) instead of linked. */
  quote?: RemoteRef;
  /** The source's own time to publish under instead of now, for a post delivered long after it was written. */
  backdate?: string;
  isFooter?: boolean;
  /** Inline keyboard, one row of buttons, attached only by Telegram (e.g. the interactive reminder). */
  buttons?: InlineButton[];
  /**
   * Argon only: a whole X thread goes out as ONE 說說, each source post a section with its own media in
   * place. `text` and `media` still hold the joined text and every item, for the delivery record.
   */
  sections?: Array<{ text: string; media: PreparedMedia[] }>;
}

export interface RemoteRef {
  id: string;
  /** Telegram delivery time; older receipts fall back to the durable step's start time. */
  sentAt?: string;
  uri?: string;
  cid?: string;
  url?: string;
  messageIds?: number[];
  chatId?: string;
}

export interface PublishContext {
  parent?: RemoteRef;
  root?: RemoteRef;
  audience?: 'public' | 'private' | 'ops';
  idempotencyKey: string;
}

export interface Publisher {
  readonly destination: Destination;
  publish(part: PublishPart, context: PublishContext): Promise<RemoteRef>;
  /** Delete a copy this publisher made; one already gone counts as deleted. */
  retract?(ref: RemoteRef): Promise<void>;
}

/** A post re-read on X: 'gone' only on X's explicit "does not exist", 'edited' when a newer version replaced it. */
export type XPostState = { state: 'live' | 'gone' } | { state: 'edited'; latestId: string };

export interface Collector {
  readonly platform: Exclude<SourcePlatform, 'local'>;
  /**
   * Read the account's recent posts, newest first. `since` is the last successful fetch watermark
   * (ISO time); when set, the collector pages back until it reaches posts at/older than it — so a
   * snapshot is only `complete` when the whole gap since the last scan was covered. When unset
   * (first scan), the bounded page budget is the natural limit and the snapshot is a clean baseline.
   */
  collect(since?: string, signal?: AbortSignal): Promise<SourceSnapshot>;
  /** Whether one post still exists at the source; undefined when that cannot be told. Only X needs it. */
  postState?(id: string): Promise<XPostState | undefined>;
  close?(): Promise<void>;
}

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: Uint8Array | string;
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  // When false, a 3xx with a Location is returned verbatim (status + Location header) instead of
  // being followed. Used to read where a shortener (t.co) points without fetching the destination.
  followRedirects?: boolean;
}
export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: Uint8Array;
}
export interface Transport {
  request(url: string, options?: HttpOptions): Promise<HttpResponse>;
}

export interface Job {
  id: string;
  kind: 'publish' | 'reminder' | 'ops' | 'retract';
  aggregateId: string;
  destination: Destination;
  state: JobState;
  attempts: number;
  dueAt: string;
  error?: string;
}

export interface StoredPost {
  key: string;
  post: SourcePost;
  classification: Classification;
  reason: string;
  batchId?: string;
  firstSeenAt: string;
}

export interface Batch {
  id: string;
  platform: SourcePlatform;
  rootId: string;
  rootCreatedAt: string;
  cutoffAt: string;
  settleAt: string;
  state: 'open' | 'sealed' | 'review' | 'mirror' | 'ignored';
  reason: string;
}

export type ReminderState = 'offered' | 'awaiting_link' | 'declined' | 'linked';

export interface Reminder {
  messageId: number;
  chatId: string;
  aggregateId: string;
  mirrorId: string;
  state: ReminderState;
  xUrl?: string;
  revision: number;
  syncedRevision: number;
  editAfter?: string;
}

/**
 * A held X batch (`review` state) surfaced to the owner as an interactive Telegram message.
 * `offered` = buttons live; `awaiting_link` = the owner tapped 手動鏡像 and we wait for the reply
 * carrying the downstream mirror code(s); `approved` = sent to the downstream queue; `skipped`
 * and `mirrored` are the two terminal decisions. State changes edit the original Telegram
 * message, with back-off after a failed edit.
 */
export type ReviewNoticeState = 'offered' | 'awaiting_link' | 'approved' | 'skipped' | 'mirrored';

export interface ReviewNotice {
  batchId: string;
  chatId: string;
  messageId: number;
  state: ReviewNoticeState;
  /** Retry time after a failed Telegram edit. */
  editAfter?: string;
  at: string;
}

export interface EventRecord {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  entityId?: string;
}
