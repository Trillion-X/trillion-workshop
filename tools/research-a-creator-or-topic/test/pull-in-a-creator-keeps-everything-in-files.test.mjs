// pull-in-a-creator.mjs keeps everything in Files: it reads the creator file by identity, keeps the item list and the rows
// through Files, writes no file on this computer and downloads no video. Every fixture is made up; programs and Files are stood in.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pullInACreator, readWholeText, rowsFor } from '../do-work/pull-in-a-creator.mjs';

const source = readFileSync(new URL('../do-work/pull-in-a-creator.mjs', import.meta.url), 'utf8');
const settings = JSON.parse(readFileSync(new URL('../do-work/pull-in-a-creator-settings.json', import.meta.url), 'utf8'));
const CREATOR = '1f:' + 'a'.repeat(64);
const ITEMS = '1f:' + 'b'.repeat(64);

function world({ videos = 3, captioned = id => id !== 'v2' } = {}) {
  const kept = new Map();
  const calls = [];
  const lines = Array.from({ length: videos }, (_, i) => JSON.stringify({ id: `v${i + 1}`, title: `Video ${i + 1}`, description: 'd', duration: 60, view_count: 10, timestamp: 1_700_000_000 }));
  const run = (cmd, argv) => {
    calls.push([cmd, ...argv]);
    if (cmd === 'yt-dlp') return { stdout: argv.at(-1).endsWith('/shorts') ? '' : lines.join('\n'), stderr: '', status: 0 };
    if (cmd === 'treg') {
      const url = argv[argv.indexOf('--query') + 1] ?? '';
      const id = /v=(v\d+)/.exec(argv.join(' '))?.[1] ?? url;
      const answer = captioned(id) ? { transcript: [{ startMs: 0, text: `hello ${id}` }, { startMs: 2000, text: 'second line' }] } : { transcript: [] };
      return { stdout: JSON.stringify(answer), stderr: '', status: 0 };
    }
    throw new Error(`a program nobody expected: ${cmd}`);
  };
  return {
    calls, kept,
    run, sleep: async () => {}, say: () => {}, today: () => '2026-12-13',
    files: {
      async read(identity) { if (identity === CREATOR) return JSON.stringify({ slug: 'acme-tennis', name: 'Acme Tennis', accounts: [{ platform: 'youtube', handle: '@acme' }] }); if (kept.has(identity)) return kept.get(identity).text; throw new Error(`no file ${identity}`); },
      async write(name, text) { const identity = '1f:' + String(kept.size + 1).padStart(64, '0'); kept.set(identity, { name, text }); return { name, identity }; },
    },
  };
}

test('the tool holds no way to write a folder or download a video on this computer', () => {
  for (const word of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'existsSync', 'readdirSync', 'statSync', '--out', 'mlx_whisper', 'ffmpeg', 'FFMPEG', 'video.mp4', 'curl']) assert.ok(!source.includes(word), word);
  for (const key of ['media', 'frames']) assert.equal(settings[key], undefined);
  assert.equal(settings.words.whisper_model, undefined);
});

test('a pull reads the creator file by identity and keeps the item list and the rows in Files, with words only for captioned videos', async () => {
  const w = world();
  const answer = await pullInACreator({ creator: CREATOR }, w);
  assert.equal(answer.result.items, 3);
  assert.match(answer.result.items_file.name, /^\/2026-12-13\/items-acme-tennis\.jsonl$/);
  assert.match(answer.result.items_file.identity, /^1f:[0-9a-f]{64}$/);
  assert.equal(answer.result.rows_files.length, 1);
  assert.match(answer.result.rows_files[0].name, /^\/2026-12-13\/rows-acme-tennis-001\.jsonl$/);
  const rows = w.kept.get(answer.result.rows_files[0].identity).text.split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.equal(rows.filter(r => r.table === 'inspiration_videos').length, 3);
  assert.equal(answer.result.with_words, 2);
  assert.equal(rows.filter(r => r.table === 'video_transcripts').length, 2);
  assert.equal(rows.find(r => r.row.id === 'record:video-transcripts:yt-v1').row.text, 'hello v1 second line');
  const silent = rows.find(r => r.row.id === 'record:inspiration-videos:yt-v2').row;
  assert.equal(JSON.parse(silent.extra).needs_hearing, true);
  assert.equal(silent.transcript_words, null);
  for (const r of rows.filter(r => r.table === 'video_transcripts')) { assert.equal(r.row.file_path, undefined); assert.equal(r.row.file_b3, undefined); assert.ok(r.row.text.length > 0); }
  assert.ok(w.calls.every(([cmd]) => cmd === 'yt-dlp' || cmd === 'treg'), 'only the listing and caption programs run, no download');
  assert.ok(![...w.kept.values()].some(f => !f.name.startsWith('/2026-12-13/')));
});

test('rows are kept in Files in files of 50 items, and --only list keeps the list alone', async () => {
  const many = world({ videos: 120 });
  const answer = await pullInACreator({ creator: CREATOR }, many);
  assert.deepEqual(answer.result.rows_files.map(f => f.name), ['001', '002', '003'].map(n => `/2026-12-13/rows-acme-tennis-${n}.jsonl`));
  const listOnly = await pullInACreator({ creator: CREATOR, only: 'list' }, world({ videos: 4 }));
  assert.equal(listOnly.result.items, 4); assert.deepEqual(listOnly.result.rows_files, []);
});

test('--items reuses a kept item list and lists nothing again', async () => {
  const w = world();
  const first = await pullInACreator({ creator: CREATOR, only: 'list' }, w);
  const before = w.calls.filter(([cmd]) => cmd === 'yt-dlp').length;
  const second = await pullInACreator({ creator: CREATOR, items: first.result.items_file.identity }, w);
  assert.equal(w.calls.filter(([cmd]) => cmd === 'yt-dlp').length, before);
  assert.equal(second.result.items, 3); assert.equal(second.result.items_file, null);
  await assert.rejects(pullInACreator({ creator: CREATOR, items: '/some/folder/items.jsonl' }, w), /Files identity/);
});

test('a creator file with no slug is refused before anything is asked or kept', async () => {
  const w = world();
  w.files.read = async () => JSON.stringify({ name: 'No slug' });
  await assert.rejects(pullInACreator({ creator: CREATOR }, w), /no slug and accounts/);
  assert.equal(w.calls.length, 0); assert.equal(w.kept.size, 0);
});

test('a post video without captions is marked needs_hearing and its text-only post is not', () => {
  const creator = { slug: 's', name: 'S' };
  const video = rowsFor(creator, { platform: 'x', id: '1', url: 'u', account: '@s', text: 'hi', is_video: true, media: [] }, null);
  assert.equal(JSON.parse(video[0].row.extra).needs_hearing, true);
  const post = rowsFor(creator, { platform: 'x', id: '2', url: 'u', account: '@s', text: 'hi', is_video: false, media: [] }, null);
  assert.equal(JSON.parse(post[0].row.extra).needs_hearing, undefined);
  assert.equal(post[0].row.kind, 'post');
});

test('a kept file is read by asking its size first and then exactly that many bytes', async () => {
  const text = '{"slug":"s"}\n';
  const calls = [];
  const files = { async call(name, args) { calls.push([name, args]); return name === 'show_file' ? { byte_length: Buffer.byteLength(text) } : { encoding: 'base64', content: Buffer.from(text).toString('base64'), bytes_returned: Buffer.byteLength(text) }; } };
  assert.equal(await readWholeText(files, CREATOR), text);
  assert.deepEqual(calls, [['show_file', { name_or_identity: CREATOR }], ['read_file_span', { name_or_identity: CREATOR, offset: 0, length: Buffer.byteLength(text) }]]);
  await assert.rejects(readWholeText({ call: async () => ({ byte_length: 17 * 1024 * 1024 }) }, CREATOR), /at most/);
  assert.equal(await readWholeText({ call: async () => ({ byte_length: 0 }) }, CREATOR), '');
});
