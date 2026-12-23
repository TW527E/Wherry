import { createHash, timingSafeEqual } from 'node:crypto';
import { FastifyInstance, fastify } from 'fastify';
import type { Runtime } from './app.js';
import type { AppConfig } from './config.js';
import { MAX_SCHEDULED_POSTS, type Engine } from './engine.js';
import { safeError } from './errors.js';
import { readableEvent } from './labels.js';
import { rasterFormat, saveUpload, sourceBytes } from './media.js';
import { html } from './page.js';
import type { Attachment, Destination } from './types.js';
import { saveVideoUpload } from './video.js';

const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const publicPaths = new Set(['/', '/healthz']);
const loopbackNames = new Set(['127.0.0.1', 'localhost', '[::1]']);

class AuthError extends Error { constructor(message: string, readonly status: number) { super(message); } }

const sameSecret = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/** Token auth when WEB_TOKEN is set; otherwise loopback Host + JSON content-type + same-origin for writes. */
function authorize(method: string, path: string, headers: Record<string, string | string[] | undefined>, config: AppConfig): void {
  if (config.webToken) {
    if (publicPaths.has(path)) return;
    if (typeof headers.authorization === 'string' && sameSecret(headers.authorization, `Bearer ${config.webToken}`)) return;
    throw new AuthError('Unauthorized', 401);
  }
  let hostname = '';
  try { hostname = new URL(`http://${String(headers.host ?? '')}`).hostname; } catch {}
  if (!loopbackNames.has(hostname)) throw new AuthError('Host header must be a loopback address', 403);
  if (!writeMethods.has(method)) return;
  if (config.host !== '127.0.0.1' && config.host !== '::1') throw new AuthError('Unauthorized', 401);
  if (typeof headers['content-type'] !== 'string' || !headers['content-type'].toLowerCase().startsWith('application/json')) {
    throw new AuthError('Unsupported media type', 415);
  }
  const origin = headers.origin;
  if (typeof origin === 'string' && origin !== 'null') {
    try { if (typeof headers.host !== 'string' || new URL(origin).host !== headers.host) throw 0; }
    catch { throw new AuthError('Cross-origin request rejected', 403); }
  }
}

const MAX_UPLOAD_IMAGE_BYTES = 10_000_000;
const uploadLimit = (config: AppConfig): number => 4 * MAX_UPLOAD_IMAGE_BYTES + (config.media.video ? config.maxDownloadBytes : 0);

interface ScheduledContent { text: string; attachments?: unknown[]; images?: Array<{ data?: unknown; alt?: unknown }> }

async function scheduledContent(body: ScheduledContent, config: AppConfig): Promise<{ text: string; attachments: Attachment[] }> {
  const images = body?.images ?? [];
  if (!Array.isArray(images) || images.length > 4) throw new Error('At most four images can be attached');
  const uploaded: Attachment[] = [];
  for (const image of images) {
    if (typeof image?.data !== 'string' || (image.alt !== undefined && typeof image.alt !== 'string')) throw new Error('Each image needs base64 data and optional alt text');
    const bytes = Buffer.from(image.data, 'base64');
    const alt = String(image.alt ?? '').slice(0, 2000);
    if (bytes.length && config.media.video && !rasterFormat(bytes)) { uploaded.push(await saveVideoUpload(bytes, alt, { ...config, ...config.media })); continue; }
    if (!bytes.length || bytes.length > MAX_UPLOAD_IMAGE_BYTES) throw new Error(`Each image must be 1 byte to ${MAX_UPLOAD_IMAGE_BYTES / 1_000_000} MB`);
    uploaded.push(await saveUpload(bytes, alt, config));
  }
  return { text: body?.text, attachments: [...(Array.isArray(body?.attachments) ? body.attachments as Attachment[] : []), ...uploaded] };
}

export async function createWeb(runtime: Runtime): Promise<FastifyInstance> {
  const app = fastify({ logger: false });
  app.addHook('onRequest', async (request, reply) => {
    reply.header('x-content-type-options', 'nosniff').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer');
    try { authorize(request.method, request.url.split('?')[0]!, request.headers, runtime.config); }
    catch (error) { await reply.code(error instanceof AuthError ? error.status : 401).send({ error: safeError(error) }); }
  });
  app.get('/healthz', async () => ({ ok: true, mode: runtime.config.mode }));
  app.get('/api/status', async () => ({
    mode: runtime.config.mode,
    xSession: runtime.store.setting<string>('x:session_state', runtime.config.x.enabled ? 'unknown' : 'disabled'),
    tokenRequired: Boolean(runtime.config.webToken), destinations: runtime.config.destinations, sources: runtime.config.sources, scanning: runtime.scanning(),
    paused: runtime.store.setting('paused', false), video: runtime.config.media.video, uploadLimit: uploadLimit(runtime.config),
    jobs: runtime.store.visibleJobs(100).map(job => ({ ...job, summary: runtime.engine.jobSummary(job) })),
    batches: runtime.store.batches(100), held: runtime.engine.heldBatches(),
    events: runtime.store.events(50).map(e => ({ ...e, text: readableEvent(e.message) })),
    deletions: runtime.store.telegramDeletionFailures().map(job => ({
      ...job, links: runtime.engine.telegramDeletionLinks(job), summary: runtime.engine.jobSummary(job),
      deleteBy: runtime.store.telegramDeleteBy(job.aggregateId.slice(job.aggregateId.indexOf(':') + 1), job.aggregateId.split(':')[0]),
    })),
    scheduled: runtime.store.scheduledBatches().map(batch => {
      const posts = runtime.store.batchPosts(batch.id).map(({ post }) => ({ text: post.text, media: post.attachments.map(({ kind, alt }) => ({ kind, alt })) }));
      return { ...batch, text: posts.map(p => p.text).find(Boolean) ?? '', images: posts.flatMap(p => p.media).length, posts };
    }),
    backfill: runtime.engine.backfillCandidates(),
  }));
  app.get('/api/posts', async () => {
    const copies = runtime.store.batchesWithCopies();
    return runtime.store.posts(100).map(post => ({ ...post, retractable: post.key === post.batchId && copies.has(post.key) }));
  });
  const handle = async <T>(reply: { code(status: number): { send(body: unknown): unknown } }, fn: () => T | Promise<T>, status = 400) => {
    try { return await fn(); } catch (error) { return reply.code(status).send({ error: safeError(error) }); }
  };
  app.get<{ Params: { id: string; post: string; file: string } }>('/api/scheduled/:id/:post/:file', (request, reply) => handle(reply, async () => {
    const { id, post, file } = request.params;
    const attachment = runtime.store.scheduledBatches().some(batch => batch.id === id)
      ? runtime.store.batchPosts(id)[Number(post)]?.post.attachments[Number(file)] : undefined;
    if (!attachment?.path) throw new Error('Not found');
    const bytes = await sourceBytes(attachment, runtime.config, runtime.transport);
    const format = rasterFormat(bytes);
    return reply.type(format ? `image/${format === 'jpg' ? 'jpeg' : format}` : 'video/mp4').send(bytes);
  }, 404));
  app.post<{ Body: { paused: boolean } }>('/api/pause', (request, reply) => handle(reply, () => {
    runtime.engine.setPaused(request.body?.paused);
    if (!request.body.paused) void runtime.worker.run().catch(() => undefined);
    return { ok: true };
  }));
  app.post('/api/scan', async () => { const started = !runtime.scanning(); void runtime.once(); return { ok: true, started }; });
  app.post<{ Body: { action: Parameters<Engine['action']>[0]; id: string } }>('/api/action', (request, reply) => handle(reply, () => {
    runtime.engine.action(request.body.action, request.body.id);
    if (['approve', 'retry', 'reconcile', 'retract'].includes(request.body.action)) void runtime.worker.run().catch(() => undefined);
    return { ok: true };
  }));
  app.post<{ Body: { id: string; destinations?: Destination[] } }>('/api/backfill', (request, reply) => handle(reply, () => {
    const destinations = runtime.engine.backfill(request.body?.id, request.body?.destinations);
    void runtime.worker.run().catch(() => undefined);
    return { ok: true, destinations };
  }));
  app.post<{ Body: ScheduledContent & { posts?: ScheduledContent[]; replace?: string; submission?: string; dueAt?: string; destinations?: Destination[] } }>('/api/schedule',
    { bodyLimit: Math.ceil(uploadLimit(runtime.config) * 4 / 3) + 1_000_000 }, (request, reply) => handle(reply, async () => {
      const now = new Date().toISOString();
      const { posts = [request.body], dueAt, destinations, replace, submission } = request.body;
      if (!Array.isArray(posts) || !posts.length || posts.length > MAX_SCHEDULED_POSTS) throw new Error(`posts must list 1 to ${MAX_SCHEDULED_POSTS} posts`);
      const contents = [];
      for (const post of posts) contents.push(await scheduledContent(post, runtime.config));
      const [first, ...thread] = contents;
      const id = runtime.engine.schedule({ ...first!, thread, dueAt: dueAt || now, destinations, replace, submission }, now);
      if (!request.body.dueAt || Date.parse(request.body.dueAt) <= Date.now()) void runtime.worker.run().catch(() => undefined);
      return { id };
    }));
  app.get('/', async (_request, reply) => { reply.type('text/html; charset=utf-8'); return html; });
  return app;
}
