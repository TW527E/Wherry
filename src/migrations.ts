import { rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

const hasColumn = (db: DatabaseSync, table: string, column: string): boolean => db.prepare(`PRAGMA table_info(${table})`).all().some(row => row.name === column);

const reminders = "CREATE TABLE IF NOT EXISTS reminders (message_id INTEGER NOT NULL, chat_id TEXT NOT NULL, aggregate_id TEXT NOT NULL, mirror_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'offered', x_url TEXT, at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, synced_revision INTEGER NOT NULL DEFAULT 0, edit_after TEXT, PRIMARY KEY(chat_id,message_id))";

/**
 * Step N brings a database from version N to N+1, inside a transaction; the version is SQLite's `user_version`.
 * To change the structure, append a step. Never edit one that has been released: databases that ran it will not run it again.
 */
const STEPS: Array<(db: DatabaseSync) => void> = [
  // Version 0 is an empty file, or any database from before versions were recorded, so this one looks before it changes anything.
  db => {
    db.exec(`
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
      CREATE TABLE IF NOT EXISTS review_notices (batch_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'offered', synced_sig TEXT NOT NULL DEFAULT '', edit_after TEXT, at TEXT NOT NULL);
      ${reminders};
    `);
    if (!hasColumn(db, 'posts', 'checked_at')) db.exec('ALTER TABLE posts ADD COLUMN checked_at TEXT');
    if (!hasColumn(db, 'reminders', 'revision')) {
      db.exec(`
        ALTER TABLE reminders RENAME TO reminders_legacy;
        ${reminders};
        INSERT INTO reminders(message_id,chat_id,aggregate_id,mirror_id,state,x_url,at,revision) SELECT message_id,chat_id,aggregate_id,mirror_id,state,x_url,at,state<>'offered' FROM reminders_legacy;
        DROP TABLE reminders_legacy;
      `);
    }
    // Without its link, a post the owner once copied to X by hand would be synced back out.
    db.exec('INSERT OR IGNORE INTO manual_x_links SELECT id,matched_x_id FROM mirrors WHERE matched_x_id IS NOT NULL');
  },
];

export const DATABASE_VERSION = STEPS.length;

export const databaseVersion = (db: DatabaseSync): number => Number(db.prepare('PRAGMA user_version').get()!.user_version);

function checkedVersion(db: DatabaseSync): number {
  const found = databaseVersion(db);
  if (found < 0 || found > DATABASE_VERSION) {
    throw new Error(`This database is version ${found}, but this Wherry only knows up to ${DATABASE_VERSION}. Update Wherry, or go back to a backup made before the upgrade`);
  }
  return found;
}

/** Bring a database up to date, holding `lock` so that no running service has its tables changed. One with data in it is copied first. */
export function migrate(db: DatabaseSync, path: string, lock: () => () => void): void {
  if (checkedVersion(db) === DATABASE_VERSION) return;
  const release = path === ':memory:' ? undefined : lock();
  let backup: string | undefined;
  try {
    // Another process may have finished the job just before we got the lock.
    const from = checkedVersion(db);
    if (from === DATABASE_VERSION) return;
    if (path !== ':memory:' && db.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
      const name = `${path}.v${from}-${new Date().toISOString().replace(/[-:]|\.\d+/g, '')}.bak`;
      // SQLite fills an empty file it is given, so the copy is private from the start.
      writeFileSync(name, '', { mode: 0o600, flag: 'wx' });
      backup = name;
      db.prepare('VACUUM INTO ?').run(backup);
    }
    db.exec('BEGIN IMMEDIATE');
    for (const step of STEPS.slice(from)) step(db);
    if (backup) db.prepare("INSERT INTO events(at,level,message) VALUES(?,'info',?)").run(new Date().toISOString(),
      `Database upgraded to version ${DATABASE_VERSION}; the previous one is kept as ${basename(backup)}`);
    db.exec(`PRAGMA user_version=${DATABASE_VERSION}; COMMIT`);
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    // Nothing changed, and a service that keeps restarting must not leave a copy each time.
    if (backup) rmSync(backup, { force: true });
    throw error;
  } finally { release?.(); }
}
