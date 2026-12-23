import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createRuntime } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { TelegramChannel } from '../src/platforms/telegram-source.js';
import type { TelegramChannelPost } from '../src/platforms/telegram.js';
import { Store } from '../src/store.js';

const CHANNEL = '-1001234567890';
const env = {
  APP_MODE: 'live', SOURCES: 'telegram', DESTINATIONS: 'bluesky', BLUESKY_ENABLED: 'true', TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'offline',
  TELEGRAM_OWNER_ID: '1', TELEGRAM_PRIVATE_CHAT_ID: '1', TELEGRAM_PUBLIC_CHAT_ID: CHANNEL, TELEGRAM_POLL_COMMANDS: 'true',
};
const jpeg = () => sharp({ create: { width: 40, height: 30, channels: 3, background: '#7799cc' } }).jpeg().toBuffer();

function setup(t: TestContext, downloadFile: (id: string) => Promise<Uint8Array> = jpeg) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-channel-'));
  const store = new Store(':memory:');
  t.after(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  let now = Date.parse('2026-12-01T00:00:00.000Z');
  const downloads: string[] = [];
  const channel = new TelegramChannel(loadConfig({ ...env, DATA_DIR: directory }), { downloadFile: async id => { downloads.push(id); return downloadFile(id); } }, store, () => now);
  const post = (id: number, extra: Partial<TelegramChannelPost> = {}): TelegramChannelPost => ({ message_id: id, date: now / 1000, chat: { id: Number(CHANNEL), type: 'channel', username: 'mychannel' }, ...extra });
  return { store, channel, downloads, post, later: (seconds: number) => { now += seconds * 1000; } };
}

test('a channel post keeps its words, its links and its place in a thread', async t => {
  const { channel, post } = setup(t);
  assert.ok(channel.receive(post(5, { text: '看這裡 and @someone', entities: [{ type: 'text_link', offset: 0, length: 3, url: 'https://example.com/a' }] })));
  channel.receive(post(6, { text: 'continued', reply_to_message: { message_id: 5 } }));
  const { posts, complete } = await channel.collect();
  assert.equal(complete, true);
  assert.deepEqual(posts.map(p => [p.id, p.text, p.replyToId, p.url]), [
    [`${CHANNEL}:5`, '看這裡 https://example.com/a and @someone', null, 'https://t.me/mychannel/5'],
    [`${CHANNEL}:6`, 'continued', `${CHANNEL}:5`, 'https://t.me/mychannel/6'],
  ]);
});

test('an album becomes one post once all of it is there', async t => {
  const { channel, post, later } = setup(t);
  channel.receive(post(11, { photo: [{ file_id: 'small' }, { file_id: 'b' }], media_group_id: 'g' }));
  assert.equal((await channel.collect()).posts.length, 0, 'more of it may still be on the way');
  channel.receive(post(10, { photo: [{ file_id: 'a' }], media_group_id: 'g', caption: 'two photos' }));
  later(11);
  const [album] = (await channel.collect()).posts;
  assert.deepEqual([album!.id, album!.text, album!.attachments.length], [`${CHANNEL}:10`, 'two photos', 2]);
  assert.ok(album!.attachments.every(a => a.path && existsSync(a.path) && !a.url), 'files are kept locally; a Telegram address would carry the bot token');
});

test('what the owner hid, forwarded or cannot be copied is marked as such', async t => {
  const { channel, post } = setup(t);
  channel.receive(post(1, { photo: [{ file_id: 'a' }], has_media_spoiler: true }));
  channel.receive(post(2, { text: 'the ending is sad', entities: [{ type: 'spoiler', offset: 0, length: 17 }] }));
  channel.receive(post(3, { text: 'from somebody else', forward_origin: {} }));
  channel.receive(post(4, { video: { file_id: 'v', file_size: 10 } }));
  channel.receive(post(5, { document: { file_id: 'z', mime_type: 'application/zip' } }));
  channel.receive(post(6, { photo: [{ file_id: 'huge', file_size: 90_000_000 }] }));
  const { posts } = await channel.collect();
  const by = (id: number) => posts.find(p => p.id === `${CHANNEL}:${id}`)!;
  assert.deepEqual([by(1).sensitive, by(2).sensitive, by(3).repost], [true, true, true]);
  assert.deepEqual([by(4).attachments[0]!.kind, by(5).attachments[0]!.kind], ['video', 'unknown']);
  assert.equal(by(6).metadataComplete, false, 'too large for a bot to fetch, so it waits for the owner instead of going out without its photo');
});

test('a post stays in the inbox until it has been stored, and a failed download is tried again', async t => {
  let healthy = false;
  const { channel, post, store, downloads, later } = setup(t, async () => { if (!healthy) throw new Error('connection reset'); return jpeg(); });
  channel.receive(post(7, { photo: [{ file_id: 'a' }], caption: 'photo' }));
  channel.receive(post(7, { photo: [{ file_id: 'a' }], caption: 'photo' }));
  const failed = await channel.collect();
  assert.deepEqual([failed.posts.length, failed.warnings.length], [0, 1]);
  healthy = true;
  const [read] = (await channel.collect()).posts;
  assert.equal(read!.attachments.length, 1);
  assert.equal((await channel.collect()).posts.length, 1, 'a crash between reading and storing loses nothing');
  assert.equal(downloads.length, 2, 'the file itself is not fetched again');
  store.addPost(read!, 'collecting', 'root', read!.createdAt);
  later(60);
  assert.equal((await channel.collect()).posts.length, 0);
  assert.deepEqual(store.setting('telegram:inbox', undefined), []);
});

test('posts in other chats and notices about the channel are not picked up', t => {
  const { channel, post } = setup(t);
  assert.equal(channel.receive(post(1, { text: 'x', chat: { id: -100999, type: 'channel' } })), false);
  assert.equal(channel.receive(post(2)), false);
});

test('the running service receives channel posts along with commands', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-channel-run-'));
  const runtime = createRuntime(loadConfig({ ...env, DATA_DIR: directory }));
  t.after(async () => { await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  const date = Math.floor(Date.now() / 1000);
  let polls = 0;
  runtime.telegram!.setMyCommands = async () => {};
  runtime.telegram!.getUpdates = async () => {
    if (polls++) return new Promise(() => {});
    return [{ update_id: 9, channel_post: { message_id: 3, date, chat: { id: Number(CHANNEL), type: 'channel' }, text: 'hello from the channel' } }];
  };
  runtime.start();
  for (let i = 0; i < 50 && !runtime.store.setting('telegram:polled_at', ''); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(runtime.store.setting('telegram:update_offset', 0), 10);
  const { posts } = await runtime.collectors.find(c => c.platform === 'telegram')!.collect();
  assert.deepEqual(posts.map(p => p.text), ['hello from the channel']);
});

test('a channel update is not acknowledged if the inbox write fails', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-channel-run-'));
  const runtime = createRuntime(loadConfig({ ...env, DATA_DIR: directory }));
  t.after(async () => { await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  runtime.telegram!.setMyCommands = async () => {};
  runtime.telegram!.sendPlain = async () => ({ id: 'test' });
  runtime.telegram!.getUpdates = async () => [{ update_id: 42, channel_post: { message_id: 5, date: 1, chat: { id: Number(CHANNEL), type: 'channel' }, text: 'keep me' } }];
  runtime.store.db.exec("CREATE TRIGGER full BEFORE INSERT ON settings WHEN NEW.key='telegram:inbox' BEGIN SELECT RAISE(ABORT,'out of space'); END;");
  runtime.start();
  for (let i = 0; i < 50 && !runtime.store.events().some(e => e.message.includes('out of space')); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(runtime.store.events().some(e => e.message.includes('out of space')));
  assert.equal(runtime.store.setting('telegram:update_offset', 0), 0);
});
