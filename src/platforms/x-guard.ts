import type { Page, Request } from 'playwright-core';

export const allowedHosts = new Set(['x.com', 'www.x.com', 'twitter.com', 'www.twitter.com', 'mobile.twitter.com', 'twimg.com', 'pbs.twimg.com', 'video.twimg.com']);
const isAllowedXHost = (host: string): boolean => { const h = host.toLowerCase(); return allowedHosts.has(h) || h.endsWith('.x.com') || h.endsWith('.twimg.com') || h.endsWith('.twitter.com'); };

/** A request that only reads, and only from X. */
export function isRead(request: Request): boolean {
  const url = new URL(request.url());
  return ['http:', 'https:'].includes(url.protocol) && isAllowedXHost(url.hostname) && ['GET', 'HEAD'].includes(request.method());
}

/** Keeps a page read-only, whatever its scripts try to do. */
export async function guardRoutes(page: Page): Promise<void> {
  await page.route('**/*', async route => { if (isRead(route.request())) await route.fallback(); else await route.abort(); });
}
