import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkScriptWordTemplate, DEFAULT_ADAPTATION, referenceIsPresent } from '../do-work/check-script-template.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const folder = fileURLToPath(new URL('..', import.meta.url));
const identity = value => makeHashCodeHexFromBytes(Buffer.from(value));
const json = value => JSON.stringify(value, null, 2);

function fixture(t, { withSlot = true, dimension = 'speech.word', words = 'Bring that spark back in u after practice.' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'script-template-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const parts = words.split(' ');
  const template = {
    schema: 'word-template@1', registry: null,
    piece: { id: 'fixture-reference', medium: dimension === 'speech.word' ? 'video' : 'text-post', kind: 'reference' },
    tokens: parts.map((word, index) => ({ id: `w${index}`, unit: 'one', mark: withSlot && index === parts.length - 1 ? 'SLOT' : 'KEEP',
      ...(withSlot && index === parts.length - 1 ? { slot: 'activity', slot_dims: [dimension] } : {}), dims: { [dimension]: word } })),
    slots: withSlot ? { activity: { id: 'activity', type: 'TOPIC', rule: 'R7-named-thing', note: 'the named activity' } } : {},
    lines: [{ id: `${dimension}:L1`, dim: dimension, tokens: parts.map((_, i) => `w${i}`) }],
    fills: {}, pending: [], conflicts: [], units: [], notes: {},
  };
  const write = (name, value) => {
    const content = typeof value === 'string' ? value : json(value);
    writeFileSync(join(root, name), content);
    return { file: name, identity: identity(content) };
  };
  write('source.txt', 'training\ncompetition\n');
  const savedTemplate = write('template.json', template);
  let serial = 0;
  const makeFill = (value = 'training', sources = ['source.txt:1'], additional = {}) => {
    const number = serial++;
    const fills = { fills: withSlot ? { activity: { value, sources, ...additional } } : {} };
    write(`fills-${number}.json`, fills);
    const out = join(root, `filled-${number}.json`);
    const run = spawnSync('python3', ['-I', '-B', join(folder, 'do-work/fill.py'), join(root, savedTemplate.file),
      join(root, `fills-${number}.json`), join(root, `filled-${number}.md`), '--piece', out], { encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr || run.stdout);
    return { file: `filled-${number}.json`, identity: identity(readFileSync(out)) };
  };
  const savedFill = makeFill();
  const evidence = filled => ({ folder: root, template_file: savedTemplate.file, template_identity: savedTemplate.identity,
    filled_piece_file: filled.file, filled_piece_identity: filled.identity });
  const request = {
    format: { word_template: template.piece.id },
    script: { beats: [{ id: 'b1', words: withSlot ? words.replace(/practice\.$/, 'training.') : words }], word_template_evidence: evidence(savedFill) },
  };
  return { root, template, write, request, savedTemplate, savedFill, evidence, makeFill };
}

const refused = result => { assert.equal(result.passed, false, JSON.stringify(result)); assert.ok(result.problems.length); };
const passed = result => { assert.equal(result.passed, true, JSON.stringify(result)); assert.deepEqual(result.problems, []); };

test('original work is allowed without a file read or a fabricated template', () => {
  const result = checkScriptWordTemplate({ format: {}, script: { beats: [{ id: 'one', words: 'An original line.' }] } });
  passed(result);
  assert.equal(result.applicable, false);
});

test('applicability includes the selected reference candidate and cannot be waived on the script', () => {
  assert.equal(referenceIsPresent({ format: { chosen_format: 'a', candidates: [{ format_row: 'a', reference: 'reference' }] }, script: { skip_template: true } }), true);
  assert.equal(referenceIsPresent({ format: { reference_adaptation: { source: 'reference', used: false } } }), true);
});

test('a complete sourced fill passes the actual checker and returns identities of the checked words and sources', t => {
  const f = fixture(t);
  const result = checkScriptWordTemplate(f.request, f.root);
  passed(result);
  assert.equal(result.evidence.template_identity, f.savedTemplate.identity);
  assert.equal(result.evidence.filled_piece_identity, f.savedFill.identity);
  assert.match(result.evidence.effective_script_identity, /^1f:[0-9a-f]{64}$/);
  assert.equal(result.evidence.sources[0].identity, identity(readFileSync(join(f.root, 'source.txt'))));
  assert.equal(result.evidence.reports.final_script.summary.keep_preserved_pct, 100);
});

test('an all-KEEP template with zero slots is valid', t => {
  const f = fixture(t, { withSlot: false });
  passed(checkScriptWordTemplate(f.request, f.root));
});

test('missing evidence, filled piece, and changed file identities are refused', t => {
  const f = fixture(t);
  const missing = structuredClone(f.request);
  delete missing.script.word_template_evidence;
  refused(checkScriptWordTemplate(missing, f.root));
  const noFill = structuredClone(f.request);
  delete noFill.script.word_template_evidence.filled_piece_file;
  refused(checkScriptWordTemplate(noFill, f.root));
  f.write('template.json', { ...f.template, note: 'changed after its evidence was kept' });
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('a self-reported pass or explanation cannot excuse a changed KEEP word', t => {
  const f = fixture(t);
  f.request.script.beats[0].words = 'Bring that energy back in u after training.';
  f.request.script.drift_report = { check: { pass: true } };
  f.request.script.drift_exceptions = [{ dim: 'speech.word', op: 'replaced', words: 'spark', reason: 'the writer preferred energy' }];
  const result = checkScriptWordTemplate(f.request, f.root);
  refused(result);
  assert.ok(result.problems.some(problem => /KEEP/.test(problem)));
});

test('literal u survives and a later substitution to you fails', t => {
  const f = fixture(t);
  passed(checkScriptWordTemplate(f.request, f.root));
  const before = f.request.script.beats[0].words;
  f.request.review = { rewrites: [{ id: 'b1', before, after: before.replace('in u ', 'in you ') }] };
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('a valid slot rewrite needs newly sourced fill evidence from the current review', t => {
  const f = fixture(t);
  const before = f.request.script.beats[0].words;
  f.request.review = { rewrites: [{ id: 'b1', before, after: before.replace('training', 'competition') }] };
  refused(checkScriptWordTemplate(f.request, f.root));
  f.request.review.word_template_evidence = f.evidence(f.makeFill('competition', ['source.txt:2']));
  const result = checkScriptWordTemplate(f.request, f.root);
  passed(result);
  assert.notEqual(result.evidence.filled_piece_identity, f.savedFill.identity);
});

test('a different sourced word cannot replace the exact slot value recorded in the checked fill', t => {
  const f = fixture(t);
  f.write('source.txt', 'training competition\n');
  const actualFill = f.makeFill('training', ['source.txt:1']);
  f.request.script.word_template_evidence = f.evidence(actualFill);
  passed(checkScriptWordTemplate(f.request, f.root));
  f.request.script.beats[0].words = f.request.script.beats[0].words.replace('training', 'competition');
  const result = checkScriptWordTemplate(f.request, f.root);
  refused(result);
  assert.ok(result.evidence.reports.final_script.summary.unsourced_fills > 0, JSON.stringify(result));
});

test('empty slot drafts, unchecked URLs, media-only citations, and unsourced derivations do not pass production', t => {
  const f = fixture(t);
  for (const [value, sources, extra] of [[null, [], {}], ['training', ['https://example.test/facts'], {}],
    ['unsupported', ['source.txt:1'], { derived: 'my interpretation' }]]) {
    const input = structuredClone(f.request);
    input.script.word_template_evidence = f.evidence(f.makeFill(value, sources, extra));
    refused(checkScriptWordTemplate(input, f.root));
  }
  f.write('recording.mp4', 'fixture bytes, not a transcript');
  f.request.script.word_template_evidence = f.evidence(f.makeFill('training', ['recording.mp4@1-2s']));
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('source text is read again and old sourced status does not pass when it changes', t => {
  const f = fixture(t);
  f.write('source.txt', 'something else\n');
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('tampering with the stored fill is detected even when the final script still matches', t => {
  const f = fixture(t);
  const changed = JSON.parse(readFileSync(join(f.root, f.savedFill.file), 'utf8'));
  changed.tokens[0].dims['speech.word'] = 'Remove';
  const stored = f.write('changed-fill.json', changed);
  f.request.script.word_template_evidence = f.evidence(stored);
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('a dropped slot in the filled artifact is refused', t => {
  const f = fixture(t);
  const changed = JSON.parse(readFileSync(join(f.root, f.savedFill.file), 'utf8'));
  changed.tokens = changed.tokens.filter(token => !token.slot);
  f.request.script.word_template_evidence = f.evidence(f.write('dropped-slot.json', changed));
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('the same production check transfers to a post word dimension', t => {
  const f = fixture(t, { dimension: 'post.word' });
  const result = checkScriptWordTemplate(f.request, f.root);
  passed(result);
  assert.deepEqual(result.evidence.checked_dimensions, ['post.word']);
});

test('all measured word dimensions need final words and explicit beat mapping', t => {
  const f = fixture(t);
  f.template.tokens.push({ id: 'screen-a', unit: 'screen', mark: 'KEEP', dims: { 'onscreen.word': 'Today' } },
    { id: 'screen-b', unit: 'screen', mark: 'KEEP', dims: { 'onscreen.word': 'only' } });
  f.template.lines.push({ id: 'onscreen.word:L1', dim: 'onscreen.word', tokens: ['screen-a', 'screen-b'] });
  const saved = f.write('template.json', f.template);
  f.request.script.word_template_evidence = { ...f.evidence(f.makeFill()), template_identity: saved.identity };
  refused(checkScriptWordTemplate(f.request, f.root));
  f.request.script.beats[0].word_template_dimension = 'speech.word';
  refused(checkScriptWordTemplate(f.request, f.root));
  f.request.script.beats.push({ id: 'screen', words: 'Today only', word_template_dimension: 'onscreen.word' });
  passed(checkScriptWordTemplate(f.request, f.root));
});

test('a template remembering a settings row requires that exact current row', t => {
  const f = fixture(t);
  const registry = JSON.parse(readFileSync(join(folder, 'read-data/dimensions.json'), 'utf8'));
  const rowId = 'record:setting:fill-a-template-without-changing-its-words~account~main';
  f.template.registry = `setting:${rowId}`;
  const saved = f.write('template.json', f.template);
  f.request.script.word_template_evidence.template_identity = saved.identity;
  refused(checkScriptWordTemplate(f.request, f.root));
  const row = { id: rowId, type: 'record:setting', value: { name: 'Fixture registry',
    scope_kind: 'account', scope_id: 'main', status: 'active', settings: JSON.stringify({ registry }) } };
  const savedRow = f.write('settings.json', row);
  Object.assign(f.request.script.word_template_evidence, { settings_record_file: savedRow.file, settings_record_identity: savedRow.identity });
  passed(checkScriptWordTemplate(f.request, f.root));
  row.value.status = 'retired';
  const retired = f.write('settings.json', row);
  f.request.script.word_template_evidence.settings_record_identity = retired.identity;
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('another template cannot be substituted and a missing retry proof cannot inherit an old one', t => {
  const f = fixture(t);
  const wrong = structuredClone(f.request);
  wrong.format.word_template = 'different-reference';
  refused(checkScriptWordTemplate(wrong, f.root));
  f.request.review = { rewrites: [], word_template_evidence: null };
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('stale rewrites and duplicate beat ids are refused', t => {
  const f = fixture(t);
  const stale = structuredClone(f.request);
  stale.review = { rewrites: [{ id: 'b1', before: 'an older line', after: f.request.script.beats[0].words }] };
  refused(checkScriptWordTemplate(stale, f.root));
  f.request.script.beats.push({ ...f.request.script.beats[0] });
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('the read grant also covers the slot source and follows the actual symlink destination', t => {
  const f = fixture(t);
  const outside = mkdtempSync(join(tmpdir(), 'other-source-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'facts.txt'), 'training\n');
  symlinkSync(join(outside, 'facts.txt'), join(f.root, 'linked.txt'));
  const filled = f.makeFill('training', ['linked.txt:1']);
  f.request.script.word_template_evidence = f.evidence(filled);
  refused(checkScriptWordTemplate(f.request, f.root));
});

function scopeFixture(t, directive = DEFAULT_ADAPTATION) {
  const f = fixture(t);
  const source = f.write('reference.txt', 'An observed presentation pattern.');
  const reference = 'https://example.test/reference';
  const contract = {
    schema: 'reference-adaptation-contract/reference-grounded-adaptation', id: 'REF-SCRIPT-SCOPE', status: 'BASELINED',
    directive: { thread_id: 'fixture', message_multihash: identity(directive), quote: directive },
    mode: 'INSPIRATION_ONLY', sources: [{ path: source.file, multihash: source.identity, url: reference, ownership: 'user-owned' }],
    targets: [{ path: 'planned-original-script.txt' }], preserve: ['presentation pattern'], allowed_deltas: ['original wording'],
    banned_substitutions: [], baseline: {}, proof: { originality_ref: 'planned-original-script', test_refs: [] },
  };
  const saved = f.write('scope.json', contract);
  const request = { format: {}, reference_video: { source: reference, ...(directive === DEFAULT_ADAPTATION ? {} : { adaptation: directive }) },
    script: { beats: [{ id: 'one', words: 'An original script with its own wording.' }], word_template_evidence: {
      folder: f.root, adaptation_contract_file: saved.file, adaptation_contract_identity: saved.identity } } };
  return { ...f, contract, request };
}

test('a supplied reference without wording scope is held instead of forcing a literal script copy', t => {
  const f = fixture(t);
  const result = checkScriptWordTemplate({ format: {}, reference_video: { source: 'reference' }, script: { beats: f.request.script.beats } }, f.root);
  refused(result);
  assert.ok(result.problems[0].includes('scope'));
});

test('the authoritative source-only presentation default accepts a pinned existing inspiration scope', t => {
  const f = scopeFixture(t);
  const originalContract = readFileSync(join(f.root, 'scope.json'));
  const result = checkScriptWordTemplate(f.request, f.root);
  passed(result);
  assert.equal(result.evidence.scope, 'reference-scope-only');
  assert.equal(result.evidence.word_template_required, false);
  assert.equal(result.evidence.adaptation_contract_identity, identity(originalContract));
  assert.deepEqual(readFileSync(join(f.root, 'scope.json')), originalContract);
});

test('a selected format reference can carry the same scoped contract without a supplied reference_video', t => {
  const f = scopeFixture(t);
  const reference = f.request.reference_video.source;
  delete f.request.reference_video;
  f.request.format = { chosen_format: 'selected', candidates: [{ format_row: 'selected', reference }] };
  passed(checkScriptWordTemplate(f.request, f.root));
  f.request.format = { reference_adaptation: { source: reference, used: true } };
  passed(checkScriptWordTemplate(f.request, f.root));
});

test('unselected candidates do not turn a selected original format into reference adaptation', () => {
  const input = { format: { chosen_format: 'original', candidates: [{ format_row: 'other', reference: 'reference' },
    { format_row: 'original', reference: null }] }, script: { beats: [{ id: 'one', words: 'An original script.' }] } };
  const result = checkScriptWordTemplate(input);
  passed(result);
  assert.equal(result.applicable, false);
});

test('an explicit inspiration directive is allowed and remains distinct from completed visuals', t => {
  const f = scopeFixture(t, 'Use the pacing as inspiration and write original material.');
  const result = checkScriptWordTemplate(f.request, f.root);
  passed(result);
  assert.equal(result.evidence.mode, 'INSPIRATION_ONLY');
});

test('visual rhythm with original narration does not become a request for the source words', t => {
  const f = scopeFixture(t, 'Use the visual rhythm and write original narration.');
  passed(checkScriptWordTemplate(f.request, f.root));
});

test('a clear instruction not to copy words preserves the original-wording scope', t => {
  const f = scopeFixture(t, 'Use the visual rhythm, but do not copy the words.');
  passed(checkScriptWordTemplate(f.request, f.root));
});

test('a negative clause cannot waive a later positive request to retain the source words', t => {
  const f = scopeFixture(t, 'Do not copy the visuals, but retain the exact words.');
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('scope cannot be self-waived, relabeled from copy words, rebound to a different source, or used over a selected template', t => {
  const f = scopeFixture(t);
  const selfWaiver = structuredClone(f.request);
  selfWaiver.script.word_template_evidence = { scope: 'not_applicable', reason: 'the writer decided' };
  refused(checkScriptWordTemplate(selfWaiver, f.root));
  const changedRequest = structuredClone(f.request);
  changedRequest.reference_video.adaptation = 'Copy the exact words of the script.';
  refused(checkScriptWordTemplate(changedRequest, f.root));
  const changedSource = structuredClone(f.request);
  changedSource.reference_video.source = 'https://example.test/different';
  refused(checkScriptWordTemplate(changedSource, f.root));
  f.request.format.word_template = 'the-selected-word-template';
  refused(checkScriptWordTemplate(f.request, f.root));
});

test('the native command uses its declared Python companion before a failing system launcher and returns actual verdicts', t => {
  const rows = JSON.parse(readFileSync(join(folder, 'what-this-tool-does-and-how-to-run-it.json'), 'utf8'));
  const row = rows.records.find(record => record.payload?.id === 'tool:check-a-script-keeps-its-word-template').payload;
  const pins = JSON.parse(readFileSync(new URL('../../../pinned-files.json', import.meta.url), 'utf8'));
  assert.deepEqual(row.invoke.programs?.python3, pins.programs.python3,
    'a Node entry point must declare its Python child with the existing interpreter pins and runtime closure');
  assert.deepEqual(row.invoke.programs.python3.fetch['macos-aarch64'].runtime_programs, [],
    'the verified standalone archive contains no framework companion; an omitted field would inherit that missing program');
  assert.deepEqual(row.invoke.programs.python3.runtime_programs, ['../Resources/Python.app/Contents/MacOS/Python'],
    'the archive override must preserve the searched installation declaration');
  assert.deepEqual(row.invoke.capabilities, ['read-a-folder']);
  assert.equal(row.result_selector, '$.result');
  const f = fixture(t);
  const selected = spawnSync('python3', ['-I', '-B', '-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  assert.equal(selected.status, 0, selected.stderr);
  const declared = join(f.root, 'declared-programs');
  const fallback = join(f.root, 'system-programs');
  mkdirSync(declared);
  mkdirSync(fallback);
  // The engine links a versioned pinned executable under its declared name before the system PATH.
  symlinkSync(selected.stdout.trim(), join(declared, 'python3'));
  writeFileSync(join(fallback, 'python3'), '#!/bin/sh\nprintf "%s\\n" "undeclared Python fallback was selected" >&2\nexit 73\n', { mode: 0o755 });
  const command = join(folder, 'do-work/check-script-template.mjs');
  const runWithPath = (input, path) => {
    const run = spawnSync(process.execPath, [command, f.root], {
      input: json(input), encoding: 'utf8', env: { ...process.env, PATH: path },
    });
    assert.equal(run.status, 0, run.stderr);
    return JSON.parse(run.stdout).result;
  };
  const missingCompanion = runWithPath(f.request, fallback);
  refused(missingCompanion);
  assert.match(missingCompanion.problems.join('; '), /undeclared Python fallback was selected/);
  const path = `${declared}:${fallback}`;
  const checked = runWithPath(f.request, path);
  passed(checked);
  assert.equal(checked.evidence.reports.final_script.summary.keep_preserved_pct, 100);
  const drifted = structuredClone(f.request);
  const before = drifted.script.beats[0].words;
  drifted.review = { rewrites: [{ id: 'b1', before, after: before.replace('in u ', 'in you ') }] };
  const drift = runWithPath(drifted, path);
  refused(drift);
  assert.match(drift.problems.join('; '), /KEEP/);
  assert.doesNotMatch(drift.problems.join('; '), /did not complete|undeclared Python fallback/);
  refused(runWithPath({ format: { word_template: 'missing' }, script: { beats: [] } }, path));
});
