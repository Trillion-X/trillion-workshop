// tools/research-a-creator-or-topic/test/read-top-comments.test.mjs
//
// readTopComments (a comment read where it lives) against small made-up programs standing for yt-dlp: a failed read says
// why, a silent failure is asked once more, and a read that answers is returned. Every address and word here is made up.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSettings, readTopComments } from '../do-work/harvest-channels.mjs';

const URL_OF = 'https://videos.example/watch?v=vid-aaa';
const noPause = async () => {};

// A folder holding one program named yt-dlp whose code is `body` (JavaScript run by node), and the settings that find it.
function program(body, changes = {}) {
  const folder = tempFolder(join(tmpdir(), 'read-top-comments-'));
  const path = join(folder, 'yt-dlp');
  writeFileSync(path, `#!${process.execPath}\nimport { existsSync, writeFileSync } from 'node:fs';\nconst folder = ${JSON.stringify(folder)};\n${body}\n`);
  chmodSync(path, 0o755);
  const shipped = readSettings();
  return { folder, settings: { ...shipped, program: { ...shipped.program, places: [folder], places_under_home: [] }, ...changes } };
}

test('a read that answers gives its comments', async () => {
  const { settings } = program(`process.stdout.write(JSON.stringify({ comments: [{ id: 'c1', text: 'hello' }] }));`);
  assert.deepEqual(await readTopComments(URL_OF, 5, settings, noPause), [{ id: 'c1', text: 'hello' }]);
});

test('the pinned comment reader executes the first runtime PATH program without ambient location overrides', async () => {
  const first = program(`process.stdout.write(JSON.stringify({ comments: [{ id: 'runtime-pin', text: 'first on PATH' }] }));`);
  const later = program(`process.stdout.write(JSON.stringify({ comments: [{ id: 'ambient', text: 'later on PATH' }] }));`);
  const settings = readSettings();
  assert.deepEqual(settings.program.places, []);
  assert.deepEqual(settings.program.places_under_home, []);
  const previous = process.env.PATH;
  try {
    process.env.PATH = [first.folder, later.folder, previous].filter(Boolean).join(':');
    assert.deepEqual(await readTopComments(URL_OF, 5, settings, noPause), [{ id: 'runtime-pin', text: 'first on PATH' }]);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test('the comment reader honors only host-declared CA trust while keeping TLS checks on', async () => {
  const { settings } = program(`process.stdout.write(JSON.stringify({ comments: process.argv.slice(2) }));`);
  const names = ['SSL_CERT_FILE', 'SSL_CERT_DIR'];
  const previous = Object.fromEntries(names.map(name => [name, process.env[name]]));
  try {
    for (const declared of [null, 'SSL_CERT_FILE', 'SSL_CERT_DIR']) {
      for (const name of names) delete process.env[name];
      if (declared) process.env[declared] = '/host/certificates';
      const args = await readTopComments(URL_OF, 5, settings, noPause);
      assert.equal(args.includes('--compat-options'), declared !== null);
      assert.equal(args.includes('no-certifi'), declared !== null);
      assert.ok(!args.includes('--no-check-certificates'));
      assert.equal(args.at(-1), URL_OF);
    }
  } finally {
    for (const name of names) {
      if (previous[name] === undefined) delete process.env[name];
      else process.env[name] = previous[name];
    }
  }
});

test('the program\'s own error words are the reason', async () => {
  const { settings } = program(`process.stderr.write('ERROR: Sign in to confirm you are not a bot\\n'); process.exit(1);`);
  await assert.rejects(readTopComments(URL_OF, 5, settings, noPause), /was not read: .*Sign in to confirm you are not a bot/);
});

test('a silent failure is asked once more, and answers when the second ask does', async () => {
  const { settings } = program(`const mark = folder + '/asked'; if (!existsSync(mark)) { writeFileSync(mark, '1'); process.exit(1); } process.stdout.write(JSON.stringify({ comments: [{ id: 'c2', text: 'again' }] }));`);
  assert.deepEqual(await readTopComments(URL_OF, 5, settings, noPause), [{ id: 'c2', text: 'again' }]);
});

test('a silent failure twice says how the program ended, not that the site described no video', async () => {
  const { settings } = program(`process.stdout.write('not json'); process.exit(3);`);
  await assert.rejects(readTopComments(URL_OF, 5, settings, noPause), error => {
    assert.match(error.message, /was not read: the program ended with 3 and answered 8 bytes that are not a description/);
    assert.doesNotMatch(error.message, /described no video/);
    return true;
  });
});

test('a read stopped for its seconds or its bytes says so, and is not asked again', async () => {
  const { folder, settings } = program(`writeFileSync(folder + '/ran-' + Date.now() + Math.random(), '1'); await new Promise(done => setTimeout(done, 5000));`, { request_seconds_at_most: 0.3 });
  await assert.rejects(readTopComments(URL_OF, 5, settings, noPause), /was not read: the request took longer than 0\.3 seconds or its answer was larger than \d+ bytes/);
  assert.ok(existsSync(folder));
});
