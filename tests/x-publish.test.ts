import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Page, Route } from 'playwright-core';
import { loadConfig } from '../src/config.js';
import { browserCandidates } from '../src/platforms/browser.js';
import type { PlatformError } from '../src/platforms/parse.js';
import { XClient } from '../src/platforms/x.js';
import type { PublishPart } from '../src/types.js';

/**
 * Runs the real browser against a stand-in for x.com served from memory; nothing here reaches the network.
 * Checked against the signed-in site on 2026-12-23 by pressing Post with every write blocked: element names, the second
 * compose box behind the dialog, the text box and the answered post that arrive after the post button, the button that
 * stays on during uploads, the upload sequence, the space X adds after the text and the shape of the request. One text
 * post was then really published and deleted.
 */
const browser = Object.values(browserCandidates()).flat().find(path => existsSync(path));
const skip = browser ? false : 'no Chromium-based browser is installed';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const part = (overrides: Partial<PublishPart> = {}): PublishPart => ({ key: 'a:0', sourcePostId: '1', text: 'Hello 世界\nline two & #tag', media: [], ...overrides });
const image = { bytes: png, mimeType: 'image/png' as const, alt: '', width: 1, height: 1, sha256: 'x' };

interface FakeX {
  account: string;
  /** Rewrites what the compose page would send. */
  tamper?: string;
  answer: (operation: string, variables: Record<string, any>) => { status?: number; body?: unknown; drop?: boolean };
  posts: Set<string>;
  badUpload?: boolean | 429;
  /** Which visit to a post's page, counted from 1, never gets to show the post. */
  blank?: number;
  visits: number;
  writes: Array<{ operation: string; variables: Record<string, any> }>;
  stray: string[];
}

/** At this width X shows only the picture, so the account name is in the picture's id alone. */
const nav = (account: string): string => `<div data-testid="SideNav_AccountSwitcher_Button"><div data-testid="UserAvatar-Container-${account}"></div></div>`;
const script = `
  const post = (operation, variables) => fetch('https://x.com/i/api/graphql/q1/' + operation, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ variables, queryId: 'q1' }) });
  post('FavoriteTweet', { tweet_id: '5' }).catch(() => {});
  for (const path of ['graphql/viewer_context.json', 'flow/timeline.json']) fetch('https://x.com/i/api/1.1/' + path, { method: 'POST', body: '{}' }).catch(() => {});
  fetch('https://x.com/i/api/1.1/account/update.json', { method: 'POST', body: 'x' }).catch(() => {});`;
const compose = (x: FakeX): string => `<!doctype html><meta charset="utf-8"><body>
  <main><input type="file" multiple data-testid="fileInput"><button data-testid="tweetButtonInline" disabled>Post</button></main>${nav(x.account)}
  <div role="dialog"><div id="files"></div><input type="file" multiple data-testid="fileInput"><button data-testid="tweetButton">Post</button></div>
  <script>${script}
  const q = new URLSearchParams(location.search), media = [], dialog = document.querySelector('[role=dialog]'), button = dialog.querySelector('button');
  // X draws the post button first. The text box, then the post being answered, arrive later and push it down.
  // Until that post is there, pressing the button would send the answer as a post of its own.
  const mount = (id, text) => { if (!dialog.querySelector('#' + id)) { dialog.insertAdjacentHTML('afterbegin', '<div id="' + id + '" style="height:120px"></div>'); dialog.querySelector('#' + id).textContent = text; } };
  const editor = () => { mount('editor', q.get('text')); dialog.querySelector('#editor').dataset.testid = 'tweetTextarea_0'; };
  setTimeout(editor, 250);
  if (q.get('in_reply_to')) setTimeout(() => { mount('answered', 'the post before it'); dialog.querySelector('#answered').dataset.testid = 'tweet'; }, 600);
  button.onmousedown = editor;
  dialog.querySelector('input').onchange = async event => {
    dialog.querySelector('#files').innerHTML = '<div data-testid="attachments">files</div>';
    for (const file of event.target.files) {
      const to = command => 'https://upload.x.com/i/media/upload.json?command=' + command, body = await file.arrayBuffer();
      const { media_id_string: id } = await (await fetch(to('INIT') + '&total_bytes=' + body.byteLength, { method: 'POST' })).json();
      await fetch(to('APPEND') + '&media_id=' + id + '&segment_index=0', { method: 'POST', body });
      await new Promise(done => setTimeout(done, 150));
      await fetch(to('FINALIZE') + '&media_id=' + id, { method: 'POST' });
      media.push({ media_id: id, tagged_users: [] });
    }
  };
  button.onclick = () => {
    const v = { tweet_text: q.get('text') + ' ', media: { media_entities: media, possibly_sensitive: false }, semantic_annotation_ids: [], disallowed_reply_options: null };
    if (dialog.querySelector('#answered')) v.reply = { in_reply_to_tweet_id: q.get('in_reply_to'), exclude_reply_user_ids: [] };
    ${x.tamper ?? ''}
    post('CreateTweet', v); post('CreateTweet', v).catch(() => {});
  };</script>`;
const status = (x: FakeX, id: string): string => `<!doctype html><meta charset="utf-8"><body>${nav(x.account)}<main></main><script>${script}
  fetch('https://x.com/i/api/graphql/q2/TweetDetail').then(r => r.json()).then(() => {
    document.querySelector('main').innerHTML = '<article data-testid="tweet"><a href="/owner/status/${id}"><time>now</time></a><button data-testid="caret">…</button></article>';
    document.querySelector('[data-testid=caret]').onclick = () => {
      document.body.insertAdjacentHTML('beforeend', '<div role="menuitem" id="del">刪除</div><div role="menuitem" data-testid="pin">釘選到個人檔案</div>');
      document.querySelector('#del').onclick = () => {
        document.body.insertAdjacentHTML('beforeend', '<button data-testid="confirmationSheetConfirm">刪除</button><button data-testid="confirmationSheetCancel">取消</button>');
        document.querySelector('[data-testid=confirmationSheetConfirm]').onclick = () => post('DeleteTweet', { tweet_id: '${id}' });
      };
    };
  });</script>`;
const detail = (x: FakeX, id: string): unknown => ({ data: { entries: [{ entryId: `tweet-${id}`, content: { itemContent: {
  tweet_results: x.posts.has(id) ? { result: { rest_id: id, legacy: { id_str: id, full_text: 'copy' }, edit_control: { edit_tweet_ids: [id] } } } : {},
} } }] } });

let client: XClient, page: Page, x: FakeX;
const directory = mkdtempSync(join(tmpdir(), 'wherry-x-publish-'));
const reset = (overrides: Partial<FakeX> = {}): void => {
  x = { account: 'owner', posts: new Set(['77']), writes: [], stray: [], visits: 0, answer: () => ({ body: { data: { create_tweet: { tweet_results: { result: { rest_id: '9001' } } } } } }), ...overrides };
};
async function serve(route: Route): Promise<void> {
  const request = route.request(), url = new URL(request.url());
  const json = (body: unknown, code = 200) => route.fulfill({ status: code, contentType: 'application/json', headers: { 'access-control-allow-origin': 'https://x.com' }, body: JSON.stringify(body) });
  if (url.hostname === 'upload.x.com') return x.badUpload ? json({}, x.badUpload === 429 ? 429 : 400) : json({ media_id_string: '555' }, url.search.includes('INIT') ? 202 : 201);
  const operation = url.pathname.match(/\/graphql\/\w+\/(\w+)$/)?.[1];
  if (operation === 'TweetDetail') return json(detail(x, new URL(request.headers().referer ?? request.frame().url()).pathname.split('/').pop() || new URL(request.frame().url()).pathname.split('/').pop()!));
  if (request.method() === 'POST' && operation && ['CreateTweet', 'DeleteTweet'].includes(operation)) {
    const { variables } = request.postDataJSON() as { variables: Record<string, any> };
    x.writes.push({ operation, variables });
    const { status: code, body, drop } = x.answer(operation, variables);
    return drop ? route.abort('connectionreset') : json(body, code);
  }
  if (request.method() !== 'GET') { x.stray.push(url.pathname); return json({}); }
  const html = url.pathname === '/intent/post' ? compose(x) : ++x.visits === x.blank ? nav(x.account) : status(x, url.pathname.split('/').pop()!);
  return route.fulfill({ contentType: 'text/html', body: html });
}
const attempt = (overrides: Partial<PublishPart> = {}, parent?: string): Promise<PlatformError> =>
  client.publish(part(overrides), { idempotencyKey: 'k', ...(parent ? { parent: { id: parent } } : {}) }).then(() => assert.fail('expected the post to fail'), error => error);

before(async () => {
  if (!browser) return;
  client = new XClient(loadConfig({ DATA_DIR: directory, X_ENABLED: 'true', X_PUBLISH: 'true', X_HANDLE: 'owner', X_BROWSER: 'path', CHROMIUM_PATH: browser, X_SANDBOX: 'false' }).x);
  page = await (client as unknown as { browserPage(): Promise<Page> }).browserPage();
  await page.context().route('**/*', serve);
});
after(async () => { await client?.close(); rmSync(directory, { recursive: true, force: true }); });

test('a post goes out once, exactly as written, and nothing else the page tries to change is let through', { skip }, async () => {
  reset();
  const ref = await client.publish(part(), { idempotencyKey: 'k' });
  assert.equal(ref.id, '9001');
  assert.equal(ref.url, 'https://x.com/owner/status/9001');
  assert.deepEqual(x.writes.map(w => [w.operation, w.variables.tweet_text]), [['CreateTweet', 'Hello 世界\nline two & #tag ']]);
  assert.equal(x.writes[0]!.variables.reply, undefined);
  assert.deepEqual(x.stray, []);
  assert.equal(page.context().pages().length, 1, 'the tab used for writing is closed again');
});

test('a thread continues under the post before it, with its pictures', { skip }, async () => {
  reset();
  await client.publish(part({ media: [image, image] }), { idempotencyKey: 'k', parent: { id: '8000' }, root: { id: '7000' } });
  assert.equal(x.writes[0]!.variables.reply.in_reply_to_tweet_id, '8000');
  assert.equal(x.writes[0]!.variables.media.media_entities.length, 2);
  await client.publish(part(), { idempotencyKey: 'k2', parent: { id: '8001' }, root: { id: '7000' } });
  assert.equal(x.writes[1]?.variables.reply.in_reply_to_tweet_id, '8001', 'nothing to upload, so only waiting for the post before it keeps this a reply');
});

test('a post that differs from what was asked for never leaves the browser', { skip }, async () => {
  for (const [tamper, reason, overrides] of [
    ["v.tweet_text = 'something else';", /not the text to post/, {}],
    ["v.tweet_text = v.tweet_text.replace('line two', 'linetwo');", /not the text to post/, {}],
    ['v.media.media_entities = [];', /0 of 1 files/, { media: [image] }],
    ["v.reply = { in_reply_to_tweet_id: '1' };", /reply to another post/, {}],
  ] as const) {
    reset({ tamper });
    const error = await attempt(overrides as Partial<PublishPart>);
    assert.match(error.message, reason);
    assert.equal(error.uncertain, false);
    assert.deepEqual(x.writes, []);
  }
});

test('a file X does not take stops the post', { skip }, async () => {
  reset({ badUpload: true });
  const error = await attempt({ media: [image] });
  assert.match(error.message, /did not take a file/);
  assert.equal(error.uncertain, false);
  assert.deepEqual(x.writes, []);
});

test('nothing is posted from the wrong account or with X_PUBLISH off', { skip }, async () => {
  reset({ account: 'someone_else' });
  assert.match((await attempt()).message, /signed in as @someone_else, not @owner/);
  assert.deepEqual(x.writes, []);
  const off = new XClient(loadConfig({ DATA_DIR: directory, X_ENABLED: 'true', X_HANDLE: 'owner' }).x);
  await assert.rejects(off.publish(part(), { idempotencyKey: 'k' }), /X_PUBLISH is off/);
});

test('X saying no is certain, X saying nothing is not', { skip }, async () => {
  reset({ answer: () => ({ body: { errors: [{ code: 226, message: 'This request looks like it might be automated.' }], data: {} } }) });
  const refused = await attempt();
  assert.deepEqual([refused.code, refused.uncertain, refused.retryAfter], ['X_REFUSED', false, 86400]);
  reset({ badUpload: 429 });
  const upload = await attempt({ media: [image] });
  assert.deepEqual([upload.code, upload.retryAfter, x.writes.length], ['X_REFUSED', 86400, 0]);
  reset({ answer: () => ({ status: 403, body: { errors: [{ code: 187, message: 'Status is a duplicate.' }] } }) });
  const duplicate = await attempt();
  assert.deepEqual([duplicate.code, duplicate.uncertain, duplicate.transient], ['X_187', false, false]);
  reset({ answer: () => ({ body: { errors: [{ code: 501, message: 'Daily post limit.' }] } }) });
  assert.equal((await attempt()).code, 'X_REFUSED');
  reset({ answer: () => ({ body: { data: { create_tweet: { tweet_results: {} } } } }) });
  assert.equal((await attempt()).uncertain, true);
  reset({ answer: () => ({ status: 503, body: {} }) });
  assert.equal((await attempt()).uncertain, true);
});

test('only the recorded copy is deleted, and a copy that is already gone counts as deleted', { skip }, async () => {
  reset({ answer: () => ({ body: { data: { delete_tweet: { tweet_results: {} } } } }) });
  await client.retract({ id: '77' });
  assert.deepEqual(x.writes, [{ operation: 'DeleteTweet', variables: { tweet_id: '77' } }]);
  reset();
  await client.retract({ id: '78' });
  assert.deepEqual(x.writes, []);
});

test('a post whose page does not come up is loaded again before it is given up on', { skip }, async () => {
  reset({ blank: 2, answer: () => ({ body: { data: { delete_tweet: { tweet_results: {} } } } }) });
  await client.retract({ id: '77' });
  assert.equal(x.visits, 3, 'one look to see whether it still exists, one blank page, one that works');
  assert.deepEqual(x.writes, [{ operation: 'DeleteTweet', variables: { tweet_id: '77' } }]);
});
