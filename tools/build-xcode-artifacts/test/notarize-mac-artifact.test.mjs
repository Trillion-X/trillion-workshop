import { strict as assert } from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { notarizeMacArtifact } from '../build/notarize-mac-artifact.mjs';

const id = '2efe2717-52ef-43a5-96dc-0797e4ca1041';
const endpoint = '/notary/v2/submissions';

test('notarization uploads the exact artifact using Apple’s one-submission S3 credential', async t => {
  const folder = mkdtempSync(join(tmpdir(), 'notary-artifact-test-'));
  const file = join(folder, 'artifact.zip');
  const bytes = Buffer.from('artifact fixture');
  writeFileSync(file, bytes);
  t.after(() => { unlinkSync(file); rmdirSync(folder); });
  const attributes = {
    bucket: 'apple-notary-test-bucket',
    object: 'artifact/with spaces.zip',
    awsAccessKeyId: 'fixture-key',
    awsSecretAccessKey: 'fixture-secret',
    awsSessionToken: 'fixture-token',
  };
  let polls = 0;
  let uploads = 0;
  const result = await notarizeMacArtifact(file, {
    notary: {
      async post(path, body) {
        assert.equal(path, endpoint);
        assert.deepEqual(body, { submissionName: 'artifact.zip', sha256: createHash('sha256').update(bytes).digest('hex') });
        return { data: { id, attributes } };
      },
      async get(path) {
        assert.equal(path, `${endpoint}/${id}`);
        assert.equal(uploads, 1);
        return { data: { attributes: { status: ++polls === 1 ? 'In Progress' : 'Accepted' } } };
      },
    },
    async upload(url, options) {
      uploads++;
      assert.equal(url, 'https://apple-notary-test-bucket.s3-accelerate.amazonaws.com/artifact/with%20spaces.zip');
      assert.equal(options.method, 'PUT');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers['x-amz-security-token'], 'fixture-token');
      assert.match(options.headers.authorization, /SignedHeaders=host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/);
      assert.deepEqual(Buffer.from(await new Response(options.body).arrayBuffer()), bytes);
      return new Response(null, { status: 200 });
    },
    async pause(ms) { assert.equal(ms, 15_000); },
  });
  assert.equal(result, id);
  assert.equal(polls, 2);

  await assert.rejects(notarizeMacArtifact(file, {
    notary: { async post() { return { data: { id, attributes: { ...attributes, bucket: 'malicious.example' } } }; } },
    upload() { assert.fail('must not upload to an invalid destination'); },
  }), /valid notarization upload destination/);
});
