// Select individually checked takes that can be kept before the whole script is ready.
import { spawnSync } from 'node:child_process';
import { createReadStream, readFileSync } from 'node:fs';
import { makeHashCodeHasher } from '../../content-identity/read-data/identity.mjs';
import { usableWordTimes } from '../read-data/speak.mjs';

const readBackCheck = process.argv[2];
if (!readBackCheck) throw new Error('Give the workflow’s existing read-back checker.');

async function readTake(take) {
  const timing = JSON.parse(readFileSync(take.words_file, 'utf8'));
  if (timing.source !== take.file || !usableWordTimes(timing.words)) {
    throw new Error('The timed words do not match the take or have no usable times.');
  }
  const hash = makeHashCodeHasher();
  let bytes = 0;
  for await (const piece of createReadStream(take.out)) {
    hash.update(piece);
    bytes += piece.length;
  }
  if (!bytes || bytes !== take.bytes || hash.identity() !== take.file) {
    throw new Error('The sound does not match the checked take.');
  }
  const readBack = spawnSync('python3', ['-I', readBackCheck, take.text, take.words_file], { encoding: 'utf8' });
  if (readBack.error) throw readBack.error;
  if (readBack.status !== 0 || JSON.parse(readBack.stdout).result?.ok !== true) {
    throw new Error('The timed words do not cover the script in order.');
  }
  return timing;
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const { takes } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
if (!Array.isArray(takes)) throw new Error('Give the checked takes as an array.');
const items = [];
const refused = [];
for (const take of takes) {
  if (take?.failed || take?.read_back?.ok !== true || take.pace_ok !== true) {
    refused.push({ line: take?.line, why: 'The take did not pass the word and pace checks.' });
    continue;
  }
  try {
    items.push({ ...take, timing: await readTake(take) });
  } catch (error) {
    refused.push({ line: take.line, why: error.message });
  }
}
console.log(JSON.stringify({ items, refused, has_items: items.length > 0 }));
