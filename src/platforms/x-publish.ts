import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Locator, Page, Request, Response } from 'playwright-core';
import type { PreparedMedia, PublishPart, RemoteRef } from '../types.js';
import { nonempty, object, PlatformError } from './parse.js';
import { isRead } from './x-guard.js';

/**
 * Writes to X through its own compose page, the way the owner would. X forbids scripting its website, so this only runs
 * when X_PUBLISH is on, and every page used here refuses any request that would change something other than the one
 * thing being asked for.
 */

type Operation = 'CreateTweet' | 'DeleteTweet';
type Variables = Record<string, unknown>;
interface Gate {
  /** Lets exactly one matching request through, after `check` has read what it says. */
  arm(): void;
  sent: boolean;
  problem?: string;
}

const COMPOSE_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
const ANSWER_TIMEOUT_MS = 45_000;
/** Premium accounts can have X hold a post back for up to a minute, so it can be undone. */
const DEPARTURE_TIMEOUT_MS = 90_000;
/** A button still standing there this long after being clicked was missed: something moved it at that moment. */
const MISSED_CLICK_MS = 3_000;
/** The home page behind the compose window has a compose box of its own. */
const COMPOSER = '[role="dialog"]';
/** After X turns a post down as automated or over its limits, nothing else is posted for a day. */
export const X_REFUSAL_HOLD_SECONDS = 24 * 3600;
/**
 * Codes from X's own web client. 27/32/64/326: locked, signed out, suspended. 88/185/205/344/501: too much in too
 * short a time. 224/226/228/381/382/429: taken for spam or automation.
 */
const REFUSALS = new Set([27, 32, 64, 88, 185, 205, 224, 226, 228, 326, 344, 381, 382, 429, 501]);
const NOT_FOUND = new Set([34, 144]);

const operationOf = (value: string): string | undefined => {
  try { return new URL(value).pathname.match(/\/graphql\/[^/]+\/(\w+)$/)?.[1]; } catch { return undefined; }
};
const isUpload = (url: URL): boolean => /\/media\/(?:upload|metadata)\b/.test(url.pathname);
const squash = (text: string): string => text.normalize('NFC').trimEnd();
const failure = (message: string, options: ConstructorParameters<typeof PlatformError>[1] = {}): PlatformError => new PlatformError(`X: ${message}`, options);
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200);

/** Everything but reading, uploading the files of this post and the one armed request is refused. */
async function gateWrites(page: Page, operation: Operation, check: (variables: Variables) => string | undefined): Promise<Gate> {
  let armed = false;
  const gate: Gate = { sent: false, arm: () => { armed = true; } };
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    if (isRead(request)) return route.fallback();
    if (request.method() !== 'POST' || url.protocol !== 'https:' || !/(?:^|\.)x\.com$/i.test(url.hostname)) return route.abort();
    if (operation === 'CreateTweet' && isUpload(url)) return route.fallback();
    if (operationOf(request.url()) !== operation || !armed) return route.abort();
    armed = false;
    gate.problem = check(object(object(postData(request))?.variables) ?? {});
    if (gate.problem) return route.abort();
    gate.sent = true;
    return route.fallback();
  });
  return gate;
}

function postData(request: Request): unknown {
  try { return request.postDataJSON(); } catch { return undefined; }
}

export function shownAccounts(switcher: Locator): Promise<string[]> {
  return switcher.evaluate((node: Element) => [
    ...((node as HTMLElement).innerText.match(/@\w{1,15}/g) ?? []).map(name => name.slice(1)),
    ...Array.from(node.querySelectorAll('[data-testid^="UserAvatar-Container-"]')).map(n => n.getAttribute('data-testid')!.slice('UserAvatar-Container-'.length)),
  ]).catch((): string[] => []);
}

/** The page has to be signed in as the configured account before anything is written from it. */
async function requireAccount(page: Page, handle: string): Promise<void> {
  const switcher = page.locator('[data-testid="SideNav_AccountSwitcher_Button"]');
  if (!await switcher.waitFor({ state: 'attached', timeout: COMPOSE_TIMEOUT_MS }).then(() => true, () => false)) {
    throw failure('the browser is not signed in, so nothing was sent; sign in again', { code: 'X_SIGNED_OUT' });
  }
  const shown = await shownAccounts(switcher);
  if (!shown.length) throw failure('the page does not show which account is signed in, so nothing was sent (its layout may have changed)', { code: 'X_ACCOUNT_UNKNOWN' });
  const other = shown.find(name => name.toLowerCase() !== handle.toLowerCase());
  if (other) throw failure(`the browser is signed in as @${other}, not @${handle}, so nothing was sent`, { code: 'X_WRONG_ACCOUNT' });
}

const errorCodes = (payload: unknown): number[] => {
  const errors = object(payload)?.errors;
  return Array.isArray(errors) ? errors.flatMap(e => { const code = object(e)?.code ?? object(object(e)?.extensions)?.code; return typeof code === 'number' ? [code] : []; }) : [];
};

function refusal(what: string, status: number, payload: unknown): PlatformError {
  const codes = errorCodes(payload), errors = object(payload)?.errors;
  const said = Array.isArray(errors) ? errors.map(e => object(e)?.message).find(nonempty) : undefined;
  const stop = status === 429 || codes.some(code => REFUSALS.has(code));
  return failure(`${what} was refused${codes.length ? ` (${codes.join(', ')})` : ` (HTTP ${status})`}${said ? `: ${said.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`, {
    status, code: stop ? 'X_REFUSED' : codes.length ? `X_${codes[0]}` : undefined,
    ...(stop ? { transient: true, retryAfter: X_REFUSAL_HOLD_SECONDS } : {}),
  });
}

/** Clicks, then waits for X's answer. Before the request leaves, any failure is certain; after it, only X's own answer is. */
async function send(page: Page, gate: Gate, operation: Operation, what: string, button: Locator, departureMs = DEPARTURE_TIMEOUT_MS): Promise<{ status: number; payload: unknown }> {
  const answered = new Promise<Response>(resolve => {
    page.on('response', r => { if (operationOf(r.url()) === operation && r.request().method() === 'POST') resolve(r); });
  });
  gate.arm();
  let clickError: unknown;
  await button.click({ timeout: 10_000 }).catch((error: unknown) => { clickError = error; });
  const until = Date.now() + (clickError ? 3_000 : departureMs);
  let missed = Date.now() + MISSED_CLICK_MS;
  while (!gate.sent && !gate.problem && Date.now() < until && !page.isClosed()) {
    await page.waitForTimeout(100).catch(() => undefined);
    if (clickError || gate.sent || gate.problem || Date.now() < missed) continue;
    // The gate lets one request through however often this is clicked.
    if (await button.isVisible().catch(() => false)) await button.click({ timeout: 1_000 }).catch(() => undefined);
    missed = Date.now() + MISSED_CLICK_MS;
  }
  if (gate.problem) throw failure(`${what} was stopped before it left the browser: ${gate.problem}`, { code: 'X_MISMATCH' });
  if (!gate.sent) {
    // Closing the tab first settles it: whatever the page still had in mind can no longer be sent.
    await page.close().catch(() => undefined);
    if (!gate.sent) throw failure(`${what} never left the browser${clickError ? `: ${reasonOf(clickError)}` : ''}`, { transient: true });
  }
  const response = await Promise.race([answered, page.waitForTimeout(ANSWER_TIMEOUT_MS).then(() => undefined, () => undefined)]);
  const payload = await response?.json().catch(() => undefined) as unknown;
  if (!response || response.status() >= 500 || (payload === undefined && response.status() < 400)) {
    throw failure(`${what} was sent, but X's answer could not be read; check X before trying again`, { uncertain: true });
  }
  return { status: response.status(), payload };
}

async function certain<T>(what: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (error instanceof PlatformError) throw error;
    throw failure(`${what}: ${reasonOf(error)}`, { transient: true });
  }
}

function mismatch(part: PublishPart, replyTo: string | undefined, variables: Variables): string | undefined {
  if (typeof variables.tweet_text !== 'string' || squash(variables.tweet_text) !== squash(part.text)) return 'the text in the compose box is not the text to post';
  const media = object(variables.media)?.media_entities;
  const attached = Array.isArray(media) ? media.length : 0;
  if (attached !== part.media.length) return `${attached} of ${part.media.length} files were attached`;
  const parent = object(variables.reply)?.in_reply_to_tweet_id;
  if ((parent ?? undefined) !== replyTo) return replyTo ? 'it is not a reply to the post before it' : 'it is a reply to another post';
  return undefined;
}

export async function createPost(page: Page, handle: string, part: PublishPart, replyTo?: string): Promise<RemoteRef> {
  const gate = await certain('could not open the compose page', async () => {
    const gate = await gateWrites(page, 'CreateTweet', variables => mismatch(part, replyTo, variables));
    const query = [`text=${encodeURIComponent(part.text)}`, ...(replyTo ? [`in_reply_to=${encodeURIComponent(replyTo)}`] : [])].join('&');
    await page.goto(`https://x.com/intent/post?${query}`, { waitUntil: 'domcontentloaded', timeout: COMPOSE_TIMEOUT_MS });
    await requireAccount(page, handle);
    return gate;
  });
  const composer = page.locator(COMPOSER).filter({ has: page.locator('[data-testid="tweetButton"]') }).first();
  const button = composer.locator('[data-testid="tweetButton"]').first();
  await certain('the compose page is not ready', async () => {
    await button.waitFor({ state: 'visible', timeout: COMPOSE_TIMEOUT_MS });
    // The button is drawn before the text box, which then pushes it down: a click in between lands beside it.
    const box = composer.locator('[data-testid="tweetTextarea_0"]').first();
    await box.waitFor({ state: 'visible', timeout: COMPOSE_TIMEOUT_MS });
    if (part.text.trim()) await box.filter({ hasText: /\S/ }).waitFor({ timeout: 5_000 }).catch(() => undefined);
    // Until the post being answered is shown, X would send the answer as a post of its own.
    if (replyTo) await composer.locator('[data-testid="tweet"]').first().waitFor({ state: 'visible', timeout: COMPOSE_TIMEOUT_MS });
    if (part.media.length) {
      await withFiles(part.media, async paths => {
        const uploaded = uploads(page, paths.length);
        await composer.locator('input[data-testid="fileInput"]').first().setInputFiles(paths, { timeout: COMPOSE_TIMEOUT_MS });
        await composer.locator('[data-testid="attachments"]').first().waitFor({ state: 'visible', timeout: COMPOSE_TIMEOUT_MS });
        await uploaded;
      });
    }
  });
  const { status, payload } = await send(page, gate, 'CreateTweet', 'the post', button, part.media.some(file => file.mimeType === 'video/mp4') ? UPLOAD_TIMEOUT_MS : undefined);
  const created = object(object(object(object(object(payload)?.data)?.create_tweet)?.tweet_results)?.result);
  const id = created?.rest_id ?? object(created?.legacy)?.id_str;
  if (typeof id === 'string' && /^\d+$/.test(id)) return { id, url: `https://x.com/${handle}/status/${id}`, sentAt: new Date().toISOString() };
  if (status >= 400 || errorCodes(payload).length) throw refusal('the post', status, payload);
  throw failure('the post was sent, but X did not say which post it became; check X before trying again', { uncertain: true });
}

async function withFiles(media: PreparedMedia[], run: (paths: string[]) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'wherry-x-'));
  try {
    await run(await Promise.all(media.map(async (file, i) => {
      if ('path' in file) return file.path;
      const path = join(directory, `${i + 1}.${file.mimeType === 'image/png' ? 'png' : 'jpg'}`);
      await writeFile(path, file.bytes, { mode: 0o600 });
      return path;
    })));
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/**
 * Settles once X has taken in every file. The post button is no guide: it can be pressed while files are still on their
 * way. A video may be processed for a while after that, and X holds the post back until it is done.
 */
function uploads(page: Page, files: number): Promise<void> {
  const finished = new Promise<void>((resolve, reject) => {
    let done = 0;
    page.on('response', response => {
      const url = new URL(response.url());
      if (response.request().method() !== 'POST' || !isUpload(url)) return;
      if (response.status() === 429) reject(refusal('the upload', 429, undefined));
      else if (response.status() >= 400) reject(new Error(`X did not take a file (HTTP ${response.status()})`));
      else if (url.searchParams.get('command') === 'FINALIZE' && ++done === files) resolve();
    });
  });
  const late = page.waitForTimeout(UPLOAD_TIMEOUT_MS).then(() => { throw new Error('the files did not finish uploading'); });
  const settled = Promise.race([finished, late]);
  // Nobody is waiting yet if choosing the files fails first; that failure is the one to report.
  settled.catch(() => undefined);
  return settled;
}

export async function deletePost(page: Page, handle: string, id: string): Promise<void> {
  const gate = await certain('could not open the post to delete', async () => {
    const gate = await gateWrites(page, 'DeleteTweet', variables => variables.tweet_id === id ? undefined : 'it names another post');
    const article = page.locator('article[data-testid="tweet"]').filter({ has: page.locator(`a[href$="/status/${id}"] time`) }).first();
    for (let tries = 1; ; tries++) {
      await page.goto(`https://x.com/${encodeURIComponent(handle)}/status/${id}`, { waitUntil: 'domcontentloaded', timeout: COMPOSE_TIMEOUT_MS });
      await requireAccount(page, handle);
      try {
        await article.locator('[data-testid="caret"]').first().click({ timeout: tries * 5_000 });
        await page.locator('[role="menuitem"]').filter({ hasText: /^\s*(?:Delete|刪除|删除|削除)/i }).first().click({ timeout: tries * 5_000 });
        return gate;
      } catch (error) {
        // The page of a post made moments ago can stay unusable until it is loaded again.
        if (tries === 3) throw error;
      }
    }
  });
  const { status, payload } = await send(page, gate, 'DeleteTweet', 'the deletion', page.locator('[data-testid="confirmationSheetConfirm"]').first());
  const codes = errorCodes(payload);
  if (codes.some(code => NOT_FOUND.has(code))) return;
  if (status >= 400 || codes.length || !object(object(payload)?.data)?.delete_tweet) throw refusal('the deletion', status, payload);
}
