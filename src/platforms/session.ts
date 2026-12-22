import type { BrowserContext } from 'playwright-core';

export type StorageState = Awaited<ReturnType<BrowserContext['storageState']>>;
export interface SessionFile { kind: 'crosspost-x-session'; version: 1; handle: string; exportedAt: string; state: StorageState }
export const MAX_SESSION_BYTES = 256 * 1024;

const X_DOMAIN = /(^|\.)(x\.com|twitter\.com)$/i;
const isXDomain = (domain: string): boolean => X_DOMAIN.test(domain.replace(/^\./, ''));
const hasAuthCookie = (cookies: StorageState['cookies']): boolean => cookies.some(c => c.name === 'auth_token' && c.value.trim());

export function filterXState(state: StorageState): StorageState {
  return {
    cookies: (state.cookies || []).filter(c => isXDomain(c.domain)),
    origins: (state.origins || []).filter(o => { try { return isXDomain(new URL(o.origin).hostname); } catch { return false; } }),
  };
}

export function buildSessionFile(state: StorageState, handle: string): SessionFile {
  const filtered = filterXState(state);
  if (!hasAuthCookie(filtered.cookies)) throw new Error('This profile has no X auth cookie (auth_token). Log in first with `login`, then export.');
  return { kind: 'crosspost-x-session', version: 1, handle, exportedAt: new Date().toISOString(), state: filtered };
}

export function parseSessionFile(bytes: Uint8Array): SessionFile {
  if (bytes.length > MAX_SESSION_BYTES) throw new Error(`Session file too large (> ${MAX_SESSION_BYTES} bytes); this does not look like an X session`);
  let parsed: unknown;
  try { parsed = JSON.parse(new TextDecoder().decode(bytes)); } catch { throw new Error('Session file is not valid JSON'); }
  if (!parsed || typeof parsed !== 'object') throw new Error('Session file is not an object');
  const file = parsed as Partial<SessionFile>;
  if (file.kind !== 'crosspost-x-session') throw new Error('Not a crosspost X session file (wrong kind)');
  if (file.version !== 1) throw new Error(`Unsupported session file version: ${String(file.version)}`);
  if (!file.state || !Array.isArray(file.state.cookies)) throw new Error('Session file has no cookies');
  const cookies: StorageState['cookies'] = file.state.cookies
    .filter(c => c && typeof c.name === 'string' && typeof c.value === 'string' && typeof c.domain === 'string' && isXDomain(c.domain))
    .map(c => ({
      name: c.name, value: c.value, domain: c.domain,
      path: typeof c.path === 'string' && c.path.startsWith('/') ? c.path : '/',
      expires: typeof c.expires === 'number' && Number.isFinite(c.expires) ? c.expires : -1,
      httpOnly: c.httpOnly === true, secure: c.secure !== false,
      sameSite: (['Strict', 'Lax', 'None'] as const).includes(c.sameSite) ? c.sameSite : 'Lax',
    }));
  if (!hasAuthCookie(cookies)) throw new Error('Session file has no X auth cookie (auth_token); refusing to install');
  return {
    kind: 'crosspost-x-session', version: 1,
    handle: typeof file.handle === 'string' ? file.handle : '',
    exportedAt: typeof file.exportedAt === 'string' ? file.exportedAt : '',
    state: { cookies, origins: [] },
  };
}
