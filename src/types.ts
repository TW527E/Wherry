export const PLATFORMS = ['x', 'bluesky', 'sharkey', 'telegram', 'argon'] as const;
/** Every platform can be read from and written to; `local` posts come from the scheduler. */
export type Destination = (typeof PLATFORMS)[number];
export type SourcePlatform = Destination | 'local';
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
  expiresAt?: string;
  expiresAtEstimated?: boolean;
  totalVotes?: number;
  totalVotesText?: string;
  statusText?: string;
}

export interface TextRange { start: number; end: number }
export interface TextLink extends TextRange { url: string }
export interface TextMention extends TextRange { handle: string; did?: string }

export interface QuotedPost {
  author: string;
  text: string;
  sensitive?: boolean;
  attachments: Attachment[];
}

export interface SourcePost {
  platform: SourcePlatform;
  id: string;
  authorId: string;
  createdAt: string;
  text: string;
  mentions?: TextMention[];
  url?: string;
  /** X gives every edit a new id: replaced version ids, oldest first. */
  earlierVersions?: string[];
  replyToId?: string | null;
  replyToAuthorId?: string | null;
  relationKnown: boolean;
  visibility: 'public' | 'restricted' | 'unknown';
  repost?: boolean;
  quoteUrl?: string;
  quoted?: QuotedPost;
  poll?: boolean;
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
  /** Set only when complete=false due to page budget (never on structural failure) so the checkpoint advances. */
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
  path: string;
  mimeType: 'video/mp4';
  alt: string;
  width: number;
  height: number;
  durationSeconds: number;
  size: number;
  sha256: string;
  animated?: boolean;
}

export type PreparedMedia = PreparedImage | PreparedVideo;
export interface InlineButton { text: string; data?: string; url?: string }

export interface PartSection {
  text: string;
  links?: TextLink[];
  media: PreparedMedia[];
  quote?: { summary: string; text: string; media: PreparedMedia[]; link: { label: string; url: string } };
}

export interface PublishPart {
  key: string;
  sourcePostId: string;
  text: string;
  mentions?: TextMention[];
  links?: TextLink[];
  poll?: PollSnapshot;
  cw?: string;
  sensitive?: boolean;
  sensitiveLabels?: SensitiveLabel[];
  media: PreparedMedia[];
  sourceUrl?: string;
  /** Where the original lives, for the link back to it; X when absent. */
  sourceName?: string;
  quote?: RemoteRef;
  backdate?: string;
  isFooter?: boolean;
  buttons?: InlineButton[];
  sections?: PartSection[];
  covers?: string[];
}

export interface RemoteRef {
  id: string;
  /** Telegram delivery time; receipts from 5a0505b fall back to step.started_at. */
  sentAt?: string;
  uri?: string;
  cid?: string;
  url?: string;
  messageIds?: number[];
  chatId?: string;
  media?: Array<{ sha256: string; sensitive?: boolean; id?: string; url?: string }>;
}

export interface PublishContext {
  parent?: RemoteRef;
  root?: RemoteRef;
  audience?: 'public' | 'private';
  idempotencyKey: string;
}

export interface Publisher {
  readonly destination: Destination;
  publish(part: PublishPart, context: PublishContext): Promise<RemoteRef>;
  retract?(ref: RemoteRef): Promise<void>;
  edit?(ref: RemoteRef, part: PublishPart): Promise<RemoteRef>;
  editable?(ref: RemoteRef, part: PublishPart): boolean;
}

/** Only X gives an edited post a new id, so only X ever answers `edited`. */
export type XPostState = { state: 'live' | 'gone' } | { state: 'edited'; latestId: string };

export interface Collector {
  readonly platform: Exclude<SourcePlatform, 'local'>;
  collect(since?: string, signal?: AbortSignal): Promise<SourceSnapshot>;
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
  followRedirects?: boolean;
  /** Gives up on the request. */
  signal?: AbortSignal;
}

export interface HttpResponse { status: number; headers: Record<string, string>; body: Uint8Array }
export interface Transport { request(url: string, options?: HttpOptions): Promise<HttpResponse> }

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

export type ReviewNoticeState = 'offered' | 'awaiting_link' | 'approved' | 'skipped' | 'mirrored';

export interface ReviewNotice {
  batchId: string;
  chatId: string;
  messageId: number;
  state: ReviewNoticeState;
  editAfter?: string;
  at: string;
}

export interface EventRecord {
  at: string;
  level: 'info' | 'warn' | 'error';
  message: string;
  entityId?: string;
}
