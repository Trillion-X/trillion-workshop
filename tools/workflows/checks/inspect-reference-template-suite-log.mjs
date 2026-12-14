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
const SCAN_BYTES = 128 * 1024 * 1024;
const CHUNK_BYTES = 64 * 1024;
const LINE_BYTES = 4096;
const EXCERPT_BYTES = 8 * 1024;
const MOST_EXCERPTS = 100;
const FOLLOWING_LINES = 20;
const RELEVANT_BYTES = 2048;
const MOST_RELEVANT_PER_GROUP = 80;
const REPORT_BYTES = 2 * 1024 * 1024 - 1;
const FAILURE = /^(?:\s*(?:not ok\b|[✖×]\s|FAIL(?:ED)?(?:\s|:)|Failed:\s)|#\s*(?:fail|cancelled)\s+[1-9]\d*\b)/u;
const RELEVANCE = [
  { id: 'reference-template-files', expression: /reference-template|script-template-completion|check[-_]script[-_]template|check-a-script-keeps-its-word-template|fill-a-template-without-changing-its-words|content-script-reference-completion|correct-added-steps-and-edges|correct-step-changes|correct-a-stored-step-on-this-computer|correct-checks-read-bindings|inspect-current-bootstrap-owner/gi },
  { id: 'shared-validator', expression: /validate-reference-adaptation-contract|check-a-port-against-its-source/gi },
  { id: 'workspace-sql-records', expression: /workspace\/sql-records(?:\.test)?\.ts/gi },
  { id: 'time-budget-refusal', expression: /This run has no time left/gi },
].map(group => ({ ...group, matches: 0, excerpts: [], byTerm: new Map() }));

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
let pendingFailures = [];
const previous = [];
let line = Buffer.alloc(0), lineTruncated = false, lineNumber = 0, matches = 0, clippedLines = 0;
const acceptLine = () => {
  lineNumber += 1;
  const text = line.toString('utf8').replace(/\r$/, '').replace(/\u001b\[[0-9;]*m/g, '');
  if (lineTruncated) clippedLines += 1;
  const shown = `${lineNumber}: ${clip(text, 1024)}${lineTruncated ? ' [line clipped]' : ''}`;
  for (const excerpt of pendingFailures) {
    excerpt.text = clip(`${excerpt.text}\n${shown}`, EXCERPT_BYTES);
    excerpt.remaining_after -= 1;
  }
  pendingFailures = pendingFailures.filter(excerpt => excerpt.remaining_after > 0);
  if (FAILURE.test(text)) {
    matches += 1;
    if (failureExcerpts.length < MOST_EXCERPTS) {
      const excerpt = { line: lineNumber, matched_line: clip(text, 1024),
        text: clip([...previous, shown].join('\n'), EXCERPT_BYTES), remaining_after: FOLLOWING_LINES };
      failureExcerpts.push(excerpt);
      pendingFailures.push(excerpt);
    }
  }
  previous.push(shown);
  if (previous.length > 2) previous.shift();
  line = Buffer.alloc(0);
  lineTruncated = false;
};

// Search every scanned byte, including beyond a clipped long line. The overlap catches a filename split across chunks.
let relevantCarry = Buffer.alloc(0);
const acceptRelevantBytes = (bytes, offset) => {
  const carryLength = relevantCarry.length;
  const window = Buffer.concat([relevantCarry, bytes]);
  // All relevance patterns are ASCII; latin1 preserves exact byte indices even across a UTF-8 boundary.
  const text = window.toString('latin1');
  for (const group of RELEVANCE) {
    group.expression.lastIndex = 0;
    for (const match of text.matchAll(group.expression)) {
      const start = match.index;
      const end = start + match[0].length;
      if (end <= carryLength) continue;
      group.matches += 1;
      const term = match[0].toLowerCase();
      const samples = group.byTerm.get(term) ?? [];
      const excerpt = { byte_offset: offset - carryLength + start, match: match[0],
        text: clip(window.subarray(Math.max(0, start - 512), Math.min(window.length, end + 1536)).toString('utf8'), RELEVANT_BYTES) };
      if (samples.length === 3) {
        // Keep the first two and latest occurrence of each term so common older filenames cannot hide another file.
        Object.assign(samples[2], excerpt);
      } else if (group.excerpts.length < MOST_RELEVANT_PER_GROUP) {
        samples.push(excerpt);
        group.excerpts.push(excerpt);
        group.byTerm.set(term, samples);
      }
    }
  }
  relevantCarry = Buffer.from(window.subarray(Math.max(0, window.length - 512)));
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
    acceptRelevantBytes(chunk.subarray(0, bytesRead), scanned);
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
    protocol: 'reference-template-suite-log-snapshot/2', observed_at: new Date().toISOString(),
    final_verdict: false, source_run: RUN, source_file: LOG,
    source_before: { bytes: before.size, mtime: before.mtime.toISOString() },
    source_after: { bytes: after.size, mtime: after.mtime.toISOString() },
    changed_during_read: before.size !== after.size || before.mtimeMs !== after.mtimeMs,
    scan: { from_byte: 0, bytes: scanned, limit_bytes: SCAN_BYTES,
      covered_initial_file: scanned === before.size, lines: lineNumber, clipped_lines: clippedLines,
      failure_pattern_matches: matches, retained_first_matches: failureExcerpts.length,
      omitted_failure_matches: matches - failureExcerpts.length, following_lines_per_failure: FOLLOWING_LINES },
    failure_excerpts: failureExcerpts.map(({ remaining_after, ...entry }) => entry),
    relevance: RELEVANCE.map(({ id, matches, excerpts }) => ({ id, matches, retained: excerpts.length,
      omitted_matches: matches - excerpts.length, excerpts })),
    tail: { from_byte: tailStart, bytes_read: tailRead, limit_bytes: TAIL_BYTES,
      text: clip(tail.subarray(0, tailRead).toString('utf8'), TAIL_BYTES) },
    note: 'A bounded log snapshot is not the suite exit result. Failure-pattern blocks and relevance matches are evidence to inspect, not attribution to this repair. Absent matches do not prove a pass. A currently running test may buffer its output until it exits.',
  };
} finally { await file.close(); }

// JSON escaping can expand raw text. Bound the actual serialized report, preserving every retained match's metadata.
let serialized, textBudget = EXCERPT_BYTES;
report.output = { limit_bytes: REPORT_BYTES, text_reduced_for_output_bound: false };
for (;;) {
  serialized = `${JSON.stringify(report, null, 2)}\n`;
  if (Buffer.byteLength(serialized, 'utf8') <= REPORT_BYTES) break;
  assert.ok(textBudget > 256, 'The fixed report metadata unexpectedly exceeds its byte bound.');
  textBudget = Math.floor(textBudget / 2);
  report.output.text_reduced_for_output_bound = true;
  for (const excerpt of report.failure_excerpts) excerpt.text = clip(excerpt.text, textBudget);
  for (const group of report.relevance) for (const excerpt of group.excerpts) excerpt.text = clip(excerpt.text, Math.min(textBudget, RELEVANT_BYTES));
  report.tail.text = clip(report.tail.text, Math.max(8192, textBudget * 8));
}
await writeFile(join(outputFolder, REPORT), serialized, { flag: 'wx', mode: 0o600 });
process.stdout.write(`${JSON.stringify({ report: REPORT, source_bytes: report.source_before.bytes,
  scanned_bytes: report.scan.bytes, failure_pattern_matches: matches, retained_excerpts: failureExcerpts.length,
  tail_bytes: report.tail.bytes_read, final_verdict: false })}\n`);
