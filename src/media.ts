import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import sharp, { type Metadata } from 'sharp';
import { HttpError } from './security/http.js';
import type { Attachment, Destination, PreparedImage, Transport } from './types.js';

export const X_MAX_MEDIA = 20;
export const DESTINATION_MAX_MEDIA: Record<Destination, number> = { argon: X_MAX_MEDIA, sharkey: 16, telegram: 10, bluesky: 10, x: 4 };

interface MediaConfig { dataDir: string; maxDownloadBytes: number; maxImageBytes: number }
export class UnsupportedMediaError extends Error {
  constructor(message: string) { super(message); this.name = 'UnsupportedMediaError'; }
}
export const hash = (data: Uint8Array): string => createHash('sha256').update(data).digest('hex');

export async function sourceBytes(attachment: Attachment, config: Pick<MediaConfig, 'dataDir' | 'maxDownloadBytes'>, transport: Transport, timeoutMs = 30_000 + Math.ceil(config.maxDownloadBytes / 500)): Promise<Buffer> {
  if (attachment.path) {
    const [actual, root] = await Promise.all([realpath(resolve(attachment.path)), realpath(resolve(config.dataDir, 'media'))]);
    const rel = relative(root, actual);
    if (rel.startsWith('..') || isAbsolute(rel)) throw new UnsupportedMediaError('Local media must be inside DATA_DIR/media');
    if ((await stat(actual)).size > config.maxDownloadBytes) throw new UnsupportedMediaError('Local media exceeds download limit');
    return readFile(actual);
  }
  if (!attachment.url) throw new UnsupportedMediaError('Media content is unavailable');
  const response = await transport.request(attachment.url, { maxBytes: config.maxDownloadBytes, timeoutMs });
  if (response.status === 408 || response.status === 429 || response.status >= 500) throw new HttpError(`Media download returned HTTP ${response.status}`, response.status);
  if (response.status !== 200) throw new UnsupportedMediaError(`Media download returned HTTP ${response.status}`);
  return Buffer.from(response.body);
}

/** Sniff leading bytes before sharp touches them so SVG/non-raster inputs never hit librsvg. */
export function rasterFormat(bytes: Uint8Array): 'jpg' | 'png' | 'gif' | 'webp' | 'avif' | undefined {
  const ascii = (start: number, end: number): string => Buffer.from(bytes.subarray(start, end)).toString('latin1');
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'jpg';
  if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') return 'png';
  if (ascii(0, 4) === 'GIF8') return 'gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  if (ascii(4, 8) === 'ftyp' && /^(avif|avis|heic|heix|mif1|msf1)$/.test(ascii(8, 12))) return 'avif';
  return undefined;
}

async function inspect(bytes: Buffer): Promise<Metadata> {
  if (!rasterFormat(bytes)) throw new UnsupportedMediaError('Unsupported or invalid image encoding');
  const metadata = await sharp(bytes, { animated: true, limitInputPixels: 40_000_000, failOn: 'warning' }).metadata();
  if (!['jpeg', 'png', 'webp', 'avif', 'gif', 'heif'].includes(metadata.format || '') || !metadata.width || !metadata.height) {
    throw new UnsupportedMediaError('Unsupported or invalid image encoding');
  }
  if ((metadata.pages || 1) > 1) throw new UnsupportedMediaError('Animated images are deferred to phase 2');
  return metadata;
}

/** 64-bit dHash over a 9x8 greyscale thumbnail; survives re-encoding/resizing across platforms. */
export async function photoHash(bytes: Buffer): Promise<bigint> {
  if (!rasterFormat(bytes)) throw new UnsupportedMediaError('Unsupported or invalid image encoding');
  if (!(await sharp(bytes, { limitInputPixels: 40_000_000 }).stats()).isOpaque) throw new UnsupportedMediaError('A transparent image has no single fingerprint');
  const pixels = await sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().removeAlpha().greyscale().resize(9, 8, { fit: 'fill' }).raw().toBuffer();
  let value = 0n;
  for (let row = 0; row < 8; row++) for (let col = 0; col < 8; col++) {
    value = (value << 1n) | (pixels[row * 9 + col]! > pixels[row * 9 + col + 1]! ? 1n : 0n);
  }
  return value;
}

export function hashDistance(a: bigint, b: bigint): number {
  let bits = a ^ b, count = 0;
  while (bits) { count += Number(bits & 1n); bits >>= 1n; }
  return count;
}

export async function prepareImage(attachment: Attachment, config: MediaConfig, transport: Transport): Promise<PreparedImage> {
  if (attachment.kind !== 'image' || attachment.animated) throw new UnsupportedMediaError('Phase 1 supports static images only');
  const bytes = await sourceBytes(attachment, config, transport);
  const metadata = await inspect(bytes);
  const mimeType: 'image/png' | 'image/jpeg' = metadata.hasAlpha ? 'image/png' : 'image/jpeg';
  let output: { data: Buffer; info: { width: number; height: number } } | undefined;
  for (const size of [4000, 3000, 2048, 1600, 1200, 800, 500]) {
    const pipeline = sharp(bytes, { limitInputPixels: 40_000_000 }).rotate().resize({ width: size, height: size, fit: 'inside', withoutEnlargement: true });
    output = metadata.hasAlpha
      ? await pipeline.png({ compressionLevel: 9, palette: true, quality: 90 }).toBuffer({ resolveWithObject: true })
      : await pipeline.jpeg({ quality: size >= 2048 ? 85 : 76, mozjpeg: true }).toBuffer({ resolveWithObject: true });
    if (output.data.length <= config.maxImageBytes) break;
  }
  if (!output || output.data.length > config.maxImageBytes) throw new UnsupportedMediaError('Image could not fit destination limit without further manual reduction');
  return { bytes: output.data, mimeType, alt: attachment.alt || '', width: output.info.width, height: output.info.height, sha256: hash(output.data) };
}

export async function saveUpload(bytes: Buffer, alt: string, config: Pick<MediaConfig, 'dataDir' | 'maxDownloadBytes'>): Promise<Attachment> {
  if (bytes.length > config.maxDownloadBytes) throw new UnsupportedMediaError('Image exceeds the download limit');
  const format = rasterFormat(bytes);
  await inspect(bytes);
  const directory = resolve(config.dataDir, 'media', 'uploads');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const sha256 = hash(bytes);
  const path = join(directory, `${sha256}.${format}`);
  // Always written: this repairs a file cut short by a crash.
  await writeFile(path, bytes, { mode: 0o600 });
  return { kind: 'image', path, alt, sha256, size: bytes.length };
}

export async function pruneMedia(dataDir: string, inUse: Set<string>, now: number, olderThanMs = 3 * 86400_000): Promise<number> {
  let removed = 0;
  const root = resolve(dataDir, 'media');
  for (const directory of [root, join(root, 'uploads')]) {
    for (const name of await readdir(directory).catch(() => [] as string[])) {
      const path = join(directory, name);
      if ((directory === root && !name.endsWith('.mp4')) || inUse.has(path)) continue;
      const info = await stat(path).catch(() => undefined);
      if (!info?.isFile() || now - info.mtimeMs < olderThanMs) continue;
      await rm(path, { force: true });
      removed++;
    }
  }
  return removed;
}
