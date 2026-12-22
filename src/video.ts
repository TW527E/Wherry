import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { Attachment, PreparedVideo, Transport } from './types.js';
import { hash, sourceBytes, UnsupportedMediaError } from './media.js';

export interface VideoConfig { dataDir: string; maxDownloadBytes: number; ffmpegPath: string; ffprobePath: string }
export const MAX_VIDEO_SECONDS = 140;
export interface VideoProbe { durationSeconds: number; width: number; height: number; hasVideo: boolean }
export interface TranscodePlan { width: number; height: number; fps: number; tooLong: boolean }

export function planTranscode(probe: VideoProbe, maxEdge = 1280): TranscodePlan {
  const srcW = probe.width > 0 ? probe.width : 1280;
  const srcH = probe.height > 0 ? probe.height : 720;
  const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
  const even = (n: number): number => { const v = Math.max(2, Math.round(n * scale)); return v % 2 === 0 ? v : v - 1; };
  return { width: even(srcW), height: even(srcH), fps: 30, tooLong: probe.durationSeconds > MAX_VIDEO_SECONDS };
}

const execFileAsync = promisify(execFile);
// Restrict protocols/formats so playlists cannot open network or sibling files.
const inputOptions = ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,ogg'];

async function run(cmd: string, args: string[], timeout = 300_000): Promise<string> {
  try {
    const { stdout } = await execFileAsync(cmd, args, { shell: false, timeout, killSignal: 'SIGKILL', maxBuffer: 2_000_000, encoding: 'utf8' });
    return stdout;
  } catch (error) {
    throw new UnsupportedMediaError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'Video tool not available' : 'Video processing failed or exceeded its limits');
  }
}

async function probeVideo(path: string, config: VideoConfig): Promise<VideoProbe> {
  const stdout = await run(config.ffprobePath, ['-v', 'error', ...inputOptions, '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', path], 60_000);
  let parsed: { streams?: Array<{ width?: number; height?: number }>; format?: { duration?: string } };
  try { parsed = JSON.parse(stdout); } catch { throw new UnsupportedMediaError('ffprobe returned invalid output'); }
  const stream = parsed.streams?.[0];
  const duration = Number(parsed.format?.duration);
  return { durationSeconds: Number.isFinite(duration) ? duration : 0, width: stream?.width ?? 0, height: stream?.height ?? 0, hasVideo: Boolean(stream) };
}

const finished = new Map<string, PreparedVideo>();
const MAX_FINISHED = 100;

export async function prepareVideo(attachment: Attachment, config: VideoConfig, transport: Transport): Promise<PreparedVideo> {
  if (attachment.kind !== 'video') throw new UnsupportedMediaError('prepareVideo requires a video attachment');
  if (!attachment.url && !attachment.path) throw new UnsupportedMediaError('Video source is unavailable (X serves HLS; a direct MP4 URL is required)');
  const directory = resolve(config.dataDir, 'media');
  const source = `${directory}\n${attachment.path ?? attachment.url}`;
  const cached = finished.get(source);
  if (cached && await readFile(cached.path).then(bytes => hash(bytes) === cached.sha256, () => false)) {
    await utimes(cached.path, new Date(), new Date());
    const { animated: _animated, ...video } = cached;
    return { ...video, alt: attachment.alt || '', ...(attachment.animated ? { animated: true } : {}) };
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const workspace = await mkdtemp(resolve(directory, 'video-'));
  const sourcePath = resolve(workspace, 'source');
  try {
    await writeFile(sourcePath, await sourceBytes(attachment, config, transport), { mode: 0o600 });
    const probe = await probeVideo(sourcePath, config);
    if (!probe.hasVideo) throw new UnsupportedMediaError('File has no video stream');
    const plan = planTranscode(probe);
    if (plan.tooLong) throw new UnsupportedMediaError(`Video is ${Math.round(probe.durationSeconds)}s, over the ${MAX_VIDEO_SECONDS}s limit; trim it before syncing`);
    const outPath = resolve(workspace, 'output.mp4');
    await run(config.ffmpegPath, [
      '-v', 'error', ...inputOptions, '-y', '-i', sourcePath,
      '-vf', `scale=${plan.width}:${plan.height},fps=${plan.fps},format=yuv420p`,
      '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', outPath,
    ]);
    // Browser recordings omit duration in the container; measure the transcoded MP4.
    const durationSeconds = probe.durationSeconds || (await probeVideo(outPath, config)).durationSeconds;
    if (durationSeconds > MAX_VIDEO_SECONDS) throw new UnsupportedMediaError(`Video is ${Math.round(durationSeconds)}s, over the ${MAX_VIDEO_SECONDS}s limit; trim it before syncing`);
    const outBytes = await readFile(outPath);
    const sha256 = hash(outBytes);
    const target = resolve(directory, `${sha256}.mp4`);
    await writeFile(target, outBytes, { mode: 0o600, flag: 'wx' }).catch(async error => {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const existing = await sourceBytes({ kind: 'video', path: target, alt: '' }, { ...config, maxDownloadBytes: outBytes.length }, transport);
      if (!existing.equals(outBytes)) throw new UnsupportedMediaError('Cached video content does not match its filename');
      await utimes(target, new Date(), new Date());
    });
    const prepared: PreparedVideo = {
      path: target, mimeType: 'video/mp4', alt: attachment.alt || '',
      width: plan.width, height: plan.height, durationSeconds: Math.round(durationSeconds),
      size: outBytes.length, sha256, ...(attachment.animated ? { animated: true } : {}),
    };
    finished.delete(source);
    if (finished.size >= MAX_FINISHED) finished.delete(finished.keys().next().value!);
    finished.set(source, prepared);
    return prepared;
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
}

export async function saveVideoUpload(bytes: Buffer, alt: string, config: VideoConfig): Promise<Attachment> {
  if (bytes.length > config.maxDownloadBytes) throw new UnsupportedMediaError('Video exceeds the download limit');
  const directory = resolve(config.dataDir, 'media', 'uploads');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sha256 = hash(bytes);
  const path = resolve(directory, `${sha256}.mp4`);
  const known = await stat(path).then(() => true, () => false);
  // Always written: this repairs a file cut short by a crash, and its fresh date keeps housekeeping away from it.
  await writeFile(path, bytes, { mode: 0o600 });
  try {
    const probe = await probeVideo(path, config);
    if (!probe.hasVideo) throw new UnsupportedMediaError('File has no video stream');
    if (probe.durationSeconds > MAX_VIDEO_SECONDS) throw new UnsupportedMediaError(`Video is ${Math.round(probe.durationSeconds)}s, over the ${MAX_VIDEO_SECONDS}s limit`);
    return { kind: 'video', path, alt, sha256, size: bytes.length, ...(probe.durationSeconds > 0 ? { durationSeconds: probe.durationSeconds } : {}) };
  } catch (error) { if (!known) await rm(path, { force: true }); throw error; }
}
