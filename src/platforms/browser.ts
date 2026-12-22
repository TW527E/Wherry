import { existsSync } from 'node:fs';
import { PlatformError } from './parse.js';

export const BROWSER_CHOICES = ['auto', 'chrome', 'chrome-beta', 'msedge', 'msedge-beta', 'chromium', 'path'] as const;
export type BrowserChoice = (typeof BROWSER_CHOICES)[number];
export interface BrowserPlan { choice: BrowserChoice; channel?: string; executablePath?: string; description: string }
export interface ResolveBrowserInput { choice?: string; executablePath?: string; platform?: NodeJS.Platform; exists?: (path: string) => boolean }

export function browserCandidates(platform: NodeJS.Platform = process.platform): Record<'chrome' | 'msedge' | 'chromium', string[]> {
  if (platform === 'darwin') {
    return {
      chrome: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', `${process.env.HOME ?? ''}/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`],
      msedge: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      chromium: ['/Applications/Chromium.app/Contents/MacOS/Chromium', '/opt/homebrew/bin/chromium', '/usr/local/bin/chromium'],
    };
  }
  if (platform === 'win32') {
    const pf = process.env['PROGRAMFILES'] ?? 'C:\\Program Files';
    const pf86 = process.env['PROGRAMFILES(X86)'] ?? 'C:\\Program Files (x86)';
    const local = process.env['LOCALAPPDATA'] ?? '';
    return {
      chrome: [`${pf}\\Google\\Chrome\\Application\\chrome.exe`, `${pf86}\\Google\\Chrome\\Application\\chrome.exe`, ...(local ? [`${local}\\Google\\Chrome\\Application\\chrome.exe`] : [])],
      msedge: [`${pf}\\Microsoft\\Edge\\Application\\msedge.exe`, `${pf86}\\Microsoft\\Edge\\Application\\msedge.exe`],
      chromium: [],
    };
  }
  return {
    chrome: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/snap/bin/chrome'],
    msedge: ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'],
    chromium: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/snap/bin/chromium'],
  };
}

export function resolveBrowserPlan(input: ResolveBrowserInput = {}): BrowserPlan {
  const exists = input.exists ?? existsSync;
  const raw = (input.choice ?? 'auto').trim().toLowerCase();
  const explicitPath = input.executablePath?.trim();
  if (!(BROWSER_CHOICES as readonly string[]).includes(raw)) {
    throw new PlatformError(`Unknown browser choice "${raw}". Use one of: ${BROWSER_CHOICES.join(', ')}`, { code: 'InvalidBrowserChoice' });
  }
  const choice = raw as BrowserChoice;
  if (explicitPath) return { choice, executablePath: explicitPath, description: `explicit executable (${explicitPath})` };
  if (choice === 'path') throw new PlatformError('X_BROWSER=path requires CHROMIUM_PATH to point at a browser executable', { code: 'MissingBrowserPath' });

  const candidates = browserCandidates(input.platform ?? process.platform);
  const detect = (kind: 'chrome' | 'msedge' | 'chromium'): BrowserPlan | undefined => {
    const match = candidates[kind].find(exists);
    return match ? { choice, executablePath: match, description: `detected ${kind} (${match})` } : undefined;
  };
  if (choice === 'chrome' || choice === 'chrome-beta') return detect('chrome') ?? { choice, channel: choice, description: `system ${choice} via Playwright channel` };
  if (choice === 'msedge' || choice === 'msedge-beta') return detect('msedge') ?? { choice, channel: choice, description: `system ${choice} via Playwright channel` };
  if (choice === 'chromium') return detect('chromium') ?? { choice, channel: 'chromium', description: 'chromium via Playwright channel' };
  return detect('chrome') ?? detect('msedge') ?? detect('chromium') ?? { choice, channel: 'chrome', description: 'auto: system Chrome via Playwright channel' };
}

export function verifyBrowserPlan(plan: BrowserPlan, exists: (path: string) => boolean = existsSync, platform: NodeJS.Platform = process.platform): void {
  if (plan.executablePath && !exists(plan.executablePath)) {
    throw new PlatformError(`Browser executable not found: ${plan.executablePath}. Install a browser, set CHROMIUM_PATH, or choose another X_BROWSER value.`, { code: 'BrowserNotFound' });
  }
  if (plan.channel && platform === 'linux' && !plan.executablePath) {
    const c = browserCandidates(platform);
    if (![...c.chrome, ...c.msedge, ...c.chromium].some(exists)) {
      throw new PlatformError(`No system browser was detected for channel "${plan.channel}". Install google-chrome/chromium, or set X_BROWSER=path with CHROMIUM_PATH.`, { code: 'BrowserNotFound' });
    }
  }
}
