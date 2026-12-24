import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readableEvent } from '../src/labels.js';
import { DATABASE_VERSION, databaseVersion, migrate } from '../src/migrations.js';
import { Store } from '../src/store.js';

const at = '2026-09-21T00:00:00.000Z';
// The tables as the first releases (September 2026) made them.
const FIRST_RELEASE = `
  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE posts (key TEXT PRIMARY KEY, platform TEXT NOT NULL, external_id TEXT NOT NULL, payload TEXT NOT NULL, classification TEXT NOT NULL, reason TEXT NOT NULL, batch_id TEXT, first_seen_at TEXT NOT NULL, UNIQUE(platform,external_id));
  CREATE INDEX posts_batch ON posts(batch_id);
  CREATE TABLE batches (id TEXT PRIMARY KEY, platform TEXT NOT NULL, root_id TEXT NOT NULL, root_created_at TEXT NOT NULL, cutoff_at TEXT NOT NULL, settle_at TEXT NOT NULL, state TEXT NOT NULL, reason TEXT NOT NULL);
  CREATE TABLE mirrors (id TEXT PRIMARY KEY, post_key TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, expires_at TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', matched_x_id TEXT);
  CREATE TABLE jobs (id TEXT PRIMARY KEY, kind TEXT NOT NULL, aggregate_id TEXT NOT NULL, destination TEXT NOT NULL, state TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, due_at TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL, UNIQUE(kind,aggregate_id,destination));
  CREATE TABLE steps (job_id TEXT NOT NULL REFERENCES jobs(id), step_key TEXT NOT NULL, state TEXT NOT NULL, content TEXT NOT NULL, result TEXT, started_at TEXT NOT NULL, PRIMARY KEY(job_id,step_key));
  CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL, entity_id TEXT);
  CREATE TABLE command_receipts (update_id INTEGER PRIMARY KEY, at TEXT NOT NULL);
  CREATE TABLE reminders (message_id INTEGER PRIMARY KEY, chat_id TEXT NOT NULL, aggregate_id TEXT NOT NULL, mirror_id TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'offered', x_url TEXT, at TEXT NOT NULL);
`;

function setup(t: TestContext, sql = '') {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-migrate-')), path = join(directory, 'crosspost.sqlite');
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  if (sql) { const old = new DatabaseSync(path); old.exec(sql); old.close(); }
  return { path, directory, backups: () => readdirSync(directory).filter(name => name.endsWith('.bak')) };
}
function peek<T>(path: string, look: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return look(db); } finally { db.close(); }
}
const columns = (store: Store, table: string): string[] => store.db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)).sort();

test('a database from the first releases is upgraded with its contents, after a private copy is made', t => {
  const { path, directory, backups } = setup(t, `${FIRST_RELEASE}
    INSERT INTO posts VALUES('x:1','x','1','{"platform":"x","id":"1","text":"hi","createdAt":"${at}","attachments":[]}','ready','self_post','x:1','${at}');
    INSERT INTO mirrors VALUES('mirror:bluesky:n','bluesky:n','{}','${at}','matched','777');
    INSERT INTO reminders VALUES(5,'1','bluesky:n','mirror:bluesky:n','offered',NULL,'${at}'),(6,'1','bluesky:n','mirror:bluesky:n','registered','https://x.com/o/status/777','${at}');`);
  const store = new Store(path);
  assert.equal(databaseVersion(store.db), DATABASE_VERSION);
  assert.equal(store.getPost('x', '1')!.post.text, 'hi');
  store.markChecked('x:1', at);
  assert.equal(store.mirrorMatchesXId('777'), true, 'a copy the owner made by hand must not be synced back out');
  assert.deepEqual([store.getReminder(5, '1')!.revision, store.getReminder(6, '1')!.revision], [0, 1], 'only a decided reminder still has to be redrawn');

  const [backup] = backups();
  assert.equal(backups().length, 1);
  assert.equal(statSync(join(directory, backup!)).mode & 0o777, 0o600);
  assert.deepEqual(peek(join(directory, backup!), db => [databaseVersion(db), db.prepare('SELECT count(*) AS n FROM reminders').get()!.n]), [0, 2]);
  assert.match(readableEvent(store.events(1)[0]!.message)!, new RegExp(`已升級到第 ${DATABASE_VERSION} 版.*${backup}`));

  const fresh = new Store(':memory:');
  for (const { name } of fresh.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()) assert.deepEqual(columns(store, String(name)), columns(fresh, String(name)), `${name} must end up like in a new database`);
  fresh.close(); store.close();
  new Store(path).close();
  assert.equal(backups().length, 1, 'opening it again changes nothing');
});

test('a new database needs no copy', t => {
  const { path, backups } = setup(t);
  const store = new Store(path);
  assert.equal(databaseVersion(store.db), DATABASE_VERSION);
  assert.equal(store.events().length, 0);
  store.close();
  assert.deepEqual(backups(), []);
});

test('a database from a newer Wherry is refused, not guessed at', t => {
  const { path, backups } = setup(t, `CREATE TABLE future (id); PRAGMA user_version=${DATABASE_VERSION + 1};`);
  assert.throws(() => new Store(path), /only knows up to/);
  assert.deepEqual(peek(path, db => db.prepare('SELECT name FROM sqlite_master').all().map(row => row.name)), ['future']);
  assert.deepEqual(backups(), []);
});

test('the tables are not changed under a running service', t => {
  const { path, backups } = setup(t);
  const service = new Store(path), release = service.acquireRuntimeLock();
  service.db.exec('PRAGMA user_version=0');
  assert.throws(() => new Store(path), /already in use/);
  assert.equal(databaseVersion(service.db), 0);
  assert.deepEqual(backups(), []);
  release(); service.close();
  new Store(path).close();
  assert.equal(backups().length, 1);
});

test('an upgrade that fails leaves the database as it was and no copy behind', t => {
  const { path, backups } = setup(t, "CREATE TABLE posts (key TEXT PRIMARY KEY); INSERT INTO posts VALUES('kept');");
  for (let attempt = 0; attempt < 2; attempt++) assert.throws(() => new Store(path), /batch_id/);
  assert.deepEqual(peek(path, db => [databaseVersion(db), db.prepare('SELECT name FROM sqlite_master WHERE type=?').all('table').length, db.prepare('SELECT key FROM posts').get()!.key]), [0, 1, 'kept']);
  assert.deepEqual(backups(), []);
});

test('a backup name collision never removes the existing backup', t => {
  const { path } = setup(t, FIRST_RELEASE);
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(at) });
  const backup = path + '.v0-20260921T000000Z.bak';
  writeFileSync(backup, 'previous backup');
  assert.throws(() => new Store(path), /EEXIST/);
  assert.equal(readFileSync(backup, 'utf8'), 'previous backup');
  assert.equal(peek(path, databaseVersion), 0);
});

test('refusing a future database does not change its journal mode or permissions', t => {
  const { path } = setup(t, 'PRAGMA journal_mode=DELETE; PRAGMA user_version=1000; CREATE TABLE future (id)');
  const before = statSync(path).mode;
  assert.throws(() => new Store(path), /only knows up to/);
  assert.equal(peek(path, db => db.prepare('PRAGMA journal_mode').get()!.journal_mode), 'delete');
  assert.equal(statSync(path).mode, before);
});

test('a failed upgrade event rolls back the version and the new tables', t => {
  const { path, backups } = setup(t, FIRST_RELEASE + "CREATE TRIGGER full BEFORE INSERT ON events BEGIN SELECT RAISE(ABORT,'out of space'); END;");
  assert.throws(() => new Store(path), /out of space/);
  assert.equal(peek(path, databaseVersion), 0);
  assert.deepEqual(backups(), []);
});

test('a concurrent upgrade to a newer version is refused when the lock becomes available', t => {
  const { path, backups } = setup(t, FIRST_RELEASE);
  const db = new DatabaseSync(path);
  try {
    assert.throws(() => migrate(db, path, () => {
      const other = new DatabaseSync(path);
      other.exec('PRAGMA user_version=123');
      other.close();
      return () => {};
    }), /only knows up to/);
    assert.equal(databaseVersion(db), 123);
    assert.deepEqual(backups(), []);
  } finally { db.close(); }
});

test('a symlink to the database cannot bypass the service or migration lock', t => {
  const { path, backups } = setup(t);
  const service = new Store(path), release = service.acquireRuntimeLock();
  const alias = path + '.alias';
  symlinkSync(path, alias);
  try {
    const other = new Store(alias);
    try { assert.throws(() => other.acquireRuntimeLock(), /already in use/); }
    finally { other.close(); }
    service.db.exec('PRAGMA user_version=0');
    assert.throws(() => new Store(alias), /already in use/);
    assert.equal(databaseVersion(service.db), 0);
    assert.deepEqual(backups(), []);
  } finally { release(); service.close(); }
});
