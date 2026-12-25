import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { createRuntime, createWeb } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { pruneMedia } from '../src/media.js';
import { prepareVideo } from '../src/video.js';

const headers = { 'content-type': 'application/json' };
const later = new Date(Date.now() + 7 * 86400_000).toISOString();
const hasFfmpeg = (() => { try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); execFileSync('ffprobe', ['-version'], { stdio: 'ignore' }); return true; } catch { return false; } })();

async function web(t: { after(fn: () => Promise<void>): void }, env: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'wherry-sched-'));
  const runtime = createRuntime(loadConfig({ DATA_DIR: directory, DESTINATIONS: 'telegram,bluesky', BLUESKY_ENABLED: 'true', ...env }));
  const app = await createWeb(runtime);
  t.after(async () => { await app.close(); await runtime.stop(); rmSync(directory, { recursive: true, force: true }); });
  const send = async (url: string, payload: object) => { const r = await app.inject({ method: 'POST', url, headers, payload }); return { status: r.statusCode, body: r.json() }; };
  const status = async () => (await app.inject('/api/status')).json();
  return { runtime, app, directory, send, status };
}
const png = async (color: string) => (await sharp({ create: { width: 8, height: 8, channels: 3, background: color } }).png().toBuffer()).toString('base64');

test('a scheduled thread keeps its order and files, and goes out as one thread', async t => {
  const { runtime, send, status } = await web(t);
  const { status: code, body } = await send('/api/schedule', { dueAt: later, posts: [{ text: '第一則' }, { text: '第二則', images: [{ data: await png('red'), alt: '紅色' }] }, { text: '第三則' }] });
  assert.equal(code, 200, JSON.stringify(body));
  const [item] = (await status()).scheduled;
  assert.deepEqual(item.posts.map((p: { text: string }) => p.text), ['第一則', '第二則', '第三則']);
  assert.deepEqual(item.posts[1].media, [{ kind: 'image', alt: '紅色' }]);
  const job = runtime.store.jobsForAggregate(body.id).find(j => j.kind === 'publish' && j.destination === 'bluesky')!;
  const parts = await runtime.engine.parts(job);
  assert.deepEqual(parts.map(part => part.text), ['第一則', '第二則', '第三則']);
  assert.deepEqual(parts.map(part => part.media.length), [0, 1, 0]);
  await runtime.worker.run(new Date(Date.parse(later) + 1000).toISOString());
  assert.equal(runtime.store.getJob(job.id)!.state, 'succeeded');
  assert.equal((await status()).scheduled.length, 0);
});

test('a manual X copy of a scheduled thread is recognised as its mirror', async t => {
  const { runtime, send } = await web(t, { X_ENABLED: 'true', X_HANDLE: 'owner' });
  await send('/api/schedule', { posts: [{ text: '今天的更新，第一段內容在這裡' }, { text: '第二段內容接著說明細節' }] });
  const candidates = runtime.store.mirrors(new Date(Date.now() + 1000).toISOString());
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0]!.post.text, '今天的更新，第一段內容在這裡\n第二段內容接著說明細節');
});

test('the picture of a scheduled post is still there after the data directory has moved', async t => {
  const before = mkdtempSync(join(tmpdir(), 'wherry-moved-')), after = `${before}-new`;
  t.after(() => { for (const directory of [before, after]) rmSync(directory, { recursive: true, force: true }); });
  const open = (directory: string) => createRuntime(loadConfig({ DATA_DIR: directory, DESTINATIONS: 'telegram' }));
  const image = await png('red');
  let runtime = open(before), app = await createWeb(runtime);
  const payload = { dueAt: later, text: '/media/uploads/ 只是文字', images: [{ data: image }] };
  const { id } = (await app.inject({ method: 'POST', url: '/api/schedule', headers, payload })).json();
  await app.close(); await runtime.stop();
  renameSync(before, after);
  runtime = open(after); app = await createWeb(runtime);
  const [file] = [...runtime.store.mediaInUse()];
  assert.ok(file?.startsWith(join(after, 'media', 'uploads')), file);
  utimesSync(file!, 0, 0);
  await pruneMedia(after, runtime.store.mediaInUse(), Date.now());
  assert.ok(existsSync(file!), 'housekeeping knows it is still needed');
  assert.equal((await app.inject(`/api/scheduled/${encodeURIComponent(id)}/0/0`)).rawPayload.toString('base64'), image);
  assert.equal(runtime.store.batchPosts(id)[0]!.post.text, '/media/uploads/ 只是文字');
  assert.ok(runtime.store.mirrors(new Date(Date.now() + 1000).toISOString()).every(mirror => mirror.post.attachments[0]!.path === file));
  await app.close(); await runtime.stop();
});

test('editing replaces the scheduled post in one step and refuses one that already went out', async t => {
  const { runtime, app, send, status } = await web(t);
  const image = await png('blue');
  const { body: first } = await send('/api/schedule', { dueAt: later, text: '舊內容', images: [{ data: image, alt: '藍' }], destinations: ['telegram'] });
  const file = await app.inject(`/api/scheduled/${encodeURIComponent(first.id)}/0/0`);
  assert.equal(file.headers['content-type'], 'image/png');
  assert.equal(file.rawPayload.toString('base64'), image);
  for (const path of [`/api/scheduled/${encodeURIComponent(first.id)}/0/1`, `/api/scheduled/${encodeURIComponent(first.id)}/x/0`, '/api/scheduled/nope/0/0']) assert.equal((await app.inject(path)).statusCode, 404, path);
  // A rejected edit leaves the original schedule alone.
  assert.equal((await send('/api/schedule', { dueAt: '2020-01-01T00:00:00Z', text: '新內容', replace: first.id })).status, 400);
  assert.equal((await status()).scheduled[0].id, first.id);
  const { body: second } = await send('/api/schedule', { dueAt: later, text: '新內容', replace: first.id });
  const scheduled = (await status()).scheduled;
  assert.deepEqual(scheduled.map((b: { id: string; text: string }) => [b.id, b.text]), [[second.id, '新內容']]);
  assert.equal(runtime.store.getBatch(first.id)!.reason, 'schedule_replaced');
  assert.ok(runtime.store.jobsForAggregate(first.id).every(job => job.state === 'cancelled'));
  assert.equal(runtime.store.mirrors(new Date(Date.parse(later) + 1000).toISOString()).length, 1, 'the replaced version is no mirror candidate');
  await runtime.worker.run(new Date(Date.parse(later) + 1000).toISOString());
  const late = await send('/api/schedule', { dueAt: later, text: '太晚了', replace: second.id });
  assert.equal(late.status, 400);
  assert.match(late.body.error, /already started going out/);
  assert.equal((await send('/api/schedule', { dueAt: later, text: 'x', replace: 'x:1' })).status, 400);
});

test('malformed schedule requests are refused without leaving anything behind', async t => {
  const { send, status } = await web(t);
  for (const body of [{ posts: [] }, { posts: 'x' }, { posts: [{ text: 'ok' }, { text: '' }] }, { posts: [{ text: 'ok' }, null] }, { posts: Array(26).fill({ text: 'x' }) },
    { text: 'x', images: [{ data: Buffer.from('not a picture').toString('base64') }] }]) {
    assert.equal((await send('/api/schedule', { dueAt: later, ...body })).status, 400, JSON.stringify(body).slice(0, 80));
  }
  assert.equal((await status()).scheduled.length, 0);
});

test('a video can be scheduled when video is on', { skip: !hasFfmpeg && 'needs ffmpeg' }, async t => {
  const { app, directory, send, status } = await web(t, { VIDEO_ENABLED: 'true' });
  const clip = join(directory, 'clip.mp4');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc=size=64x64:rate=5:duration=1', '-pix_fmt', 'yuv420p', clip]);
  const { status: code, body } = await send('/api/schedule', { dueAt: later, text: '影片', images: [{ data: readFileSync(clip).toString('base64'), alt: '測試' }] });
  assert.equal(code, 200, JSON.stringify(body));
  assert.deepEqual((await status()).scheduled[0].posts[0].media, [{ kind: 'video', alt: '測試' }]);
  assert.equal((await app.inject(`/api/scheduled/${encodeURIComponent(body.id)}/0/0`)).headers['content-type'], 'video/mp4');
  // A browser recording states no length: it is measured on the MP4 made from it.
  const recording = join(directory, 'media', 'recording.webm');
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=size=32x32:rate=1:duration=143', '-c:v', 'libvpx', '-f', 'webm', '-live', '1', recording]);
  const transport = { async request(): Promise<never> { throw new Error('offline'); } };
  await assert.rejects(prepareVideo({ kind: 'video', path: recording, alt: '' }, { dataDir: directory, maxDownloadBytes: 50_000_000, ffmpegPath: 'ffmpeg', ffprobePath: 'ffprobe' }, transport), /over the 140s limit/);
  assert.equal((await send('/api/schedule', { dueAt: later, text: 'x', images: [{ data: Buffer.from('plain text').toString('base64') }] })).status, 400);
});

test('the web UI can pause, resume and withdraw', async t => {
  const { runtime, app, send, status } = await web(t);
  assert.equal((await send('/api/pause', { paused: true })).status, 200);
  assert.equal((await status()).paused, true);
  const { body } = await send('/api/schedule', { text: '現在發' });
  await runtime.worker.run();
  assert.ok(runtime.store.jobsForAggregate(body.id).filter(j => j.kind === 'publish').every(j => j.state === 'pending'));
  assert.equal((await send('/api/pause', {})).status, 400);
  await send('/api/pause', { paused: false });
  await runtime.worker.run();
  const row = async () => (await app.inject('/api/posts')).json().find((p: { key: string }) => p.key === body.id);
  assert.equal((await row()).retractable, true);
  assert.equal((await send('/api/action', { action: 'retract', id: body.id })).status, 200);
  await runtime.worker.run();
  assert.equal((await row()).retractable, false);
  assert.equal((await row()).reason, 'owner_retracted');
  assert.ok(runtime.store.jobsForAggregate(body.id).some(j => j.kind === 'retract' && j.state === 'succeeded'));
});
