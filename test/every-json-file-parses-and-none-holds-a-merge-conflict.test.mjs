// What the repository holds must be readable by the programs that read it. Workshop PR 778 landed git conflict markers in
// package-files.json (Dec 9 2026, 10:42 PM CST); tools:place could not read the tools folder, and the Mac's move to that commit
// was refused (place_moves row 6438) and Elestio's put back (row 6439). Every tracked JSON file parses, and no tracked text file
// holds a line that is a conflict marker, so a commit that carries one cannot pass this suite.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const root = new URL('..', import.meta.url).pathname;
const tracked = execFileSync('git', ['-C', root, 'ls-files', '-z'], { maxBuffer: 2 ** 28, encoding: 'utf8' }).split('\0').filter(Boolean);

// A conflict marker is a whole line: seven of < or > then a space and a name (or nothing, for the closing one), or seven = alone.
const isMarker = line => /^(<{7}|>{7})( .*)?$/.test(line) || line === '='.repeat(7);
export const conflictMarkerLines = text => text.split('\n').flatMap((line, at) => (isMarker(line) ? [at + 1] : []));

test('a line that is a conflict marker is found, and ordinary lines are not', () => {
  assert.deepEqual(conflictMarkerLines('a\n<<<<<<< HEAD\nb\n=======\nc\n>>>>>>> origin/main\n'), [2, 4, 6]);
  assert.deepEqual(conflictMarkerLines('a <<<<<<< not a marker\n======== longer\n<<<<<<<<'), []);
});

test('every tracked JSON file that holds anything parses', () => {
  const broken = [];
  for (const path of tracked.filter(file => file.endsWith('.json'))) {
    const text = readFileSync(root + path, 'utf8');
    if (text.length === 0) continue; // an empty file is a missing receipt, not merge damage: it holds no marker and breaks no reader that tolerates a receipt
    try {
      JSON.parse(text);
    } catch (error) {
      broken.push(`${path}: ${error.message}`);
    }
  }
  assert.deepEqual(broken, [], `\n${broken.join('\n')}\n`);
});

test('no tracked JSON, JavaScript, TypeScript or Markdown file holds a conflict marker', () => {
  const marked = [];
  for (const path of tracked.filter(file => /\.(json|mjs|js|ts|md)$/.test(file))) {
    const lines = conflictMarkerLines(readFileSync(root + path, 'utf8'));
    if (lines.length > 0) marked.push(`${path}: lines ${lines.slice(0, 5).join(', ')}`);
  }
  assert.deepEqual(marked, [], `\n${marked.join('\n')}\n`);
});
