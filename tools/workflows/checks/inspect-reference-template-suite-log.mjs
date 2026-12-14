// Read-only snapshot of this repair's one existing full-suite log. No process, test or account operation.
// The sole argument is the native checker's output folder; no source path or command is accepted.
import assert from 'node:assert/strict';
import { constants } from 'node:fs';
import { lstat, open, realpath, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';

const RUN = 'ac4e14988667-2026-12-14T17-17-37Z-MiIwro';
const LOG = 'reference-template-full-suite.log';
const REPORT = 'reference-template-suite-log-snapshot.json';
const TAIL_BYTES = 64 * 1024;
const SCAN_BYTES = 64 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const LINE_BYTES = 4096;
const EXCERPT_BYTES = 2048;
const MOST_EXCERPTS = 40;
const FAILURE = /^(?:\s*(?:not ok\b|[✖×]\s|FAIL(?:ED)?(?:\s|:)|Failed:\s)|#\s*(?:fail|cancelled)\s+[1-9]\d*\b)/u;

const [askedOut, ...extra] = process.argv.slice(2);
assert.ok(isAbsolute(askedOut ?? '') && extra.length === 0, 'Supply only the native checker output folder.');
const sourceRoot = await realpath(join(homedir(), 'dev/reference-template-repair-checks/full-suite-output'));
const runFolder = await realpath(join(sourceRoot, RUN));
assert.equal(dirname(runFolder), sourceRoot, 'The fixed run folder must remain inside its declared source root.');
assert.equal(basename(runFolder), RUN, 'The fixed run folder must not resolve to another run.');
const source = join(runFolder, LOG);
const outputFolder = await realpath(askedOut);
assert.ok((await stat(outputFolder)).isDirectory(), 'The checker output folder must exist.');
const outputWithinSource = relative(sourceRoot, outputFolder);
assert.ok(outputWithinSource === '..' || outputWithinSource.startsWith(`..${sep}`) || isAbsolute(outputWithinSource), 'Do not write within the source log tree.');
const named = await lstat(source);
assert.ok(named.isFile() && !named.isSymbolicLink(), 'The fixed source must be a regular file, not a link.');
assert.equal(typeof constants.O_NOFOLLOW, 'number', 'This reader requires no-follow file opens.');
const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);

const clip = (text, most) => {
  let bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= most) return text;
  let shown = bytes.subarray(0, most).toString('utf8');
  while (Buffer.byteLength(shown, 'utf8') > most) shown = shown.slice(0, -1);
  return shown;
};
const failureExcerpts = [];
const previous = [];
let line = Buffer.alloc(0), lineTruncated = false, lineNumber = 0, matches = 0;
const acceptLine = () => {
  lineNumber += 1;
  const text = line.toString('utf8').replace(/\r$/, '').replace(/\u001b\[[0-9;]*m/g, '');
  const shown = `${lineNumber}: ${clip(text, 512)}${lineTruncated ? ' [line clipped]' : ''}`;
  for (const excerpt of failureExcerpts) if (excerpt.remaining_after > 0) {
    excerpt.text = clip(`${excerpt.text}\n${shown}`, EXCERPT_BYTES);
    excerpt.remaining_after -= 1;
  }
  if (FAILURE.test(text)) {
    matches += 1;
    failureExcerpts.push({ line: lineNumber, text: clip([...previous, shown].join('\n'), EXCERPT_BYTES), remaining_after: 2 });
    if (failureExcerpts.length > MOST_EXCERPTS) failureExcerpts.shift();
  }
  previous.push(shown);
  if (previous.length > 2) previous.shift();
  line = Buffer.alloc(0);
  lineTruncated = false;
};
const acceptBytes = bytes => {
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start);
    const end = newline < 0 ? bytes.length : newline;
    const room = Math.max(0, LINE_BYTES - line.length);
    if (end - start > room) lineTruncated = true;
    if (room) line = Buffer.concat([line, bytes.subarray(start, Math.min(end, start + room))]);
    if (newline < 0) break;
    acceptLine();
    start = newline + 1;
  }
};

let report;
try {
  const before = await file.stat();
  assert.equal(before.dev, named.dev);
  assert.equal(before.ino, named.ino);
  const scanLimit = Math.min(before.size, SCAN_BYTES);
  const chunk = Buffer.alloc(CHUNK_BYTES);
  let scanned = 0;
  while (scanned < scanLimit) {
    const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, scanLimit - scanned), scanned);
    if (!bytesRead) break;
    acceptBytes(chunk.subarray(0, bytesRead));
    scanned += bytesRead;
  }
  if (line.length || lineTruncated) acceptLine();
  const tailStart = Math.max(0, before.size - TAIL_BYTES);
  const tail = Buffer.alloc(before.size - tailStart);
  let tailRead = 0;
  while (tailRead < tail.length) {
    const { bytesRead } = await file.read(tail, tailRead, tail.length - tailRead, tailStart + tailRead);
    if (!bytesRead) break;
    tailRead += bytesRead;
  }
  const after = await file.stat();
  report = {
    protocol: 'reference-template-suite-log-snapshot/1', observed_at: new Date().toISOString(),
    final_verdict: false, source_run: RUN, source_file: LOG,
    source_before: { bytes: before.size, mtime: before.mtime.toISOString() },
    source_after: { bytes: after.size, mtime: after.mtime.toISOString() },
    changed_during_read: before.size !== after.size || before.mtimeMs !== after.mtimeMs,
    scan: { from_byte: 0, bytes: scanned, limit_bytes: SCAN_BYTES,
      covered_initial_file: scanned === before.size, lines: lineNumber,
      failure_pattern_matches: matches, retained_last_matches: failureExcerpts.length },
    failure_excerpts: failureExcerpts.map(({ remaining_after, ...entry }) => entry),
    tail: { from_byte: tailStart, bytes_read: tailRead, limit_bytes: TAIL_BYTES,
      text: clip(tail.subarray(0, tailRead).toString('utf8'), TAIL_BYTES) },
    note: 'A bounded log snapshot is not the suite exit result. Failure-pattern excerpts are candidates to inspect; absent matches do not prove a pass. A currently running test may buffer its output until it exits.',
  };
} finally { await file.close(); }

await writeFile(join(outputFolder, REPORT), `${JSON.stringify(report, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
process.stdout.write(`${JSON.stringify({ report: REPORT, source_bytes: report.source_before.bytes,
  scanned_bytes: report.scan.bytes, failure_pattern_matches: matches, retained_excerpts: failureExcerpts.length,
  tail_bytes: report.tail.bytes_read, final_verdict: false })}\n`);
