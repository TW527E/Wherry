import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { loadConfig } from '../src/config.js';
import { ArgonClient } from '../src/platforms/argon.js';
import { SharkeyClient } from '../src/platforms/sharkey.js';
import { TelegramClient } from '../src/platforms/telegram.js';
import type { HttpOptions, HttpResponse, PreparedImage, PublishPart, Transport } from '../src/types.js';

type Answer = { status?: number; body: unknown };
function server(respond: (method: string, body: string) => Answer) {
  const calls: Array<{ method: string; body: string; json: Record<string, unknown> }> = [];
  const transport: Transport = { async request(url: string, options: HttpOptions = {}): Promise<HttpResponse> {
    const body = typeof options.body === 'string' ? options.body : Buffer.from(options.body ?? []).toString('latin1');
    const method = url.replace(/^.*?\/(?:api|bot[^/]*|v2)\//, '');
    calls.push({ method, body, json: body.startsWith('{') ? JSON.parse(body) as Record<string, unknown> : {} });
    const { status = 200, body: answer } = respond(method, body);
    return { status, headers: { 'content-type': 'application/json' }, body: new TextEncoder().encode(JSON.stringify(answer)) };
  } };
  return { calls, transport };
}
const config = loadConfig({ DATA_DIR: join(tmpdir(), 'wherry-edit-unused'), DESTINATIONS: 'telegram,sharkey,argon',
  TELEGRAM_ENABLED: 'true', TELEGRAM_BOT_TOKEN: 'token', TELEGRAM_PUBLIC_CHAT_ID: '-100123', TELEGRAM_PRIVATE_CHAT_ID: '7',
  SHARKEY_ENABLED: 'true', SHARKEY_URL: 'https://sharkey.example', SHARKEY_TOKEN: 'secret', SHARKEY_USERNAME: 'owner', SHARKEY_DRIVE_FOLDER: '',
  ARGON_ENABLED: 'true', ARGON_URL: 'https://blog.example', ARGON_USERNAME: 'wherry', ARGON_APP_PASSWORD: 'abcd efgh' });
const picture = async (mark: string): Promise<PreparedImage> => ({ bytes: await sharp({ create: { width: 4, height: 4, channels: 3, background: '#c33' } }).jpeg().toBuffer(), mimeType: 'image/jpeg', alt: '', width: 4, height: 4, sha256: mark.repeat(64) });
const part = (text: string, extra: Partial<PublishPart> = {}): PublishPart => ({ key: 'k:0', sourcePostId: '1', text, media: [], sourceUrl: 'https://fixupx.com/owner/status/1', ...extra });
const context = { idempotencyKey: 'job:k:0' };

test('telegram edits text and captions in place, and leaves other media to a new message', async () => {
  let refuse = '';
  const { calls, transport } = server(method => refuse ? { status: 400, body: { ok: false, error_code: 400, description: refuse } }
    : { body: { ok: true, result: method === 'sendMediaGroup' ? [{ message_id: 5, chat: { id: 1 } }, { message_id: 6, chat: { id: 1 } }] : { message_id: 4, chat: { id: 1 } } } });
  const client = new TelegramClient(config.telegram, transport, () => new Date(0));
  const note = await client.publish(part('舊'), context);
  assert.deepEqual(await client.edit(note, part('新 <b>')), note, 'still the same message, sent when it was sent');
  assert.equal(calls.at(-1)!.method, 'editMessageText');
  assert.equal(calls.at(-1)!.json.message_id, 4);
  assert.match(String(calls.at(-1)!.json.text), /^新 &lt;b&gt;\n\n<a href/);
  assert.deepEqual(calls.map(call => call.json.link_preview_options), [{ is_disabled: true }, { is_disabled: true }], 'no card repeating the post');
  const linking = part('看 https://a.example/1');
  await client.publish(linking, context); await client.edit(note, linking);
  assert.deepEqual(calls.slice(-2).map(call => call.json.link_preview_options), [undefined, undefined], 'a link of the post\'s own is still previewed');
  const article = 'https://i.fixupx.com/friend/status/2', text = '看 <這個> https://a.example/1\n\n引用 friend 的推文';
  const quoting = part(text, { links: [{ start: text.length - 13, end: text.length, url: article }] });
  await client.publish(quoting, context); await client.edit(note, quoting);
  assert.deepEqual(calls.slice(-2).map(call => call.json.link_preview_options), [{ url: article }, { url: article }], 'the quoted tweet is the card, even after another link');
  await client.publish({ ...quoting, sensitive: true }, context);
  assert.deepEqual(calls.pop()!.json.link_preview_options, { is_disabled: true }, 'a card would show what the spoiler hides');
  assert.match(String(calls.at(-1)!.json.text), /^看 &lt;這個&gt; https:\/\/a\.example\/1\n\n<a href="https:\/\/i\.fixupx\.com\/friend\/status\/2">引用 friend 的推文<\/a>\n\n<a href="[^"]+">X 原文<\/a>$/);
  const [one, two, other] = await Promise.all([picture('a'), picture('b'), picture('c')]);
  const album = await client.publish(part('舊', { media: [one!, two!] }), context);
  assert.equal(client.editable(album, part('新', { media: [one!, two!] })), true);
  await client.edit(album, part('新', { media: [one!, two!] }));
  assert.equal(calls.at(-1)!.method, 'editMessageCaption');
  assert.equal(calls.at(-1)!.json.message_id, 5);
  for (const media of [[one!], [two!, one!], [one!, other!], []]) assert.equal(client.editable(album, part('新', { media })), false);
  assert.equal(client.editable(album, part('新', { media: [one!, two!], sensitive: true })), false, 'a cover over the pictures needs new messages');
  assert.equal(client.editable(note, part('新', { media: [one!] })), false);
  for (refuse of ['Bad Request: message is not modified', 'Bad Request: message to edit not found']) await client.edit(note, part('新'));
  refuse = 'Bad Request: message can\'t be edited';
  await assert.rejects(client.edit(note, part('新')), /can't be edited/);
});

test('sharkey edits the note itself, naming its unchanged files again', async () => {
  let files = 0, gone = false;
  const { calls, transport } = server(method => {
    if (method === 'users/show') return { body: { id: 'me', username: 'owner', host: null } };
    if (method === 'meta') return { body: { maxNoteTextLength: 3000 } };
    if (method === 'drive/files/create') return { body: { id: `file${++files}`, comment: null, isSensitive: false } };
    if (method === 'notes/edit' && gone) return { status: 400, body: { error: { code: 'NO_SUCH_NOTE', message: 'No such note.' } } };
    return { body: { createdNote: { id: 'note1' } } };
  });
  const client = new SharkeyClient(config.sharkey, transport);
  const [one, two, other] = await Promise.all([picture('a'), picture('b'), picture('c')]);
  const quote = { id: 'quoted' };
  const ref = await client.publish(part('舊', { media: [one!, two!], quote }), context);
  const after = await client.edit(ref, part('新', { media: [one!, other!], quote }));
  assert.equal(after.id, 'note1'); assert.equal(after.url, ref.url);
  const { i: _token, ...sent } = calls.at(-1)!.json;
  assert.deepEqual(sent, { editId: 'note1', text: '新', visibility: 'public', localOnly: false, fileIds: ['file1', 'file3'], renoteId: 'quoted' });
  assert.equal(files, 3, 'only the new picture is uploaded');
  assert.deepEqual(after.media!.map(item => item.id), ['file1', 'file3']);
  assert.equal((await client.edit(after, part('只剩文字'))).media, undefined);
  assert.ok(!('fileIds' in calls.at(-1)!.json));
  gone = true;
  assert.equal((await client.edit(ref, part('新'))).id, 'note1', 'a note deleted by hand stays deleted');
});

test('argon rewrites the same 說說 and keeps its date', async () => {
  let uploads = 0, status = 200;
  const { calls, transport } = server(method => method === 'media' ? { status: 201, body: { id: ++uploads, source_url: `https://blog.example/${uploads}.jpg` } }
    : status !== 200 ? { status, body: { code: status === 404 ? 'rest_post_invalid_id' : 'rest_cannot_edit', message: 'no' } }
      : { status: method === 'shuoshuo' ? 201 : 200, body: { id: 9, type: 'shuoshuo', link: 'https://blog.example/shuoshuo/9/' } });
  const client = new ArgonClient(config.argon, transport);
  const [one, two] = await Promise.all([picture('a'), picture('b')]);
  const ref = await client.publish(part('舊', { sections: [{ text: '一', media: [one!] }, { text: '二', media: [] }] }), context);
  const after = await client.edit(ref, part('新', { sections: [{ text: '一改', media: [one!] }, { text: '二', media: [two!] }] }));
  assert.equal(calls.at(-1)!.method, 'shuoshuo/9');
  assert.deepEqual(Object.keys(calls.at(-1)!.json), ['content'], 'status and date are left alone');
  const content = String(calls.at(-1)!.json.content);
  assert.match(content, /一改[\s\S]*1\.jpg[\s\S]*二[\s\S]*2\.jpg/);
  assert.equal(uploads, 2);
  assert.deepEqual(after, { ...ref, media: [{ sha256: 'a'.repeat(64), id: '1', url: 'https://blog.example/1.jpg' }, { sha256: 'b'.repeat(64), id: '2', url: 'https://blog.example/2.jpg' }] });
  await client.edit(ref, part('', { sections: [{ text: '看 https://a.example/?a=1&b=2。\n第二行\n\n引用說說', links: [{ start: 35, end: 39, url: 'https://blog.example/shuoshuo/3/' }], media: [] }] }));
  assert.ok(String(calls.at(-1)!.json.content).startsWith('<!-- wp:paragraph -->\n<p>看 <a href="https://a.example/?a=1&amp;b=2">https://a.example/?a=1&amp;b=2</a>。<br>第二行</p>\n<!-- /wp:paragraph -->\n\n<!-- wp:paragraph -->\n<p><a href="https://blog.example/shuoshuo/3/">引用說說</a></p>'), String(calls.at(-1)!.json.content));
  status = 404; await client.edit(ref, part('新'));
  status = 403; await assert.rejects(client.edit(ref, part('新')), /HTTP 403/);
});

test('an answer that does not confirm a deletion is not taken for one', async () => {
  const answer: { status: number; body: string } = { status: 200, body: '<html>維護中</html>' };
  const transport: Transport = { async request() { return { status: answer.status, headers: {}, body: new TextEncoder().encode(answer.body) }; } };
  const sharkey = new SharkeyClient(config.sharkey, transport), argon = new ArgonClient(config.argon, transport);
  await assert.rejects(sharkey.retract({ id: 'note1' }));
  await assert.rejects(argon.retract({ id: '9' }));
  Object.assign(answer, { status: 404 });
  await assert.rejects(argon.retract({ id: '9' }), /HTTP 404/, 'a proxy\'s own 404');
  answer.body = JSON.stringify({ code: 'rest_no_route', message: '找不到符合網址及要求方法的路由。', data: { status: 404 } });
  await assert.rejects(argon.retract({ id: '9' }), /show_in_rest/);
  await assert.rejects(argon.edit({ id: '9' }, part('新')), /show_in_rest/);
  answer.body = JSON.stringify({ code: 'rest_post_invalid_id', message: '文章 ID 無效。', data: { status: 404 } });
  await argon.retract({ id: '9' }); await argon.edit({ id: '9' }, part('新'));
  Object.assign(answer, { status: 204, body: '' });
  await sharkey.retract({ id: 'note1' });
});
