// tools/composio-connection/test/send-a-file-through-a-composio-upload.test.mjs: the two-request upload with a stubbed Composio.
// The key is a stand-in; the upload address is made up and must never appear in an answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeComposioProxy, Refused } from '../read-data/composio-call.mjs';
import { sendAFileThroughAComposioUpload } from '../do-work/send-a-file-through-a-composio-upload.mjs';

const STAND_IN_KEY = 'stand-in-key-not-real';
const UPLOAD = 'https://uploads.example.test/upload/files?upload_id=made-up-session-0001';
const reply = body => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const stubbed = answers => {
  const sent = [];
  const proxy = makeComposioProxy({
    read: () => STAND_IN_KEY,
    send: async (url, init) => {
      sent.push({ url: url.toString(), headers: init.headers, body: JSON.parse(init.body) });
      return reply(answers[Math.min(sent.length - 1, answers.length - 1)]);
    },
  });
  return { sent, proxy };
};
const request = {
  account_id: 'ca_1',
  user_id: 'owner-1',
  open: { endpoint: 'https://uploads.example.test/upload/files?uploadType=resumable', method: 'POST', body: { title: 'A made-up file' }, parameters: [{ name: 'X-Upload-Content-Type', value: 'video/mp4', in: 'header' }] },
  file: { share_url: 'https://files.example.test/share/abc?sig=made-up', media_type: 'video/mp4', byte_length: 1000 },
};
const opened = { successful: true, status: 200, data: {}, headers: { Location: UPLOAD } };
const took = { successful: true, status: 200, data: { id: 'made-up-id', status: { uploadStatus: 'uploaded' } } };

test('it opens the upload, then hands Composio the share as binary_body for the upload address, and answers only the app\'s answer', async () => {
  const s = stubbed([opened, took]);
  const answer = await sendAFileThroughAComposioUpload(request, { proxy: s.proxy });
  assert.deepEqual(answer, { account_id: 'ca_1', status: 200, data: { id: 'made-up-id', status: { uploadStatus: 'uploaded' } } });
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[0].url, 'https://backend.composio.dev/api/v3/tools/execute/proxy');
  assert.equal(s.sent[0].body.method, 'POST');
  assert.deepEqual(s.sent[0].body.body, { title: 'A made-up file' });
  assert.equal(s.sent[1].body.endpoint, UPLOAD);
  assert.equal(s.sent[1].body.method, 'PUT');
  assert.deepEqual(s.sent[1].body.binary_body, { url: request.file.share_url, content_type: 'video/mp4' });
  assert.equal(s.sent[1].body.body, undefined);
  assert.deepEqual(s.sent[0].body.parameters, [{ name: 'X-Upload-Content-Type', value: 'video/mp4', type: 'header' }], 'Composio reads a parameter\'s place as type (a 400 named payload.parameters.0.type when it was sent as in, Dec 3 7:05 PM CST)');
  assert.deepEqual(s.sent[1].body.parameters, [{ name: 'Content-Type', value: 'video/mp4', type: 'header' }]);
  assert.ok(!JSON.stringify(answer).includes('made-up-session'), 'the upload address is never answered');
});

test('an upload address on another host is refused before any bytes request leaves', async () => {
  const s = stubbed([{ ...opened, headers: { location: 'https://elsewhere.example.test/upload?upload_id=x' } }, took]);
  await assert.rejects(sendAFileThroughAComposioUpload(request, { proxy: s.proxy }), err => err instanceof Refused && /elsewhere\.example\.test/.test(err.message));
  assert.equal(s.sent.length, 1);
});

test('no upload address, or an app that refuses to open, sends no bytes', async () => {
  for (const first of [{ ...opened, headers: {} }, { successful: true, status: 400, data: { error: 'bad' }, headers: { location: UPLOAD } }]) {
    const s = stubbed([first, took]);
    await assert.rejects(sendAFileThroughAComposioUpload(request, { proxy: s.proxy }), Refused);
    assert.equal(s.sent.length, 1);
  }
});

test('an app that does not take the bytes is refused with its status', async () => {
  const s = stubbed([opened, { successful: true, status: 403, data: { error: { message: 'quota' } } }]);
  await assert.rejects(sendAFileThroughAComposioUpload(request, { proxy: s.proxy }), err => err instanceof Refused && err.message.includes('403'));
});

test('bad input is refused before any request leaves', async () => {
  const s = stubbed([opened, took]);
  const bad = [
    { ...request, account_id: '' },
    { ...request, open: { ...request.open, endpoint: '/upload/files' } },
    { ...request, open: { ...request.open, method: 'GET' } },
    { ...request, file: { ...request.file, share_url: 'http://files.example.test/x' } },
    { ...request, file: { ...request.file, media_type: 'video' } },
    { ...request, file: { ...request.file, byte_length: 0 } },
  ];
  for (const item of bad) await assert.rejects(sendAFileThroughAComposioUpload(item, { proxy: s.proxy }), Refused);
  assert.equal(s.sent.length, 0);
});

test('the proxy refuses binary_body with a body, or a share that is not https', async () => {
  const s = stubbed([took]);
  await assert.rejects(s.proxy({ endpoint: 'https://a.example.test/x', method: 'PUT', body: {}, binary_body: { url: 'https://f.example.test/y' } }, 'ca_1'), Refused);
  await assert.rejects(s.proxy({ endpoint: 'https://a.example.test/x', method: 'PUT', binary_body: { url: 'http://f.example.test/y' } }, 'ca_1'), Refused);
  assert.equal(s.sent.length, 0);
});
