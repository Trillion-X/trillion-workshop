// The vendor row split between hearing and channel listing retains every frozen field.
// This cross-tool table contract belongs to the repository's qualification suite.
import assert from 'node:assert/strict';
import test from 'node:test';
import golden from '../tools/run-on-a-persons-computer/test/fixtures/vendor-tables-golden.json' with { type: 'json' };
import { listSettings } from '../tools/run-on-a-persons-computer/list-a-channel.mjs';
import { linkSettings } from '../tools/audio-transcription/read-data/hear-here.mjs';
import { createLinkFetcher } from '../tools/audio-transcription/read-data/run-link-fetcher.mjs';
import { readSettings as harvestSettings } from '../tools/research-a-creator-or-topic/do-work/harvest-channels.mjs';

test('the channel lister retains frozen vendor behavior with explicit host-trust and refusal-guidance corrections', () => {
  const rows = listSettings().fetchers;
  // Preserve the original fixture, including its superseded blanket pip-update advice. Only the current owner
  // supplies refusal guidance; the channel-only list command and host-trust extension remain explicit below.
  assert.deepEqual(rows.map(({ environment_arguments, update_hint, ...frozen }) => frozen),
    golden.channel_fetchers.map(({ update_hint, ...frozen }) => frozen));
  // The channel lister's row is the hearing row plus its list command: nothing else of the frozen row is lost.
  assert.deepEqual(golden.channel_fetchers.map(({ list: _list, ...row }) => row), golden.hear_fetchers);
  for (const row of rows) {
    const owner = linkSettings().fetchers.find(candidate => candidate.id === row.id);
    assert.ok(owner, `${row.id} has a maintained reader owner`);
    assert.deepEqual(row.environment_arguments, owner.environment_arguments);
    assert.equal(row.update_hint, owner.update_hint);
  }
  assert.deepEqual(rows.find(row => row.id === 'yt-dlp').environment_arguments.map(({ when_any, arguments: args }) => ({ when_any, args })), [
    { when_any: ['SSL_CERT_FILE', 'SSL_CERT_DIR'], args: ['--compat-options', 'no-certifi'] },
  ]);
  assert.deepEqual(rows.find(row => row.id === 'yt-dlp').list, [
    'yt-dlp', '--no-update', '--no-warnings', '--js-runtimes', 'node:{node}', '--flat-playlist', '--dump-single-json', '{url}',
  ]);
});

test('pinned readers discover the runtime PATH while the personal channel reader keeps its declared search contract', () => {
  const audio = linkSettings().fetchers.find(row => row.id === 'yt-dlp');
  const channel = listSettings().fetchers.find(row => row.id === 'yt-dlp');
  const harvest = harvestSettings().program;
  assert.deepEqual(audio.search_path, []);
  assert.deepEqual(harvest.places, []);
  assert.deepEqual(harvest.places_under_home, []);
  assert.deepEqual(channel.search_path, golden.hear_fetchers.find(row => row.id === 'yt-dlp').search_path);
  for (const field of ['id', 'label', 'check', 'update_hint']) assert.deepEqual(audio[field], channel[field], field);
});

test('the maintained channel row applies that extension through its shared executor only for host-declared trust', async () => {
  const observed = [];
  const values = { url: 'https://video.example/channel', node: process.execPath };
  const fill = word => word.replace(/\{(\w+)\}/g, (_, name) => values[name]);
  const run = createLinkFetcher({ fill, execFile(command, args, options, done) {
    observed.push({ command, args, env: options.env });
    done(null, '{"entries":[]}');
  } });
  const row = listSettings().fetchers.find(item => item.id === 'yt-dlp');
  for (const env of [{}, { SSL_CERT_FILE: '/host/ca.pem' }]) {
    await run({ ...row, program: '/granted/yt-dlp', env }, 'list', values, 5);
  }
  assert.deepEqual(observed.map(call => call.command), ['/granted/yt-dlp', '/granted/yt-dlp']);
  assert.deepEqual(observed[0].args, row.list.slice(1).map(fill));
  assert.deepEqual(observed[1].args, ['--compat-options', 'no-certifi', ...observed[0].args]);
  assert.deepEqual(observed[1].env, { SSL_CERT_FILE: '/host/ca.pem' });
  assert.ok(observed.every(call => !call.args.includes('--no-check-certificates')));
});
