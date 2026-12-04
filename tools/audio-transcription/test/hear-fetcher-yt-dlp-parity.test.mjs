// The migration fixture was removed before this branch (HEAD 53fd35a has the test but no held record).
// Keep the useful invariant against the maintained owners: hearing and listing discover the same reader,
// while transcription alone controls the lifetime of its temporary media.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hearingHere } from '../../computer-programs/read-data/program-here.mjs';

const readJson = relative => JSON.parse(readFileSync(new URL(relative, import.meta.url), 'utf8'));
const hearHome = readJson('../read-data/hear-a-link.json');
const listHome = readJson('../../run-on-a-persons-computer/list-a-channel.json');
const hearEntry = hearHome.fetchers.find(row => row.id === 'yt-dlp');
const listEntry = listHome.fetchers.find(row => row.id === 'yt-dlp');
const harvestEntry = readJson('../../research-a-creator-or-topic/do-work/harvest-settings.json').program;

test('hearing and listing both retain their maintained yt-dlp reader', () => {
  assert.ok(hearEntry);
  assert.ok(listEntry);
  assert.deepEqual(hearEntry.check, ['yt-dlp', '--version']);
});

test('hearing and listing share reader identity and refusal recovery guidance', () => {
  for (const key of ['id', 'label', 'check', 'update_hint']) {
    assert.deepEqual(hearEntry[key], listEntry[key], key);
  }
});

test('the pinned audio reader uses the runtime PATH without preferring an ambient installation', () => {
  const previous = process.env.PATH;
  const pinned = '/runtime-companions/yt-dlp/bin/yt-dlp';
  const started = [];
  try {
    process.env.PATH = '/runtime-companions/yt-dlp/bin:/usr/bin';
    const picked = hearingHere([hearEntry], {
      exists: program => [pinned, '/opt/homebrew/bin/yt-dlp'].includes(program),
      run: program => started.push(program),
    });
    assert.equal(picked.program, pinned);
    assert.deepEqual(started, [pinned]);
  } finally {
    if (previous === undefined) delete process.env.PATH;
    else process.env.PATH = previous;
  }
});

test('every pinned yt-dlp consumer uses the same explicit host-trust rule', () => {
  assert.deepEqual(listEntry.environment_arguments, hearEntry.environment_arguments);
  assert.deepEqual(harvestEntry.environment_arguments, hearEntry.environment_arguments);
  assert.deepEqual(hearEntry.environment_arguments.map(({ when_any, arguments: args }) => ({ when_any, args })), [
    { when_any: ['SSL_CERT_FILE', 'SSL_CERT_DIR'], args: ['--compat-options', 'no-certifi'] },
  ]);
});

test('the owners agree on extraction arguments apart from explicit temporary-file controls', () => {
  const lifecycle = new Set(['--ignore-config', '--no-cache-dir', '--no-keep-video']);
  const extraction = args => args.filter(word => !lifecycle.has(word));
  for (const part of ['info', 'captions', 'sound']) {
    assert.equal(hearEntry[part][0], hearEntry.check[0]);
    assert.deepEqual(extraction(hearEntry[part]), extraction(listEntry[part]), part);
  }
});

test('listing owns its channel command and hearing owns its captions and audio extraction', () => {
  assert.equal('list' in hearEntry, false);
  assert.equal(listEntry.list[0], listEntry.check[0]);
  assert.ok(listEntry.list.includes('--flat-playlist'));
  assert.ok(listEntry.list.includes('--dump-single-json'));
  assert.ok(!listEntry.list.includes('-x'));
  assert.ok(hearEntry.info.includes('--skip-download'));
  assert.ok(hearEntry.captions.includes('--skip-download'));
  assert.ok(hearEntry.sound.includes('-x'));
});
