// Program-only native workflow fixture. These steps measure synthetic media, never a content piece or an approved timeline.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { identityOfFileBytes } from '../../content-identity/read-data/made-from.mjs';
import { askTheReader, sqlReader } from '../../run-sql-in-my-database/do-work/sql-reader.mjs';
import { compositeOfVersion } from '../do-work/version-parts.mjs';

const [stage] = process.argv.slice(2);
const given = JSON.parse(readFileSync(0, 'utf8'));
const run = basename(dirname(process.env.WF_TIMINGS ?? ''));
assert.match(run, /^[0-9]+-[0-9]+-/, 'The real native host supplies this run identity.');
const log = () => appendFileSync(given.log, JSON.stringify({ stage, run }) + '\n');
const criterion = async () => {
  const reader = sqlReader();
  assert.ok(reader, 'Use only this computer\'s existing SQL reader.');
  const answer = await askTheReader(reader, { database: given.database, sql: 'select 50::integer as minimum_luma', params: [] });
  assert.equal(answer.exit_code, 0, answer.error);
  const rows = answer.result?.rows;
  assert.equal(rows?.length, 1);
  assert.equal(rows[0].minimum_luma, 50);
  return rows[0].minimum_luma;
};
let answer;
if (stage === 'version-preview') {
  const flatIdentity = identityOfFileBytes(given.flat);
  const made = compositeOfVersion({ flat: given.flat, flatIdentity,
    plan: { width: 64, height: 64, seconds: 0.4, overlays: [], images: [] },
    media: () => assert.fail('The synthetic flat names no layer'), cache: given.cache,
    out: join(given.proofs, run), identityOf: identityOfFileBytes });
  answer = { cut: made.identity, version_preview: { path: made.file, identity: made.identity,
    bytes: statSync(made.file).size, flat: { path: given.flat, identity: flatIdentity } } };
} else if (stage === 'gather') {
  const minimum_luma = await criterion();
  assert.equal(identityOfFileBytes(given.version_preview.path), given.cut, 'The request uses the actual producer bytes.');
  answer = { request: { cut: given.cut, path: given.version_preview.path, minimum_luma, database: given.database, log: given.log } };
} else if (stage === 'measure') {
  const minimum_luma = await criterion();
  assert.equal(given.minimum_luma, minimum_luma);
  assert.equal(identityOfFileBytes(given.path), given.cut, 'Measurement rereads the exact requested bytes.');
  const pixels = execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', given.path, '-frames:v', '1',
    '-vf', 'format=gray', '-f', 'rawvideo', '-pix_fmt', 'gray', '-'], { timeout: 10000 });
  const luma = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
  answer = { cut: given.cut, luma, minimum_luma, passes: luma >= minimum_luma };
} else throw new Error('Only the three declared synthetic fixture steps may run.');
log();
process.stdout.write(JSON.stringify(answer) + '\n');
