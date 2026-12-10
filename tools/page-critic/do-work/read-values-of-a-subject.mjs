// tools/page-critic/do-work/read-values-of-a-subject.mjs
//
// Purpose
//   The readers that turn one thing a measured grade_rule judges into the values its fails_when compares. judge-database-rules.mjs
//   picks the reader by the rule's reads.kind and hands it the subject; judge-words.mjs (measuredFails) decides. A reader only
//   measures; it holds no rule's words, numbers or limits.
//
//   readMediaFile({ path | identity, role?, read? })   one row: name, role, duration_s, width, height, mbps, mb_per_4min
//                                    (ffprobe: first video stream width and height, container bit_rate in megabits a second, mb_per_4min = mbps x 30,
//                                    the megabytes four minutes of the file would take). role is a fact of the kept thing, handed in with the file.
//                                    A file kept in Files is named by its identity (1f: and 64 hex), never copied: ffprobe reads its header
//                                    through the one Files range server (live-namespace do-work/files-stream.mjs `streamServer`, the reader
//                                    `readerFor` answers unless `read` is handed in), bounded by FILES_PROBE_READ_BYTES. The row's name is the identity.
//   readRepository({ path })         one row: name, tracked_gb, untracked_gb
//                                    (tracked = the bytes of every file git tracks plus .git without .git/scratch; untracked = all bytes
//                                    under the checkout minus tracked, so scratch, outputs and stray files count against the checkout)
//
// Non-negotiable invariants
//   1. A reader only reads: it never writes, moves or deletes what it measures.
//   2. A number a reader cannot measure is an error with the tool's words, never 0 and never a pass.
//   3. One reader per reads.kind; SUBJECT_READERS below is the only list of them.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { execFile } from 'node:child_process';
import { mkdtemp, lstat, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { readerFor, streamServer } from '../../live-namespace/do-work/files-stream.mjs';

const run = promisify(execFile);
const GB = 1e9;
const rounded = (value, places) => Math.round(value * 10 ** places) / 10 ** places;

const IDENTITY = /^(?:1f|12):[a-f0-9]{64}$/;
// The most bytes one probe may read from Files: a header (and a trailing index), never the recording.
const PROBE_READ_BYTES = 128 * 1024 * 1024;

async function probe(source, name, role) {
  const { stdout } = await run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_entries', 'format=duration,bit_rate:stream=codec_type,width,height', source], { maxBuffer: 1 << 24 });
  const facts = JSON.parse(stdout);
  const video = (facts.streams ?? []).find(stream => stream.codec_type === 'video');
  const bitRate = Number(facts.format?.bit_rate);
  if (!video || !Number.isFinite(bitRate)) throw new Error(`ffprobe found no video stream and bit rate in ${name}`);
  const mbps = rounded(bitRate / 1e6, 2);
  return [{ name, role: role ?? 'unknown', duration_s: rounded(Number(facts.format.duration), 1), width: video.width, height: video.height, mbps, mb_per_4min: rounded(mbps * 30, 1) }];
}

// A file kept in Files, probed where it is: the Files range server answers ffprobe's reads on this computer, under its own read cap.
async function probeInFiles(identity, role, read) {
  const reader = read ?? await readerFor();
  const { total } = await reader(identity, 0, 1);
  const folder = await mkdtemp(join(tmpdir(), 'probe-'));
  const { server, route, releaseAll } = streamServer({ identities: [identity], read: reader, caller: 'judge-a-media-file',
    release: { lane: 'judge-a-media-file', lead: 'page-critic', cap_bytes: Math.min(total, Number(process.env.FILES_PROBE_READ_BYTES) || PROBE_READ_BYTES) }, proxy_folder: folder, backfill: () => {} });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  try {
    return await probe(`http://127.0.0.1:${server.address().port}${route}${identity}`, identity, role);
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
    await releaseAll();
    await rm(folder, { recursive: true, force: true });
  }
}

export async function readMediaFile({ path, identity, role, read }) {
  if (identity === undefined) return probe(path, basename(path), role);
  if (!IDENTITY.test(identity)) throw new Error('identity must be a Files identity such as 1f: and 64 hex digits');
  return probeInFiles(identity, role, read);
}

// One walk of the checkout gives every size the reading needs: du -d 2 prints the checkout, .git and .git/scratch together
// (a checkout with a scratch folder is walked once, not three times).
async function sizesOfCheckout(path) {
  const { stdout } = await run('du', ['-k', '-d', '2', path], { maxBuffer: 1 << 26 });
  const sizes = new Map(stdout.split('\n').filter(Boolean).map(line => { const [kilobytes, ...name] = line.split('\t'); return [name.join('\t'), Number(kilobytes) * 1024]; }));
  return { total: sizes.get(path), git: sizes.get(join(path, '.git')) ?? 0, scratch: sizes.get(join(path, '.git', 'scratch')) ?? 0 };
}

export async function readRepository({ path }) {
  const { stdout } = await run('git', ['-C', path, 'ls-files', '-z'], { maxBuffer: 1 << 28 });
  let tracked = 0;
  for (const file of stdout.split('\0').filter(Boolean)) {
    const info = await lstat(join(path, file)).catch(() => null);
    if (info) tracked += info.size;
  }
  const { total, git, scratch } = await sizesOfCheckout(path);
  if (!Number.isFinite(total)) throw new Error(`du gave no size for ${path}`);
  const trackedBytes = tracked + git - scratch;
  return [{ name: basename(path), tracked_gb: rounded(trackedBytes / GB, 2), untracked_gb: rounded(Math.max(0, total - trackedBytes) / GB, 2) }];
}

export const SUBJECT_READERS = { 'media-file': readMediaFile, repository: readRepository };
