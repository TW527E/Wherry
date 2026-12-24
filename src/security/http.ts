import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns/promises';
import { promisify } from 'node:util';
import { gunzip, inflate, brotliDecompress } from 'node:zlib';
import ipaddr from 'ipaddr.js';
import type { HttpOptions, HttpResponse, Transport } from '../types.js';

export class HttpError extends Error {
  constructor(message: string, public status?: number, public retryAfter?: number, public uncertain = false, public transient = false) {
    super(message);
    this.name = 'HttpError';
  }
}

export type Resolver = (hostname: string) => Promise<Array<{ address: string; family: number }>>;
const defaultResolver: Resolver = hostname => lookup(hostname, { all: true, verbatim: true });

export function isPublicAddress(input: string): boolean {
  try {
    const parsed = ipaddr.process(input.replace(/^\[|\]$/g, ''));
    if (parsed.range() !== 'unicast') return false;
    const bytes = parsed.toByteArray();
    if (parsed.kind() === 'ipv4' && bytes[0] === 192 && bytes[1] === 0 && bytes[2] === 0) return false;
    if (parsed.kind() === 'ipv6' && (bytes[0]! < 0x20 || bytes[0]! > 0x3f)) return false;
    return true;
  } catch { return false; }
}

export async function validatePublicUrl(input: string, resolver: Resolver = defaultResolver): Promise<{ url: URL; addresses: Array<{ address: string; family: number }> }> {
  let url: URL;
  try { url = new URL(input); } catch { throw new HttpError('Invalid external URL'); }
  if (!['https:', 'http:'].includes(url.protocol)) throw new HttpError('Only HTTP(S) URLs are allowed');
  if (url.username || url.password) throw new HttpError('Credentials in URLs are not allowed');
  if (url.port && !['80', '443'].includes(url.port)) throw new HttpError('Nonstandard external ports are blocked');
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase().replace(/\.$/, '');
  if (!hostname || hostname === 'localhost' || /\.(localhost|local|internal|home|lan)$/.test(hostname) || hostname.includes('%')) {
    throw new HttpError('Local network URLs are blocked');
  }
  let addresses: Array<{ address: string; family: number }>;
  if (ipaddr.isValid(hostname)) addresses = [{ address: hostname, family: ipaddr.parse(hostname).kind() === 'ipv4' ? 4 : 6 }];
  else {
    try { addresses = await resolver(hostname); }
    catch { throw new HttpError('External hostname resolution failed', undefined, undefined, false, true); }
  }
  if (!addresses.length || addresses.some(a => !isPublicAddress(a.address))) throw new HttpError('Private, loopback, reserved and metadata addresses are blocked');
  return { url, addresses };
}

const decoders: Record<string, (buf: Uint8Array, opts: { maxOutputLength: number }) => Promise<Buffer>> = {
  gzip: promisify(gunzip), deflate: promisify(inflate), br: promisify(brotliDecompress),
};
const secretHeader = (headers: Record<string, string>): boolean => Object.keys(headers).some(k => /^(authorization|cookie|x-api-key)$/i.test(k));
const isMutation = (method: string): boolean => !['GET', 'HEAD', 'OPTIONS'].includes(method);

export class SafeHttp implements Transport {
  constructor(private readonly resolver: Resolver = defaultResolver) {}

  async request(input: string, options: HttpOptions = {}): Promise<HttpResponse> {
    const method = (options.method || 'GET').toUpperCase();
    const maxBytes = options.maxBytes ?? 8_000_000;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const maxRedirects = options.maxRedirects ?? 3;
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.headers || {})) {
      if (!/^(host|connection|transfer-encoding|content-length|accept-encoding|proxy-authorization)$/i.test(key)) headers[key.toLowerCase()] = value;
    }
    headers['accept-encoding'] = 'identity';
    headers['user-agent'] ??= 'CrosspostBridge/0.1';
    const body = options.body === undefined ? undefined : Buffer.from(options.body);
    if (body) headers['content-length'] = String(body.length);
    const mutating = isMutation(method);
    let current = input;
    for (let redirects = 0; ; redirects++) {
      const { url, addresses } = await validatePublicUrl(current, this.resolver);
      if (url.protocol !== 'https:' && (secretHeader(headers) || mutating)) throw new HttpError('Authenticated and mutating requests require HTTPS');
      const address = addresses[0]!;
      const response = await new Promise<HttpResponse>((resolve, reject) => {
        let settled = false, connected = false;
        const fail = (message: string, transient = true): void => {
          if (!settled) { settled = true; reject(new HttpError(message, undefined, undefined, connected && mutating, transient)); }
        };
        const req = (url.protocol === 'https:' ? https : http).request(url, {
          method, headers, agent: false,
          lookup: (_h, opts, cb) => opts.all ? cb(null, [address]) : cb(null, address.address, address.family),
        }, res => {
          if (Number(res.headers['content-length']) > maxBytes) { res.destroy(); req.destroy(); fail('External response exceeds byte limit', false); return; }
          let length = 0;
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => {
            if ((length += chunk.length) > maxBytes) { res.destroy(); req.destroy(); fail('External response exceeds byte limit', false); }
            else chunks.push(chunk);
          });
          res.on('error', () => fail('External response interrupted'));
          res.on('end', () => {
            if (settled) return;
            settled = true;
            const outHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) outHeaders[k] = Array.isArray(v) ? v.join('\n') : String(v);
            resolve({ status: res.statusCode || 0, headers: outHeaders, body: Buffer.concat(chunks) });
          });
        });
        req.once('socket', s => s.once(url.protocol === 'https:' ? 'secureConnect' : 'connect', () => { connected = true; }));
        const timer = setTimeout(() => { req.destroy(); fail('External request timed out'); }, timeoutMs);
        timer.unref();
        const stop = (): void => { req.destroy(); fail('External request stopped'); };
        options.signal?.addEventListener('abort', stop, { once: true });
        if (options.signal?.aborted) stop();
        req.on('close', () => { clearTimeout(timer); options.signal?.removeEventListener('abort', stop); });
        req.on('error', () => fail('External request failed'));
        req.end(body);
      });
      if ([301, 302, 303, 307, 308].includes(response.status) && response.headers.location) {
        if (options.followRedirects === false) return response;
        if (mutating) throw new HttpError('Redirect of a mutating request requires review', response.status, undefined, true);
        if (redirects >= maxRedirects) throw new HttpError('Too many external redirects');
        const next = new URL(response.headers.location, url);
        if (url.protocol === 'https:' && next.protocol !== 'https:') throw new HttpError('HTTPS downgrade blocked');
        if (secretHeader(headers) && next.origin !== url.origin) throw new HttpError('Authenticated cross-origin redirect blocked');
        current = next.href;
        continue;
      }
      const encoding = response.headers['content-encoding'];
      if (encoding && encoding !== 'identity') {
        const decode = decoders[encoding];
        if (!decode) throw new HttpError('External response decompression failed or exceeded limit', undefined, undefined, mutating);
        try { response.body = await decode(response.body, { maxOutputLength: maxBytes }); }
        catch { throw new HttpError('External response decompression failed or exceeded limit', undefined, undefined, mutating); }
      }
      return response;
    }
  }
}
