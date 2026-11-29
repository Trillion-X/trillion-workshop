// Runs the command for real on synthetic captions (five made-up videos from two made-up channels, made here) and checks what the
// tool promises: a corpus that says how each video did against its channel's usual, the passages worth reading, an exact-quote
// check that tells a wrong quote from a missing caption file, and a registry whose evidence is counted by independent channel.
// Extraction tests need the declared requirements-extract.txt dependencies.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRecord } from '../../settings/read-data/settings.mjs';

const folder = fileURLToPath(new URL('..', import.meta.url));
const script = join(folder, 'do-work', 'cite_principles.py');
const row = JSON.parse(readFileSync(join(folder, 'what-this-tool-does-and-how-to-run-it.json'), 'utf8')).records[0].payload;
const python = process.env.CAPTION_TEST_PYTHON || 'python3';
const run = (...argv) => spawnSync(python, argv, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const tool = (...argv) => run(script, ...argv);
const lastLine = out => JSON.parse(out.trim().split('\n').pop()).result;
const lines = path => readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));

let work, corpus;
before(() => {
  work = tempFolder(join(tmpdir(), 'cite-principles-'));
  corpus = join(work, 'corpus.jsonl');
  assert.equal(run(join(folder, 'test', 'make_fixture.py'), work).status, 0, 'the synthetic inputs are written');
});

test('the row runs on the person\'s computer and names the script that exists', () => {
  assert.equal(row.id, 'tool:cite-principles-from-captions');
  assert.equal(row.invoke.kind, 'on-your-computer');
  assert.ok(existsSync(script));
  assert.deepEqual(row.placements, ['placement:your-computer']);
  assert.equal(row.licence_class, 'licence:maker-own');
});

test('the pure readers keep their promises', () => {
  for (const file of ['test_captions.py', 'test_extraction.py', 'test_verify.py', 'test_model.py', 'test_workshop_receipt.py', 'test_model_safety.py', 'test_part_receipts.py']) {
    const out = run(join(folder, 'test', file));
    assert.equal(out.status, 0, out.stderr);
  }
});

test('corpus keeps each captioned video with how it did against its channel\'s usual and skips one with no captions', () => {
  const out = tool('corpus', '--captions', join(work, 'captions'), '--views-table', join(work, 'views.tsv'), '--out', corpus);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(lastLine(out.stdout), { videos: 5, without_captions: 1, corpus });
  const videos = Object.fromEntries(lines(corpus).map(video => [video.id, video]));
  assert.deepEqual([videos.vidA1.median, videos.vidA1.xmed, videos.vidA1.kind], [550, 1.82, 'video']);
  assert.deepEqual([videos.vidA3.kind, videos.vidA3.median, videos.vidA3.xmed], ['short', 50, 1]);
  assert.equal(videos.vidB1.xmed, 1.98);
  assert.equal(videos.vidA1.segs.length, 8);
  assert.equal(videos.vidA1.capfile, 'vidA1.en.json3');
});

test('candidates keeps the best windows per channel and each channel\'s openings, best video first', () => {
  const out = tool('candidates', '--corpus', corpus, '--terms', join(work, 'terms.json'), '--out', join(work, 'cands'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(lastLine(out.stdout).channels, [{ channel: 'Channel Alpha', videos: 3, passages: 1 }, { channel: 'Channel Beta', videos: 2, passages: 1 }]);
  const alpha = lines(join(work, 'cands', 'Channel-Alpha.jsonl'));
  assert.deepEqual([alpha[0].id, alpha[0].t], ['vidA1', 0]);
  assert.match(alpha[0].text, /water the soil/);
  assert.ok(alpha[0].score > lines(join(work, 'cands', 'Channel-Beta.jsonl'))[0].score);
  const openings = lines(join(work, 'cands', 'openings.jsonl'));
  assert.deepEqual(openings.filter(o => o.channel === 'Channel Alpha').map(o => o.id), ['vidA1', 'vidA3', 'vidA2']);
  assert.ok(openings[0].text.startsWith('welcome to the garden channel'));
  assert.ok(!openings[0].text.includes('that is the whole idea'), 'only the first 45 seconds');
});

test('a cap file limits how many passages a channel keeps', () => {
  const caps = join(work, 'caps.json');
  assert.equal(run(join(folder, 'test', 'write_json.py'), caps, '{"Channel Beta": 0}').status, 0);
  const out = tool('candidates', '--corpus', corpus, '--terms', join(work, 'terms.json'), '--caps', caps, '--out', join(work, 'capped'));
  assert.deepEqual(lastLine(out.stdout).channels.map(c => c.passages), [1, 0]);
});

test('find says the second a quote is said at, and tells a missing quote from a missing video', () => {
  const found = tool('find', '--corpus', corpus, '--video', 'vidA1', '--quote', 'The SECRET is patience');
  assert.equal(found.stdout.split('\n')[0], '10');
  assert.equal(found.status, 0);
  const notFound = tool('find', '--corpus', corpus, '--video', 'vidA1', '--quote', 'never said');
  assert.deepEqual([notFound.status, notFound.stdout.split('\n')[0]], [1, 'NOTFOUND']);
  const noVideo = tool('find', '--corpus', corpus, '--video', 'vidNope', '--quote', 'x');
  assert.deepEqual([noVideo.status, noVideo.stdout.split('\n')[0]], [2, 'NOVIDEO']);
});

test('verify passes real quotes and names a wrong quote, a quote at the wrong second, a missing caption file and a bad line', () => {
  const good = tool('verify', '--corpus', corpus, '--rows', join(work, 'rows', 'a.jsonl'));
  assert.equal(good.status, 0, good.stdout);
  assert.deepEqual(lastLine(good.stdout), { rows: 4, quotes: 5, bad: 0, missing: 0 });
  const bad = tool('verify', '--corpus', corpus, '--rows', join(work, 'rows', 'bad.jsonl'), '--caption-files', join(work, 'more', '{video}', '{video}.*json3'));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /^BAD X-1 vidA1 nobody ever said this$/m);
  assert.match(bad.stdout, /^TOFF X-1 vidA1 99 10$/m);
  assert.match(bad.stdout, /^MISSING X-2 vidNope \(no caption file\)$/m);
  assert.match(bad.stdout, /^JSONERR .*bad\.jsonl 2 /m);
  assert.doesNotMatch(bad.stdout, /vidX/, 'a caption file outside the corpus is found by its glob and its quote matches');
  assert.deepEqual(lastLine(bad.stdout), { rows: 2, quotes: 5, bad: 1, missing: 1 });
});

test('registry merges rows by the person\'s groups, counts evidence by independent channel and links contradictions both ways', () => {
  const out = tool('registry', '--corpus', corpus, '--rows', join(work, 'rows', 'a.jsonl'), '--lanes', join(work, 'lanes.json'), '--merge', join(work, 'merge.json'),
    '--out', join(work, 'principles.jsonl'), '--id-map', join(work, 'map.json'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual({ ...lastLine(out.stdout), registry: undefined }, { principles: 3, quotes: 4, demonstrations: 1, registry: undefined });
  const [merged, weeds, daily] = lines(join(work, 'principles.jsonl'));
  assert.deepEqual([merged.id, merged.principle, merged.kind, merged.staging_ids], ['P-001', 'Look after the soil first.', 'stated', ['R-1', 'R-2']]);
  assert.deepEqual(merged.lanes, ['soil', 'feeding'], 'a lane renamed to one already there is kept once');
  assert.deepEqual(merged.stages, ['stage one', 'stage two']);
  assert.deepEqual(merged.channels, ['Channel Alpha', 'Channel Beta']);
  assert.deepEqual(merged.evidence, { independent_channels: 2, videos: 2, quotes: 2, demonstrations: 0, strength: round2(Math.log2(1 + 1.82) + Math.log2(1 + 1.98)) });
  assert.equal(merged.paraphrase, 'PARAPHRASE: Water first.');
  assert.deepEqual(merged.merged_from.map(m => m.staging_id), ['R-1', 'R-2']);
  assert.equal(merged.sources[0].url, 'https://youtu.be/vidA1?t=5');
  assert.equal(merged.sources[0].title, 'How to plan a garden');
  assert.deepEqual([weeds.id, weeds.kind, weeds.evidence.demonstrations, weeds.evidence.strength], ['P-002', 'demonstrated', 1, round2(0.5 * Math.log2(1 + 0.18))]);
  assert.deepEqual(weeds.contradicts, [
    { with_ids: ['P-001'], how: 'leave or pull', recorded_by: 'batch R' },
    { with_ids: [], with_text: 'someone online says weeds are fine', how: 'opinion', recorded_by: 'batch R' },
    { with_ids: ['P-003'], how: 'weeds or habit', recorded_by: 'the test file' }]);
  assert.deepEqual(daily.contradicts, [{ with_ids: ['P-002'], how: 'weeds or habit', recorded_by: 'the test file' }]);
  assert.deepEqual(JSON.parse(readFileSync(join(work, 'map.json'), 'utf8')), { 'R-1': 'P-001', 'R-2': 'P-001', 'R-3': 'P-002', 'R-4': 'P-003' });
});

test('index without a template writes every section: counts, strongest principles, contradiction pairs, stages, channels and lanes', () => {
  const index = join(work, 'INDEX.md');
  const out = tool('index', '--registry', join(work, 'principles.jsonl'), '--corpus', corpus, '--views-table', join(work, 'views.tsv'),
    '--id-map', join(work, 'map.json'), '--out', index);
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual({ ...lastLine(out.stdout), lines: undefined }, { principles: 3, index, lines: undefined });
  const text = readFileSync(index, 'utf8');
  assert.ok(text.startsWith('# Principles registry: index\n'));
  assert.match(text, /- \*\*3 principles\*\*: 2 stated, 1 demonstrated only, 0 both\./);
  assert.match(text, /- \*\*4 verbatim quotes\*\* and \*\*1 demonstrations\*\*\./);
  assert.match(text, /- \*\*2 contradiction pairs\*\* between principles, plus 1 one-sided/);
  assert.match(text, /- Corpus read: 5 videos from 2 channels\./);
  assert.match(text, /^\| 1 \| P-001 \| Look after the soil first\. \| 2 \| [\d.]+ \| Channel Alpha \[vidA1@5\]\(https:\/\/youtu\.be\/vidA1\?t=5\) 1\.82x; Channel Beta /m);
  assert.match(text, /^- P-002 Pull weeds before they seed\. \(Channel Alpha; e\.g\. vidA2@10\)$/m);
  assert.match(text, /^\| P-001 Look after the soil first\. \| P-002 Pull weeds before they seed\. \| leave or pull \|$/m);
  assert.match(text, /^\| P-002 .* \| P-003 .* \| weeds or habit \|$/m);
  assert.match(text, /^\| stage one \| 2 \|$/m);
  assert.match(text, /^\| Channel Alpha \| 3 \| 3 \| 2 \| 1 \|$/m, 'videos read, listed in the catalog, principles stated and demonstrated');
  assert.match(text, /^<!-- cite-principles:silent-channels -->\nNone\.\n<!-- \/cite-principles:silent-channels -->$/m);
  assert.match(text, /^4 distinct lanes; the 60 most used:$/m);
  assert.match(text, /^soil 1, feeding 1, weeds 1, habit 1\.$/m);
  const again = join(work, 'INDEX-again.md');
  assert.equal(tool('index', '--registry', join(work, 'principles.jsonl'), '--corpus', corpus, '--views-table', join(work, 'views.tsv'),
    '--id-map', join(work, 'map.json'), '--template', index, '--out', again).status, 0);
  assert.equal(readFileSync(again, 'utf8'), text, 'an index is a template again: filling it with the same registry changes nothing');
});

test('index fills the person\'s own template: their prose and headers stay, sections are written anew, ids, counts and evidence are filled', () => {
  const template = join(work, 'template.md');
  writeFileSync(template, [
    '# Garden principles', '',
    'The soil rows are {ids:R-2,R-1}; the habit row is {ids:R-4}. {count:principles} principles, {count:with-demonstrations} shown.',
    'The soil principle has {evidence:R-1.independent_channels} channels; {evidence:P-002.demonstrations} demonstration backs P-002.',
    'Braces of their own stay: {channel, video, t}.', '',
    '<!-- cite-principles:top 1 -->', '| n | id | words | ch | s | from |', '|---|---|---|---|---|---|', '| stale row |', '<!-- /cite-principles:top -->', '',
    '<!-- cite-principles:channels missing="not listed" -->', '| who | read | listed | said | shown |', '|---|---|---|---|---|', '<!-- /cite-principles:channels -->', '',
    '<!-- cite-principles:lanes 2 -->', '<!-- /cite-principles:lanes -->', '', '## Method', '', 'A made-up method.', ''].join('\n'));
  const views = join(work, 'views-one.tsv');
  writeFileSync(views, 'channel\tkind\tviews\nChannel Alpha\tvideo\t10\n');
  const index = join(work, 'INDEX-mine.md');
  const out = tool('index', '--registry', join(work, 'principles.jsonl'), '--corpus', corpus, '--views-table', views,
    '--id-map', join(work, 'map.json'), '--template', template, '--out', index);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(readFileSync(index, 'utf8'), [
    '# Garden principles', '',
    'The soil rows are P-001; the habit row is P-003. 3 principles, 1 shown.',
    'The soil principle has 2 channels; 1 demonstration backs P-002.',
    'Braces of their own stay: {channel, video, t}.', '',
    '<!-- cite-principles:top 1 -->', '| n | id | words | ch | s | from |', '|---|---|---|---|---|---|',
    readFileSync(join(work, 'INDEX.md'), 'utf8').split('\n').find(line => line.startsWith('| 1 | P-001 |')),
    '<!-- /cite-principles:top -->', '',
    '<!-- cite-principles:channels missing="not listed" -->', '| who | read | listed | said | shown |', '|---|---|---|---|---|',
    '| Channel Alpha | 3 | 1 | 2 | 1 |', '| Channel Beta | 2 | not listed | 2 | 0 |', '<!-- /cite-principles:channels -->', '',
    '<!-- cite-principles:lanes 2 -->', 'soil 1, feeding 1.', '<!-- /cite-principles:lanes -->', '', '## Method', '', 'A made-up method.', ''].join('\n'));
});

test('index refuses a template it cannot fill, saying what to write instead', () => {
  const cases = [
    ['{count:roses}', /\{count:roses\} is no count; use one of/],
    ['{evidence:R-9.quotes}', /\{evidence:R-9\.quotes\} names no principle's evidence/],
    ['<!-- cite-principles:weather -->\n<!-- /cite-principles:weather -->', /cite-principles:weather is no section; use one of top, demonstrated/],
    ['<!-- cite-principles:top 3 -->\n| a |', /needs its closing line <!-- \/cite-principles:top -->/],
    ['<!-- /cite-principles:lanes -->', /closes a section that was not opened/],
  ];
  for (const [words, said] of cases) {
    const template = join(work, 'bad-template.md');
    writeFileSync(template, `# Index\n\n${words}\n`);
    const out = tool('index', '--registry', join(work, 'principles.jsonl'), '--corpus', corpus, '--id-map', join(work, 'map.json'),
      '--template', template, '--out', join(work, 'bad.md'));
    assert.equal(out.status, 2, words);
    assert.match(out.stderr, said);
  }
});

test('registry without a lanes or merge file keeps each row on its own with no stages', () => {
  const out = tool('registry', '--corpus', corpus, '--rows', join(work, 'rows', 'a.jsonl'), '--out', join(work, 'plain.jsonl'));
  assert.equal(lastLine(out.stdout).principles, 4);
  assert.ok(lines(join(work, 'plain.jsonl')).every(p => p.stages.length === 0 && !p.merged_from));
});

test('one list:settings row gives candidates, registry and index the same terms, caps, lanes, merge and template as the files', () => {
  const read = name => readFileSync(join(work, name), 'utf8');
  const template = '# Garden principles\n\n{count:principles} principles.\n\n<!-- cite-principles:lanes 2 -->\n<!-- /cite-principles:lanes -->\n';
  const settings = { terms: JSON.parse(read('terms.json')), caps: { 'Channel Beta': 0 }, lanes: JSON.parse(read('lanes.json')),
    merge: JSON.parse(read('merge.json')), 'index-template': template };
  const made = makeRecord('cite-principles-from-captions', 'account', 'main', settings,
    { name: 'Garden principles', tool: 'tool:cite-principles-from-captions', source: 'made-up/settings.json@0000000' });
  const film = makeRecord('cite-principles-from-captions', 'film', 'made-up-film', { ...settings, caps: {} },
    { name: 'One film', tool: 'tool:cite-principles-from-captions', source: 'made-up/film.json@0000000' });
  const recordFile = join(work, 'settings-record.json');
  writeFileSync(recordFile, JSON.stringify({ records: [made, film] }));
  assert.equal(made.id, 'record:setting:cite-principles-from-captions~account~main');

  const capped = tool('candidates', '--corpus', corpus, '--settings-record', recordFile, '--out', join(work, 'from-row-cands'));
  assert.equal(capped.status, 0, capped.stderr);
  assert.deepEqual(lastLine(capped.stdout).channels.map(c => c.passages), [1, 0], 'the account row\'s caps');
  assert.equal(read('from-row-cands/Channel-Alpha.jsonl'), read('cands/Channel-Alpha.jsonl'), 'the row\'s terms score as the file did');
  const filmScope = tool('candidates', '--corpus', corpus, '--settings-record', recordFile, '--scope', 'film:made-up-film', 'account:main', '--out', join(work, 'film-cands'));
  assert.deepEqual(lastLine(filmScope.stdout).channels.map(c => c.passages), [1, 1], 'the most specific scope wins');
  const flagWins = tool('candidates', '--corpus', corpus, '--settings-record', JSON.stringify(made), '--caps', join(work, 'caps.json'), '--out', join(work, 'flag-cands'));
  assert.deepEqual(lastLine(flagWins.stdout).channels.map(c => c.passages), [1, 0], 'inline JSON is read, and a file flag beside it wins');

  const registryOut = tool('registry', '--corpus', corpus, '--rows', join(work, 'rows', 'a.jsonl'), '--settings-record', recordFile,
    '--out', join(work, 'from-row.jsonl'), '--id-map', join(work, 'from-row-map.json'));
  assert.equal(registryOut.status, 0, registryOut.stderr);
  assert.equal(read('from-row.jsonl'), read('principles.jsonl'), 'the row\'s lanes and merge give the same registry bytes as the files');
  const index = join(work, 'INDEX-from-row.md');
  const indexOut = tool('index', '--registry', join(work, 'from-row.jsonl'), '--corpus', corpus, '--settings-record', recordFile, '--out', index);
  assert.equal(indexOut.status, 0, indexOut.stderr);
  assert.equal(readFileSync(index, 'utf8'), '# Garden principles\n\n3 principles.\n\n<!-- cite-principles:lanes 2 -->\nsoil 1, feeding 1.\n<!-- /cite-principles:lanes -->\n');

  const retired = makeRecord('cite-principles-from-captions', 'account', 'main', settings,
    { name: 'Old', tool: 'tool:cite-principles-from-captions', source: 'made-up@0', status: 'retired' });
  const refused = tool('candidates', '--corpus', corpus, '--settings-record', JSON.stringify(retired), '--out', join(work, 'x'));
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /retired/);
  const none = tool('candidates', '--corpus', corpus, '--settings-record', recordFile, '--scope', 'piece:other', '--out', join(work, 'x'));
  assert.match(none.stderr, /no cite-principles-from-captions row for the scopes piece:other/);
  const neither = tool('candidates', '--corpus', corpus, '--out', join(work, 'x'));
  assert.match(neither.stderr, /give --terms FILE or a --settings-record/);
});

test('corpus also reads word-timed transcripts from another site, with their info files kept elsewhere', () => {
  const both = join(work, 'corpus-both.jsonl');
  const out = tool('corpus', '--captions', join(work, 'captions'), '--transcripts', join(work, 'transcripts'), '--infos', join(work, 'infos'), '--out', both);
  assert.equal(out.status, 0, out.stderr);
  assert.equal(lastLine(out.stdout).videos, 7);
  const videos = Object.fromEntries(lines(both).map(video => [video.id, video]));
  assert.deepEqual([videos.xvid1.platform, videos.xvid1.channel, videos.xvid1.words], ['twitter', 'Channel Gamma', 20]);
  assert.deepEqual(videos.xvid1.segs, [[0, 'I broke the habit by writing it down every night.'], [5, 'Then I told a friend who checked on me weekly.']]);
  assert.deepEqual(videos.xvid2.segs, [[0, 'Walk for ten minutes after you wake up and leave the phone'], [6, 'at home.']], 'words with no spacing entries are still joined by spaces');
  assert.equal(videos.vidA1.platform, null, 'an info file with no extractor and no page names no site');
});

test('corpus reads a harvester\'s caption lines as they are, and counts a video with no captions as without', () => {
  const file = join(work, 'captions-lines.jsonl');
  const entries = [
    { video_id: 'hv1', url: 'https://www.youtube.com/watch?v=hv1', seed: '@made-up', status: 'ready', language: 'en', format: 'json3',
      lines: [[0, 'Plant the seeds in rows.'], [3.5, ' '], [4.2, 'Water them at dusk.']],
      info: { id: 'hv1', title: 'Rows of seeds', channel: 'Channel Delta', duration: 30, view_count: 10, webpage_url: 'https://www.youtube.com/watch?v=hv1', description: 'A made-up garden.' } },
    { video_id: 'hv2', url: 'https://www.youtube.com/watch?v=hv2', seed: '@made-up', status: 'empty', lines: [], info: { id: 'hv2', channel: 'Channel Delta' } },
  ];
  writeFileSync(file, `${entries.map(entry => JSON.stringify(entry)).join('\n')}\n`);
  const out = join(work, 'corpus-lines.jsonl');
  const done = tool('corpus', '--caption-lines', file, '--out', out);
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual([lastLine(done.stdout).videos, lastLine(done.stdout).without_captions], [1, 1]);
  const [video] = lines(out);
  assert.deepEqual([video.id, video.platform, video.channel, video.title, video.words, video.capfile], ['hv1', 'youtube', 'Channel Delta', 'Rows of seeds', 9, 'captions-lines.jsonl']);
  assert.deepEqual(video.segs, [[0, 'Plant the seeds in rows.'], [4.2, 'Water them at dusk.']], 'the lines are kept as said; a blank line is left out');
});

test('coverage counts videos, shorts and words per channel and the videos rows already cite', () => {
  const out = tool('coverage', '--corpus', corpus, '--rows', join(work, 'rows', 'a.jsonl'), '--out', join(work, 'coverage.json'));
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual({ ...lastLine(out.stdout), out: undefined }, { channels: 2, videos: 5, shorts: 1, words: 174, mined_videos: 4, rows: 4, out: undefined });
  const alpha = JSON.parse(readFileSync(join(work, 'coverage.json'), 'utf8')).channels.find(c => c.channel === 'Channel Alpha');
  assert.deepEqual([alpha.videos, alpha.shorts, alpha.mined_videos], [3, 1, 2]);
  const beta = JSON.parse(readFileSync(join(work, 'coverage.json'), 'utf8')).channels.find(c => c.channel === 'Channel Beta');
  assert.deepEqual([alpha.channel_url, beta.channel_url], ['https://example.com/@alpha', null], 'a channel\'s address is kept when its videos give one');
});

test('coverage separately counts completed videos with no rows and emits only cited source row files', () => {
  const video = lines(corpus)[0];
  const done = join(work, 'done-manifest.jsonl');
  writeFileSync(done, `${JSON.stringify({ video: video.id, failed_parts: 0 })}\n${JSON.stringify({ video: 'not-in-corpus', failed_parts: 0 })}\n`);
  const rejected = join(work, 'rejected-manifest.jsonl');
  writeFileSync(rejected, `${JSON.stringify({ video: video.id, why: 'not supported', row: { statement: 'Not admitted' } })}\n`);
  const outFile = join(work, 'coverage-manifest.json');
  const out = tool('coverage', '--corpus', corpus, '--rows', join(work, 'rows', 'a.jsonl'), done, rejected, '--done', done, '--out', outFile);
  assert.equal(out.status, 0, out.stderr);
  const report = JSON.parse(readFileSync(outFile));
  assert.equal(report.totals.completed_videos, 1);
  assert.equal(report.totals.rows, 4, 'completed and rejected ledger entries cannot inflate kept rows');
  assert.deepEqual(report.row_files, [{ path: 'rows/a.jsonl' }]);
});

test('extract asks the model about every part, keeps each quote as the caption words it came from, and a stop loses nothing', async () => {
  const both = join(work, 'corpus-both.jsonl');
  const server = spawn(python, [join(folder, 'test', 'fake_chat.py')]);
  const port = await new Promise(resolve => server.stdout.once('data', data => resolve(String(data).trim())));
  try {
    const model = join(work, 'model.json');
    assert.equal(run(join(folder, 'test', 'write_json.py'), model, JSON.stringify({ url: `http://127.0.0.1:${port}/v1`, model: 'stand-in' })).status, 0);
    const out = join(work, 'extracted');
    const extract = (...more) => spawnAsync(python, [script, 'extract', '--corpus', both, '--asks', join(work, 'asks.json'), '--model', model, '--out', out, '--retry-seconds', '0', ...more]);
    const progress = join(work, 'extract-progress.json');
    const first = await extract('--attempts', '1', '--concurrency', '2', '--coverage-out', progress, '--report-every', '1');
    assert.equal(first.status, 0, first.stderr);
    const done = () => lines(join(out, 'done.jsonl'));
    assert.equal(done().length, 7, 'every video has a line');
    assert.deepEqual(done().filter(d => d.failed_parts).map(d => [d.video, d.rows]), [['xvid1', 0]], 'a video with a part that failed keeps no rows');
    assert.equal(JSON.parse(readFileSync(progress)).totals.completed_videos, 6, 'failed video does not count complete');
    const second = await extract('--attempts', '1', '--coverage-out', progress);
    assert.equal(second.status, 0, second.stderr);
    assert.equal(lastLine(second.stdout).videos, 1, 'the next run asks only for the video that failed');
    const manifest = JSON.parse(readFileSync(progress));
    assert.equal(manifest.totals.completed_videos, 7);
    assert.equal(manifest.row_files.length, 3, 'every channel file is available for downstream use, with no extraction ledger');
    const gamma = lines(join(out, 'Channel-Gamma.jsonl'));
    assert.equal(gamma.filter(r => r.sources[0].video === 'xvid1').length, 2, 'its rows are written once');
    const rows = ['Channel-Alpha', 'Channel-Beta', 'Channel-Gamma'].flatMap(name => lines(join(out, `${name}.jsonl`)));
    assert.ok(rows.every(r => r.extracted_by === 'stand-in' && r.asks === 'made-up asks' && !('quote' in r) && !('part' in r)));
    const exact = rows.find(r => r.id === 'xvid1@0#1');
    assert.deepEqual(exact.sources, [{ video: 'xvid1', platform: 'twitter', channel: 'Channel Gamma', guest: null, title: 'A broken habit', url: 'https://x.example/xvid1', t: 0, t_end: 5,
      quote: 'I broke the habit by writing it down', quote_match: 1 }]);
    const close = rows.find(r => r.statement === 'Idea two.' && r.sources[0].video === 'xvid1');
    assert.deepEqual([close.sources[0].quote, close.sources[0].quote_match], ['the habit by writing it down every night', 0.875], 'the caption\'s own words replace a quote with one word wrong');
    const verified = tool('verify', '--corpus', both, '--rows', join(out, 'Channel-*.jsonl'));
    assert.equal(verified.status, 0, verified.stdout);
    assert.equal(lastLine(verified.stdout).bad, 0);
    const dropped = lines(join(out, 'dropped.jsonl'));
    assert.ok(dropped.length >= 7 && dropped.every(d => d.why === 'quote not said in the part'));
    const packed = rows.filter(r => ['vidA2', 'vidA3'].includes(r.sources[0].video));
    assert.deepEqual(new Set(packed.map(r => r.sources[0].video)), new Set(['vidA2', 'vidA3']), 'short videos read together keep their own rows');
  } finally {
    server.kill();
  }
});

function spawnAsync(command, argv) {
  return new Promise(resolve => {
    const child = spawn(command, argv);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('close', status => resolve({ status, stdout, stderr }));
  });
}

function round2(x) { return Math.round(x * 100) / 100; }
