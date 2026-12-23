import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { normalizeMentionTarget, normalizeXHandle, type MentionTargets } from './mentions.js';
import { normalizeText, similarity } from './text.js';
import type { Batch, Classification, Destination, EventRecord, Job, JobState, Reminder, ReminderState, RemoteRef, ReviewNotice, ReviewNoticeState, SourcePlatform, SourcePost, StoredPost } from './types.js';

type Row = Record<string, unknown>;
const decode = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export const MIRROR_PENDING_MS = 72 * 3600_000;

/** Message and 說說 ids are small numbers that would collide with each other, so as sources they carry where they belong. */
export const telegramSource = (chatId: string | number, messageId: number): string => `${chatId}:${messageId}`;
const telegramSourceId = (id: string): { chatId: string; messageId: number } => ({ chatId: id.slice(0, id.lastIndexOf(':')), messageId: Number(id.slice(id.lastIndexOf(':') + 1)) });
export const argonSource = (id: number | string): string => `shuoshuo/${id}`;
export const argonPostId = (source: string): string => source.replace(/^shuoshuo\//, '');

/** Sort posts as written; X timestamps have 1s resolution, so ties break by original id. */
export function inWrittenOrder(a: SourcePost, b: SourcePost): number {
  const first = a.earlierVersions?.[0] ?? a.id, second = b.earlierVersions?.[0] ?? b.id;
  return a.createdAt.localeCompare(b.createdAt) || (a.platform === 'x' ? first.length - second.length : 0) || first.localeCompare(second);
}

const schema = `
  PRAGMA journal_mode=WAL;
  PRAGMA foreign_keys=ON;
  PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS posts (key TEXT PRIMARY KEY, platform TEXT NOT NULL, external_id TEXT NOT NULL, payload TEXT NOT NULL, classification TEXT NOT NULL, reason TEXT NOT NULL, batch_id TEXT, first_seen_at TEXT NOT NULL, checked_at TEXT, UNIQUE(platform,external_id));
  CREATE INDEX IF NOT EXISTS posts_batch ON posts(batch_id);
  CREATE TABLE IF NOT EXISTS batches (id TEXT PRIMARY KEY, platform TEXT NOT NULL, root_id TEXT NOT NULL, root_created_at TEXT NOT NULL, cutoff_at TEXT NOT NULL, settle_at TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS mirrors (id TEXT PRIMARY KEY, post_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, expires_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', matched_x_id TEXT);
  CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, aggregate_id TEXT NOT NULL, destination TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due_at TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, UNIQUE(kind,aggregate_id,destination));
  CREATE TABLE IF NOT EXISTS steps (job_id TEXT NOT NULL REFERENCES jobs(id), step_key TEXT NOT NULL, state TEXT NOT NULL, content TEXT NOT NULL, result TEXT, started_at TEXT NOT NULL, PRIMARY KEY(job_id,step_key));
  CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, entity_id TEXT);
  CREATE TABLE IF NOT EXISTS manual_x_links (mirror_id TEXT NOT NULL REFERENCES mirrors(id), x_id TEXT NOT NULL, PRIMARY KEY(mirror_id,x_id));
  CREATE TABLE IF NOT EXISTS native_copies (source_key TEXT NOT NULL, platform TEXT NOT NULL, copy_id TEXT NOT NULL, PRIMARY KEY(source_key,platform,copy_id));
  CREATE TABLE IF NOT EXISTS reminders (message_id INTEGER NOT NULL, chat_id TEXT NOT NULL, aggregate_id TEXT NOT NULL, mirror_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'offered', x_url TEXT, at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, synced_revision INTEGER NOT NULL DEFAULT 0, edit_after TEXT, PRIMARY KEY(chat_id,message_id));
  CREATE TABLE IF NOT EXISTS review_notices (batch_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'offered', synced_sig TEXT NOT NULL DEFAULT '', edit_after TEXT, at TEXT NOT NULL);
`;

export class Store {
  readonly db: DatabaseSync;
  constructor(private readonly path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    this.db.exec(schema);
    if (path !== ':memory:') chmodSync(path, 0o600);
  }

  private get(sql: string, ...args: SQLInputValue[]): Row | undefined { return this.db.prepare(sql).get(...args) as Row | undefined; }
  private all(sql: string, ...args: SQLInputValue[]): Row[] { return this.db.prepare(sql).all(...args) as Row[]; }
  private run(sql: string, ...args: SQLInputValue[]) { return this.db.prepare(sql).run(...args); }

  /** Exclusive SQLite lock on a sidecar file: kernel-released on crash and shared across containers. */
  acquireRuntimeLock(): () => void {
    const lock = new DatabaseSync(`${this.path}.lock`);
    try {
      lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
      chmodSync(`${this.path}.lock`, 0o600);
    } catch (error) {
      lock.close();
      if ((error as { errcode?: number }).errcode !== 5) throw error;
      throw new Error('DATA_DIR is already in use; stop the service before running another CLI command');
    }
    return () => { if (lock.isOpen) lock.close(); };
  }

  close(): void { this.db.close(); }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  setting<T>(key: string, fallback: T): T {
    const row = this.get('SELECT value FROM settings WHERE key=?', key);
    return row ? decode<T>(row.value) : fallback;
  }
  setSetting(key: string, value: unknown): void {
    this.run('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', key, JSON.stringify(value));
  }

  mentionMapping(handle: string): MentionTargets { return this.setting<MentionTargets>(`mention:x:${normalizeXHandle(handle)}`, {}); }
  mentionMappings(): Map<string, MentionTargets> {
    return new Map(this.all("SELECT key,value FROM settings WHERE key GLOB 'mention:x:*' ORDER BY key")
      .map(r => [String(r.key).slice('mention:x:'.length), decode<MentionTargets>(r.value)]));
  }
  setMentionMapping(handle: string, patch: Partial<Record<Destination, string | null>>): MentionTargets {
    const key = `mention:x:${normalizeXHandle(handle)}`;
    if (!Object.keys(patch).length) throw new Error('請至少提供一個平台 ID。');
    return this.transaction(() => {
      const mapping = this.setting<MentionTargets>(key, {});
      for (const [destination, value] of Object.entries(patch)) {
        if (value === null) delete mapping[destination as Destination];
        else if (typeof value === 'string') mapping[destination as Destination] = normalizeMentionTarget(destination, value);
        else throw new Error('平台 ID 必須是文字。');
      }
      if (Object.keys(mapping).length) this.setSetting(key, mapping);
      else this.run('DELETE FROM settings WHERE key=?', key);
      return mapping;
    });
  }
  deleteMentionMapping(handle: string): boolean {
    return Number(this.run('DELETE FROM settings WHERE key=?', `mention:x:${normalizeXHandle(handle)}`).changes) > 0;
  }

  event(level: EventRecord['level'], message: string, entityId?: string): void {
    this.run('INSERT INTO events(at,level,message,entity_id) VALUES(?,?,?,?)', new Date().toISOString(), level, message, entityId || null);
  }
  events(limit = 100): EventRecord[] {
    return this.all('SELECT at,level,message,entity_id FROM events ORDER BY id DESC LIMIT ?', limit)
      .map(r => ({ at: String(r.at), level: r.level as EventRecord['level'], message: String(r.message), entityId: r.entity_id ? String(r.entity_id) : undefined }));
  }
  maxEventId(): number { return Number(this.get('SELECT COALESCE(MAX(id),0) AS id FROM events')?.id ?? 0); }
  errorEventsAfter(afterId: number, limit = 20): Array<{ id: number; at: string; message: string; entityId?: string }> {
    return this.all("SELECT id,at,message,entity_id FROM events WHERE level='error' AND id>? ORDER BY id ASC LIMIT ?", afterId, limit)
      .map(r => ({ id: Number(r.id), at: String(r.at), message: String(r.message), entityId: r.entity_id ? String(r.entity_id) : undefined }));
  }

  static postKey(platform: SourcePlatform, id: string): string { return `${platform}:${id}`; }
  addPost(post: SourcePost, classification: Classification, reason: string, now: string, batchId?: string): boolean {
    return Number(this.run('INSERT OR IGNORE INTO posts(key,platform,external_id,payload,classification,reason,batch_id,first_seen_at) VALUES(?,?,?,?,?,?,?,?)',
      Store.postKey(post.platform, post.id), post.platform, post.id, JSON.stringify(post), classification, reason, batchId || null, now).changes) > 0;
  }
  private postRow(r: Row): StoredPost {
    return { key: String(r.key), post: decode<SourcePost>(r.payload), classification: r.classification as Classification,
      reason: String(r.reason), batchId: r.batch_id ? String(r.batch_id) : undefined, firstSeenAt: String(r.first_seen_at) };
  }
  getPost(platform: SourcePlatform, id: string): StoredPost | undefined {
    const r = this.get('SELECT * FROM posts WHERE platform=? AND external_id=?', platform, id);
    return r && this.postRow(r);
  }
  postByKey(key: string): StoredPost | undefined {
    const r = this.get('SELECT * FROM posts WHERE key=?', key);
    return r && this.postRow(r);
  }
  updatePost(key: string, classification: Classification, reason: string): void {
    this.run('UPDATE posts SET classification=?,reason=? WHERE key=?', classification, reason, key);
  }
  refreshPost(key: string, post: SourcePost, reason: string): void {
    this.run('UPDATE posts SET payload=?,reason=? WHERE key=?', JSON.stringify(post), reason, key);
  }
  telegramPostsToRecheck(now: string, platform: Destination = 'x'): StoredPost[] {
    const t = Date.parse(now);
    // Final check from hour 47 before Telegram's 48-hour bot deletion window closes.
    return this.all(`SELECT p.* FROM steps s JOIN jobs j ON j.id=s.job_id
      JOIN posts p ON p.platform=? AND p.external_id=json_extract(s.content,'$.sourcePostId')
      WHERE p.classification='ready' AND j.kind='publish' AND j.destination='telegram'
      AND s.state IN ('succeeded','editing') AND s.result IS NOT NULL
      AND json_array_length(json_extract(s.result,'$.messageIds'))>0
      AND COALESCE(json_extract(s.result,'$.sentAt'),s.started_at)<=?
      AND COALESCE(json_extract(s.result,'$.sentAt'),s.started_at)>?
      AND (p.checked_at IS NULL OR julianday(p.checked_at)<julianday(COALESCE(json_extract(s.result,'$.sentAt'),s.started_at))+47.0/24)
      GROUP BY p.key ORDER BY MIN(COALESCE(json_extract(s.result,'$.sentAt'),s.started_at))`,
      platform, new Date(t - 47 * 3600_000).toISOString(), new Date(t - 48 * 3600_000).toISOString()).map(r => this.postRow(r));
  }
  /** `unanswered` holds when a platform last gave no answer for a post, so posts it never answers for cannot fill every scan. */
  postsToRecheck(now: string, limit = 5, unanswered: ReadonlyMap<string, number> = new Map(), platform: Destination = 'x'): StoredPost[] {
    const t = Date.parse(now);
    const urgent = this.telegramPostsToRecheck(now, platform);
    const urgentKeys = new Set(urgent.map(p => p.key));
    const regular = this.all(`SELECT * FROM posts WHERE platform=? AND batch_id IS NOT NULL AND first_seen_at>=? AND (classification='ready'
      OR (classification IN ('unsupported','mirror_review') AND batch_id IN (SELECT id FROM batches WHERE state='review')))
      ORDER BY checked_at IS NOT NULL, checked_at`, platform, new Date(t - 30 * 86400_000).toISOString())
      .map(r => ({ checked: r.checked_at ? Date.parse(String(r.checked_at)) : undefined, stored: this.postRow(r) }))
      .filter(({ checked, stored }) => !urgentKeys.has(stored.key)
        && (checked === undefined || t - checked >= Math.max(5 * 60_000, (t - Date.parse(stored.post.createdAt)) / 10)))
      .sort((a, b) => (unanswered.get(a.stored.key) ?? 0) - (unanswered.get(b.stored.key) ?? 0))
      .slice(0, limit).map(({ stored }) => stored);
    return [...urgent, ...regular];
  }
  collectingPosts(now: string, platform: Destination = 'x'): StoredPost[] {
    return this.all("SELECT p.* FROM posts p JOIN batches b ON b.id=p.batch_id WHERE (b.state='open' OR (b.state='review' AND b.settle_at>=?)) AND p.platform=? AND p.classification<>'deleted' ORDER BY b.state",
      new Date(Date.parse(now) - 3600_000).toISOString(), platform).map(r => this.postRow(r));
  }
  markChecked(key: string, now: string): void { this.run('UPDATE posts SET checked_at=? WHERE key=?', now, key); }
  posts(limit = 100): StoredPost[] { return this.all('SELECT * FROM posts ORDER BY first_seen_at DESC, key DESC LIMIT ?', limit).map(r => this.postRow(r)); }
  batchPosts(id: string): StoredPost[] { return this.all('SELECT * FROM posts WHERE batch_id=?', id).map(r => this.postRow(r)).sort((a, b) => inWrittenOrder(a.post, b.post)); }
  forget(stored: StoredPost): void {
    if (!stored.batchId) { this.run('DELETE FROM posts WHERE key=?', stored.key); return; }
    this.run('DELETE FROM posts WHERE batch_id=?', stored.batchId);
    this.run('DELETE FROM batches WHERE id=?', stored.batchId);
  }

  addBatch(b: Batch): void {
    this.run('INSERT OR IGNORE INTO batches VALUES(?,?,?,?,?,?,?,?)', b.id, b.platform, b.rootId, b.rootCreatedAt, b.cutoffAt, b.settleAt, b.state, b.reason);
  }
  private batchRow(r: Row): Batch {
    return { id: String(r.id), platform: r.platform as SourcePlatform, rootId: String(r.root_id), rootCreatedAt: String(r.root_created_at),
      cutoffAt: String(r.cutoff_at), settleAt: String(r.settle_at), state: r.state as Batch['state'], reason: String(r.reason) };
  }
  getBatch(id: string): Batch | undefined { const r = this.get('SELECT * FROM batches WHERE id=?', id); return r && this.batchRow(r); }
  batches(limit = 100): Batch[] { return this.all('SELECT * FROM batches ORDER BY root_created_at DESC LIMIT ?', limit).map(r => this.batchRow(r)); }
  openBatches(): Batch[] { return this.all("SELECT * FROM batches WHERE state='open'").map(r => this.batchRow(r)); }
  heldBatches(limit = 200): Batch[] { return this.all("SELECT * FROM batches WHERE state IN ('review','open') ORDER BY root_created_at DESC LIMIT ?", limit).map(r => this.batchRow(r)); }
  scheduledBatches(limit = 100): Array<Batch & { dueAt: string; destinations: Destination[] }> {
    return this.all(`SELECT b.*, MIN(j.due_at) AS due_at, json_group_array(j.destination) AS destinations FROM batches b
      JOIN jobs j ON j.aggregate_id=b.id AND j.kind='publish' AND j.state='pending'
      WHERE b.platform='local' AND b.state='sealed'
      AND NOT EXISTS (SELECT 1 FROM jobs d WHERE d.aggregate_id=b.id AND d.kind='publish' AND d.state IN ('running','succeeded','unknown'))
      GROUP BY b.id ORDER BY due_at LIMIT ?`, limit)
      .map(r => ({ ...this.batchRow(r), dueAt: String(r.due_at), destinations: decode<Destination[]>(r.destinations) }));
  }
  deliveredBatches(batchId?: string): Array<Batch & { destinations: Destination[] }> {
    return this.all(`SELECT b.*, json_group_array(j.destination) AS destinations FROM batches b
      JOIN jobs j ON j.aggregate_id=b.id AND j.kind='publish'
      WHERE b.platform<>'local' AND b.state='sealed' AND (? IS NULL OR b.id=?)
      AND EXISTS (SELECT 1 FROM posts p WHERE p.batch_id=b.id AND p.classification<>'deleted')
      GROUP BY b.id HAVING SUM(j.state='succeeded')>0 ORDER BY b.root_created_at DESC`, batchId ?? null, batchId ?? null)
      .map(r => ({ ...this.batchRow(r), destinations: decode<Destination[]>(r.destinations) }));
  }
  /** Batches the owner can still withdraw: published, with a copy standing somewhere. */
  batchesWithCopies(): Set<string> {
    return new Set(this.all("SELECT DISTINCT j.aggregate_id FROM jobs j JOIN steps s ON s.job_id=j.id JOIN batches b ON b.id=j.aggregate_id WHERE j.kind='publish' AND b.state='sealed' AND s.state IN ('succeeded','stale','editing') AND s.result IS NOT NULL").map(r => String(r.aggregate_id)));
  }
  renameBatch(id: string, next: string, rootId: string): void {
    this.run('UPDATE batches SET id=?,root_id=? WHERE id=?', next, rootId, id);
    this.run('UPDATE posts SET batch_id=? WHERE batch_id=?', next, id);
    this.run("UPDATE jobs SET aggregate_id=? WHERE aggregate_id=? AND kind<>'retract'", next, id);
    this.run('UPDATE review_notices SET batch_id=? WHERE batch_id=?', next, id);
    this.run('UPDATE native_copies SET source_key=? WHERE source_key=?', next, id);
    this.run("UPDATE OR IGNORE mirrors SET id='mirror:'||?,post_key=? WHERE post_key=? AND state='pending'", next, next, id);
    this.run('UPDATE settings SET key=? WHERE key=?', `review_choices:${next}`, `review_choices:${id}`);
  }
  newerVersion(postId: string): StoredPost | undefined {
    const r = this.get("SELECT * FROM posts WHERE platform='x' AND instr(payload,'\"earlierVersions\"')>0 AND EXISTS (SELECT 1 FROM json_each(payload,'$.earlierVersions') WHERE value=?) ORDER BY length(external_id) DESC, external_id DESC LIMIT 1", postId);
    return r && this.postRow(r);
  }
  updateBatch(id: string, state: Batch['state'], reason: string): void { this.run('UPDATE batches SET state=?,reason=? WHERE id=?', state, reason, id); }

  addMirror(post: SourcePost, now: string): string {
    const key = Store.postKey(post.platform, post.id), id = `mirror:${key}`;
    this.run('INSERT OR IGNORE INTO mirrors(id,post_key,payload,expires_at) VALUES(?,?,?,?)', id, key, JSON.stringify(post), new Date(Date.parse(now) + MIRROR_PENDING_MS).toISOString());
    return id;
  }
  /** Rewrite a waiting mirror once its thread has grown. */
  updateMirror(key: string, post: SourcePost): void { this.run("UPDATE mirrors SET payload=? WHERE post_key=? AND state='pending'", JSON.stringify(post), key); }
  /** Posts the owner may have copied by hand to `platform`: everything written elsewhere that has no known copy there yet. */
  mirrors(now: string, platform: SourcePlatform = 'x'): Array<{ id: string; post: SourcePost; expired: boolean }> {
    const threshold = new Date(Date.parse(now) - 7 * 86400_000).toISOString();
    return this.all(`SELECT * FROM mirrors m WHERE (state='pending' OR (state='matched' AND ?<>'x')) AND expires_at >= ? AND post_key NOT GLOB ?
      AND NOT EXISTS (SELECT 1 FROM native_copies c WHERE c.source_key=m.post_key AND c.platform=?)`, platform, threshold, `${platform}:*`, platform)
      .map(r => ({ id: String(r.id), post: decode<SourcePost>(r.payload), expired: String(r.expires_at) < now }));
  }
  matchMirror(id: string, copyId: string, platform: SourcePlatform = 'x'): void {
    const mirror = this.get('SELECT post_key FROM mirrors WHERE id=?', id);
    if (!mirror) throw new Error('Mirror not found');
    this.run('INSERT OR IGNORE INTO native_copies(source_key,platform,copy_id) VALUES(?,?,?)', String(mirror.post_key), platform, copyId);
    if (platform !== 'x') return;
    this.run('INSERT OR IGNORE INTO manual_x_links(mirror_id,x_id) VALUES(?,?)', id, copyId);
    this.run("UPDATE mirrors SET state='matched',matched_x_id=? WHERE id=?", copyId, id);
  }
  /** Platforms the owner already posted this to by hand. */
  nativeCopyPlatforms(sourceKey: string): Set<string> {
    return new Set(this.all('SELECT DISTINCT platform FROM native_copies WHERE source_key=?', sourceKey).map(r => String(r.platform)));
  }
  dropPendingMirror(postKey: string): void { this.run("DELETE FROM mirrors WHERE post_key=? AND state='pending'", postKey); }
  mirrorMatchesXId(xId: string): boolean { return Boolean(this.get('SELECT 1 FROM manual_x_links WHERE x_id=? LIMIT 1', xId)); }
  getMirror(id: string, now: string): { id: string; post: SourcePost; expired: boolean; state: string } | undefined {
    const r = this.get('SELECT * FROM mirrors WHERE id=? AND expires_at >= ?', id, new Date(Date.parse(now) - 7 * 86400_000).toISOString());
    return r && { id: String(r.id), post: decode<SourcePost>(r.payload), expired: String(r.expires_at) < now, state: String(r.state) };
  }

  armReminder(messageId: number, chatId: string, aggregateId: string, mirrorId: string, now: string): void {
    this.run("INSERT OR IGNORE INTO reminders(message_id,chat_id,aggregate_id,mirror_id,state,at) VALUES(?,?,?,?,'offered',?)", messageId, chatId, aggregateId, mirrorId, now);
  }
  private reminderRow(r: Row): Reminder {
    return { messageId: Number(r.message_id), chatId: String(r.chat_id), aggregateId: String(r.aggregate_id), mirrorId: String(r.mirror_id),
      state: r.state as ReminderState, xUrl: r.x_url ? String(r.x_url) : undefined, revision: Number(r.revision),
      syncedRevision: Number(r.synced_revision), editAfter: r.edit_after ? String(r.edit_after) : undefined };
  }
  getReminder(messageId: number, chatId: string): Reminder | undefined {
    const r = this.get('SELECT * FROM reminders WHERE message_id=? AND chat_id=?', messageId, chatId);
    return r && this.reminderRow(r);
  }
  remindersNeedingEdit(now: string): Reminder[] {
    return this.all('SELECT * FROM reminders WHERE revision>synced_revision AND (edit_after IS NULL OR edit_after<=?) ORDER BY at LIMIT 20', now).map(r => this.reminderRow(r));
  }
  pendingReminders(chatId: string): Reminder[] {
    return this.all("SELECT * FROM reminders WHERE chat_id=? AND state IN ('offered','awaiting_link') ORDER BY at LIMIT 20", chatId).map(r => this.reminderRow(r));
  }
  closeReminders(aggregateId: string): void {
    this.run("UPDATE reminders SET state='declined',revision=revision+1,edit_after=NULL WHERE aggregate_id=? AND state IN ('offered','awaiting_link')", aggregateId);
  }
  setReminderState(messageId: number, chatId: string, state: ReminderState, xUrl?: string): void {
    this.run('UPDATE reminders SET state=?,x_url=COALESCE(?,x_url),revision=revision+1,edit_after=NULL WHERE message_id=? AND chat_id=?', state, xUrl || null, messageId, chatId);
  }
  reminderEdited(r: Reminder): void {
    this.run('UPDATE reminders SET synced_revision=MAX(synced_revision,?),edit_after=NULL WHERE message_id=? AND chat_id=?', r.revision, r.messageId, r.chatId);
  }
  deferReminderEdit(r: Reminder, after: string): void {
    this.run('UPDATE reminders SET edit_after=? WHERE message_id=? AND chat_id=? AND revision=?', after, r.messageId, r.chatId, r.revision);
  }

  armReviewNotice(batchId: string, chatId: string, messageId: number, now: string): void {
    this.run("INSERT OR IGNORE INTO review_notices(batch_id,chat_id,message_id,state,at) VALUES(?,?,?,'offered',?)", batchId, chatId, messageId, now);
  }
  private reviewNoticeRow(r: Row): ReviewNotice {
    return { batchId: String(r.batch_id), chatId: String(r.chat_id), messageId: Number(r.message_id),
      state: r.state as ReviewNoticeState, editAfter: r.edit_after ? String(r.edit_after) : undefined, at: String(r.at) };
  }
  hasReviewNotice(batchId: string): boolean {
    return Boolean(this.get('SELECT 1 FROM review_notices WHERE batch_id=? LIMIT 1', batchId)
      || this.get("SELECT 1 FROM jobs WHERE kind='ops' AND aggregate_id=? LIMIT 1", batchId));
  }
  getReviewNotice(messageId: number, chatId: string): ReviewNotice | undefined {
    const r = this.get('SELECT * FROM review_notices WHERE message_id=? AND chat_id=?', messageId, chatId);
    return r && this.reviewNoticeRow(r);
  }
  setReviewNoticeState(batchId: string, state: ReviewNoticeState): void {
    this.run("UPDATE review_notices SET state=?,synced_sig='',edit_after=NULL WHERE batch_id=? AND state<>?", state, batchId, state);
    if (state === 'offered') this.refreshReviewNotice(batchId);
  }
  /** Have an open notice shown again with its current text and buttons. */
  refreshReviewNotice(batchId: string): void {
    this.run("UPDATE review_notices SET synced_sig='refresh',edit_after=NULL WHERE batch_id=? AND state='offered'", batchId);
  }
  settleReviewNotices(): void {
    this.run(`UPDATE review_notices SET synced_sig='',edit_after=NULL,
      state=(SELECT CASE b.state WHEN 'sealed' THEN 'approved' WHEN 'mirror' THEN 'mirrored' ELSE 'skipped' END FROM batches b WHERE b.id=review_notices.batch_id)
      WHERE state IN ('offered','awaiting_link') AND batch_id IN (SELECT id FROM batches WHERE state IN ('sealed','mirror','ignored'))`);
  }
  reviewNoticeSynced(n: ReviewNotice): void {
    this.run('UPDATE review_notices SET synced_sig=?,edit_after=NULL WHERE batch_id=? AND state=?', n.state, n.batchId, n.state);
  }
  deferReviewNoticeEdit(n: ReviewNotice, after: string): void {
    this.run('UPDATE review_notices SET edit_after=? WHERE batch_id=? AND state=?', after, n.batchId, n.state);
  }
  reviewNoticesNeedingEdit(now: string): ReviewNotice[] {
    return this.all("SELECT * FROM review_notices WHERE (CASE state WHEN 'offered' THEN synced_sig='refresh' ELSE synced_sig<>state END) AND (edit_after IS NULL OR edit_after<=?) ORDER BY at LIMIT 20", now).map(r => this.reviewNoticeRow(r));
  }

  enqueue(kind: Job['kind'], aggregateId: string, destination: Destination, now: string, dueAt = now): string {
    const existing = this.get('SELECT id FROM jobs WHERE kind=? AND aggregate_id=? AND destination=?', kind, aggregateId, destination);
    if (existing) return String(existing.id);
    const id = randomUUID();
    this.run("INSERT INTO jobs(id,kind,aggregate_id,destination,state,due_at,created_at) VALUES(?,?,?,?,'pending',?,?)", id, kind, aggregateId, destination, dueAt, now);
    return id;
  }
  private jobRow(r: Row): Job {
    return { id: String(r.id), kind: r.kind as Job['kind'], aggregateId: String(r.aggregate_id), destination: r.destination as Destination,
      state: r.state as JobState, attempts: Number(r.attempts), dueAt: String(r.due_at), error: r.error ? String(r.error) : undefined };
  }
  getJob(id: string): Job | undefined { const r = this.get('SELECT * FROM jobs WHERE id=?', id); return r && this.jobRow(r); }
  jobsForAggregate(id: string): Job[] { return this.all('SELECT * FROM jobs WHERE aggregate_id=?', id).map(r => this.jobRow(r)); }
  hasDeliveryEvidence(jobId: string, sourcePostId?: string): boolean {
    return Boolean(this.get("SELECT 1 FROM steps WHERE job_id=? AND state IN ('started','succeeded','stale','editing') AND (? IS NULL OR json_extract(content,'$.sourcePostId')=?) LIMIT 1",
      jobId, sourcePostId ?? null, sourcePostId ?? null));
  }
  jobs(limit = 100): Job[] { return this.all('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?', limit).map(r => this.jobRow(r)); }
  visibleJobs(limit = 100): Job[] {
    const seen = new Set<string>();
    const attention = this.all("SELECT * FROM jobs WHERE state IN ('failed','unknown','review') ORDER BY created_at DESC LIMIT 200").map(r => this.jobRow(r));
    return [...attention, ...this.jobs(limit)].filter(j => !seen.has(j.id) && Boolean(seen.add(j.id)));
  }
  telegramDeleteBy(sourcePostId: string): string | undefined {
    const r = this.get(`SELECT MIN(COALESCE(json_extract(s.result,'$.sentAt'),s.started_at)) AS at FROM steps s JOIN jobs j ON j.id=s.job_id
      WHERE j.kind='publish' AND j.destination='telegram' AND s.state IN ('succeeded','editing') AND s.result IS NOT NULL AND json_extract(s.content,'$.sourcePostId')=?`, sourcePostId);
    return r?.at ? new Date(Date.parse(String(r.at)) + 48 * 3600_000).toISOString() : undefined;
  }
  telegramDeletionFailures(): Job[] {
    return this.all("SELECT * FROM jobs WHERE kind='retract' AND destination='telegram' AND state IN ('failed','review','unknown') ORDER BY created_at").map(r => this.jobRow(r));
  }
  dueJobs(now: string, paused = false): Job[] {
    return this.all(`SELECT * FROM jobs WHERE state='pending' AND due_at<=? ${paused ? "AND kind IN ('retract','ops') " : ''}ORDER BY kind='retract' DESC,due_at,created_at,rowid LIMIT 20`, now).map(r => this.jobRow(r));
  }
  claimJob(id: string): boolean { return Number(this.run("UPDATE jobs SET state='running',attempts=attempts+1 WHERE id=? AND state='pending'", id).changes) === 1; }
  updateJob(id: string, state: JobState, error?: string, dueAt?: string): void {
    this.run('UPDATE jobs SET state=?,error=?,due_at=COALESCE(?,due_at) WHERE id=?', state, error || null, dueAt || null, id);
  }
  requeueJob(id: string, now: string): void {
    this.run("UPDATE jobs SET state='pending',error=NULL,due_at=?,attempts=0 WHERE id=?", now, id);
  }
  recoverInterrupted(): void {
    this.run("UPDATE jobs SET state='unknown',error='Process stopped during delivery; reconcile before retry' WHERE state='running'");
  }

  getStep(jobId: string, key: string): { state: string; content: string; result?: RemoteRef } | undefined {
    const r = this.get('SELECT * FROM steps WHERE job_id=? AND step_key=?', jobId, key);
    return r && { state: String(r.state), content: String(r.content), result: r.result ? decode<RemoteRef>(r.result) : undefined };
  }
  beginStep(jobId: string, key: string, content: unknown, now: string): void {
    this.run("INSERT INTO steps VALUES(?,?,'started',?,NULL,?) ON CONFLICT(job_id,step_key) DO UPDATE SET state='started',content=excluded.content,started_at=excluded.started_at", jobId, key, JSON.stringify(content), now);
  }
  deliveredStep(aggregateId: string, destination: Destination, key: string): RemoteRef | undefined {
    const r = this.get("SELECT s.result FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.kind='publish' AND j.aggregate_id=? AND j.destination=? AND s.step_key=? AND s.state IN ('succeeded','editing') AND s.result IS NOT NULL", aggregateId, destination, key);
    return r && decode<RemoteRef>(r.result);
  }
  deliveredCopies(sourcePostId: string, destination?: Destination): Array<{ jobId: string; key: string; destination: Destination; ref: RemoteRef }> {
    return this.all("SELECT s.job_id,s.step_key,j.destination,s.result FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.kind='publish' AND s.state IN ('succeeded','stale','editing') AND s.result IS NOT NULL AND json_extract(s.content,'$.sourcePostId')=? AND (? IS NULL OR j.destination=?)",
      sourcePostId, destination ?? null, destination ?? null)
      .map(r => ({ jobId: String(r.job_id), key: String(r.step_key), destination: r.destination as Destination, ref: decode<RemoteRef>(r.result) }));
  }
  sentSteps(jobId: string): Array<{ rowid: number; state: string; sourcePostId: string; ref?: RemoteRef; outdated: boolean }> {
    return this.all(`SELECT s.rowid AS id,s.state,s.result,json_extract(s.content,'$.sourcePostId') AS source,(EXISTS (SELECT 1 FROM posts p WHERE p.platform='x' AND p.reason='x_edit_replaced'
      AND (p.external_id=json_extract(s.content,'$.sourcePostId') OR p.external_id IN (SELECT value FROM json_each(s.content,'$.covers'))))) AS outdated
      FROM steps s WHERE s.job_id=? AND s.step_key NOT GLOB 'old:*' ORDER BY s.started_at,s.rowid`, jobId)
      .map(r => ({ rowid: Number(r.id), state: String(r.state), sourcePostId: String(r.source), ref: r.result ? decode<RemoteRef>(r.result) : undefined, outdated: Boolean(r.outdated) }));
  }
  supersedeSteps(edits: Array<{ rowid: number; key: string; sourcePostId: string }>, replaced: number[]): void {
    this.transaction(() => {
      for (const id of replaced) this.run("UPDATE steps SET step_key='old:'||rowid||':'||step_key,state=CASE WHEN state IN ('succeeded','editing') THEN 'stale' ELSE state END WHERE rowid=?", id);
      for (const { rowid, key, sourcePostId } of edits) this.run("UPDATE steps SET step_key=?,state='editing',content=json_set(content,'$.sourcePostId',?) WHERE rowid=?", key, sourcePostId, rowid);
    });
  }
  finishEdit(jobId: string, key: string, content: unknown, ref: RemoteRef): void {
    this.run("UPDATE steps SET state='succeeded',content=?,result=? WHERE job_id=? AND step_key=?", JSON.stringify(content), JSON.stringify(ref), jobId, key);
  }
  staleCopies(jobId: string): Array<{ jobId: string; key: string; ref: RemoteRef }> {
    return this.all("SELECT step_key,result FROM steps WHERE job_id=? AND state='stale' ORDER BY started_at DESC,rowid DESC", jobId)
      .map(r => ({ jobId, key: String(r.step_key), ref: decode<RemoteRef>(r.result) }));
  }
  timesSuperseded(jobId: string, key: string): number {
    return Number(this.get("SELECT COUNT(*) AS n FROM steps WHERE job_id=? AND step_key GLOB 'old:*:'||?", jobId, key)?.n);
  }
  retractStep(jobId: string, key: string): void { this.run("UPDATE steps SET state='retracted' WHERE job_id=? AND step_key=?", jobId, key); }
  finishStep(jobId: string, key: string, ref: RemoteRef): void { this.run("UPDATE steps SET state='succeeded',result=? WHERE job_id=? AND step_key=?", JSON.stringify(ref), jobId, key); }
  rejectStep(jobId: string, key: string): void { this.run("UPDATE steps SET state='rejected' WHERE job_id=? AND step_key=?", jobId, key); }
  discardStartedSteps(jobId: string): number { return Number(this.run("UPDATE steps SET state='rejected' WHERE job_id=? AND state='started'", jobId).changes); }
  hasPreviewReceipt(jobId: string): boolean { return Boolean(this.get("SELECT 1 FROM steps WHERE job_id=? AND result LIKE '%preview:%' LIMIT 1", jobId)); }

  /**
   * Whether a post is a copy this program made. `pending` means a delivery to that platform is in flight right now, so the
   * post may be that copy with its id not recorded yet; it must be looked at again later, never synced on a guess.
   */
  outbound(post: SourcePost): 'known' | 'pending' | 'possible' | undefined {
    const { platform } = post;
    if (platform === 'telegram') {
      const { chatId, messageId } = telegramSourceId(post.id);
      return this.get("SELECT 1 FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.destination='telegram' AND json_extract(s.result,'$.chatId')=? AND EXISTS (SELECT 1 FROM json_each(s.result,'$.messageIds') WHERE value=?) LIMIT 1", chatId, messageId) ? 'known' : undefined;
    }
    const ids = [post.id, ...post.earlierVersions ?? []].map(id => platform === 'argon' ? argonPostId(id) : id);
    if (ids.some(id => this.get("SELECT 1 FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.destination=? AND s.result IS NOT NULL AND (json_extract(s.result,'$.id')=? OR json_extract(s.result,'$.uri')=?) LIMIT 1", platform, id, id))) return 'known';
    const started = this.all("SELECT s.content,j.state FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.destination=? AND s.state='started'", platform);
    const text = normalizeText(post.text);
    if (started.some(r => {
      const sent = normalizeText(decode<{ text: string }>(r.content).text);
      return sent === text || (Boolean(sent && text) && (sent.includes(text) || text.includes(sent) || similarity(sent, text) >= 0.6));
    })) return 'possible';
    return started.some(r => r.state === 'running') ? 'pending' : undefined;
  }
  deliveriesSince(destination: Destination, since: string): number {
    return Number(this.get("SELECT COUNT(*) AS n FROM steps s JOIN jobs j ON j.id=s.job_id WHERE j.kind='publish' AND j.destination=? AND s.started_at>=? AND s.state<>'rejected'", destination, since)?.n);
  }
  syncedBatchesSince(since: string): number {
    return Number(this.get("SELECT COUNT(DISTINCT aggregate_id) AS n FROM jobs WHERE kind='publish' AND created_at>=? AND aggregate_id NOT GLOB 'local:*'", since)?.n);
  }

  prune(now: string, eventDays = 30, keepEvents = 500): { events: number; settings: number } {
    return this.transaction(() => {
      const before = new Date(Date.parse(now) - eventDays * 86400_000).toISOString();
      const events = Number(this.run('DELETE FROM events WHERE at<? AND id<=(SELECT COALESCE(MAX(id),0)-? FROM events)', before, keepEvents).changes);
      const plans = Number(this.run(`DELETE FROM settings WHERE key GLOB 'mention-plan:*' AND substr(key,${'mention-plan:'.length + 1}) IN (SELECT id FROM jobs WHERE state IN ('succeeded','cancelled') AND created_at<?)`, before).changes);
      const stuck = Number(this.run(`DELETE FROM settings WHERE key GLOB 'seal_stuck:*' AND substr(key,${'seal_stuck:'.length + 1}) IN (SELECT id FROM batches WHERE state<>'open')`).changes);
      const choices = Number(this.run(`DELETE FROM settings WHERE key GLOB 'review_choices:*' AND substr(key,${'review_choices:'.length + 1}) NOT IN (SELECT id FROM batches WHERE state IN ('review','open'))`).changes);
      return { events, settings: plans + stuck + choices };
    });
  }
  mediaInUse(): Set<string> {
    return new Set(this.all(`SELECT payload FROM posts WHERE platform IN ('local','telegram') AND (batch_id IN (SELECT aggregate_id FROM jobs WHERE kind='publish' AND state NOT IN ('succeeded','cancelled'))
      OR batch_id IN (SELECT id FROM batches WHERE state IN ('open','review')))`)
      .flatMap(r => decode<SourcePost>(r.payload).attachments.map(a => a.path).filter((p): p is string => Boolean(p))));
  }
}
