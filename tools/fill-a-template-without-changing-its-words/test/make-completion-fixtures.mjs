// Retained, synthetic fixtures for checking the installed native tool on its real computer.
// node test/make-completion-fixtures.mjs <output folder> [--check]
import { mkdirSync, readFileSync, writeFileSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { checkScriptWordTemplate, DEFAULT_ADAPTATION } from '../do-work/check-script-template.mjs';

const here = fileURLToPath(new URL('..', import.meta.url));
const identify = bytes => makeHashCodeHexFromBytes(Buffer.from(bytes));

export function makeCompletionFixtures(output) {
  const folder = resolve(output, 'reference-template-fixtures');
  mkdirSync(folder, { recursive: true });
  const save = (name, value) => {
    const bytes = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    writeFileSync(join(folder, name), bytes);
    return { file: name, identity: identify(bytes) };
  };
  const words = 'Bring that spark back in u after practice.'.split(' ');
  const template = {
    schema: 'word-template@1', registry: null, piece: { id: 'owned-fixture-reference', medium: 'video', kind: 'reference' },
    tokens: words.map((word, index) => ({ id: `w${index}`, unit: 'line', mark: index === words.length - 1 ? 'SLOT' : 'KEEP',
      ...(index === words.length - 1 ? { slot: 'activity', slot_dims: ['speech.word'] } : {}), dims: { 'speech.word': word } })),
    slots: { activity: { id: 'activity', type: 'TOPIC', rule: 'R7-named-thing', note: 'the named activity' } },
    lines: [{ id: 'speech.word:L1', dim: 'speech.word', tokens: words.map((_, index) => `w${index}`) }],
    fills: {}, pending: [], conflicts: [], units: [], notes: {},
  };
  const savedTemplate = save('template.json', template);
  save('source.txt', 'training\ncompetition\n');
  const filled = (name, value, sources) => {
    save(`${name}-fills.json`, { fills: { activity: { value, sources } } });
    const target = join(folder, `${name}.json`);
    const run = spawnSync('python3', ['-I', '-B', join(here, 'do-work/fill.py'), join(folder, savedTemplate.file),
      join(folder, `${name}-fills.json`), join(folder, `${name}.md`), '--piece', target], { encoding: 'utf8' });
    if (run.status !== 0) throw new Error(run.stderr || run.stdout || 'The fixture fill failed.');
    return { file: `${name}.json`, identity: identify(readFileSync(target)) };
  };
  const first = filled('filled-training', 'training', ['source.txt:1']);
  const next = filled('filled-competition', 'competition', ['source.txt:2']);
  const unchecked = filled('filled-unchecked', 'training', ['https://example.test/unread-source']);
  const evidence = fill => ({ folder, template_file: savedTemplate.file, template_identity: savedTemplate.identity,
    filled_piece_file: fill.file, filled_piece_identity: fill.identity });
  const computer = { 'read-a-folder': { folder } };
  const base = { computer, format: { word_template: template.piece.id },
    script: { beats: [{ id: 'one', words: 'Bring that spark back in u after training.' }], word_template_evidence: evidence(first) } };
  const cases = [];
  const add = (name, passed, input, applicable = true) => cases.push({ name, expected_passed: passed, expected_applicable: applicable, input });
  add('sourced-fill-preserves-u', true, structuredClone(base));
  const drift = structuredClone(base);
  drift.review = { rewrites: [{ id: 'one', before: base.script.beats[0].words,
    after: 'Bring that spark back in you after training.' }] };
  add('post-review-KEEP-drift', false, drift);
  const absent = structuredClone(base);
  absent.script.word_template_evidence.template_file = 'not-created.json';
  add('missing-template', false, absent);
  const missingProof = structuredClone(base);
  delete missingProof.script.word_template_evidence;
  add('missing-check-evidence', false, missingProof);
  const unread = structuredClone(base);
  unread.script.word_template_evidence = evidence(unchecked);
  add('unchecked-source', false, unread);
  const changed = structuredClone(base);
  changed.review = { rewrites: [{ id: 'one', before: base.script.beats[0].words,
    after: 'Bring that spark back in u after competition.' }], word_template_evidence: evidence(next) };
  add('sourced-slot-review-update', true, changed);
  add('original-no-reference', true, { computer, format: {}, script: { beats: [{ id: 'one', words: 'Entirely original fixture words.' }] } }, false);
  const reference = save('presentation-reference.txt', 'An observed presentation pattern from this synthetic fixture.');
  const contract = {
    schema: 'reference-adaptation-contract/reference-grounded-adaptation', id: 'REF-OWNED-FIXTURE-SCOPE', status: 'BASELINED',
    directive: { thread_id: 'owned-fixture', message_multihash: identify(DEFAULT_ADAPTATION), quote: DEFAULT_ADAPTATION },
    mode: 'INSPIRATION_ONLY', sources: [{ path: reference.file, multihash: reference.identity, url: 'https://example.test/presentation', ownership: 'user-owned' }],
    targets: [{ path: 'planned-original-script.txt' }], preserve: ['presentation pattern'], allowed_deltas: ['original wording'],
    banned_substitutions: [], baseline: {}, proof: { originality_ref: 'planned-original-script', test_refs: [] },
  };
  const savedContract = save('adaptation-scope.json', contract);
  add('source-only-presentation-scope', true, { computer, format: {}, reference_video: { source: 'https://example.test/presentation' },
    script: { beats: [{ id: 'one', words: 'Original words with a referenced presentation pattern.' }], word_template_evidence: {
      folder, adaptation_contract_file: savedContract.file, adaptation_contract_identity: savedContract.identity } } });
  const casesFile = join(folder, 'cases.json');
  save('cases.json', { tool: 'tool:check-a-script-keeps-its-word-template', synthetic: true, cases });
  return { folder, cases_file: casesFile, cases };
}

if (process.argv[1] && import.meta.url === new URL(`file://${realpathSync(process.argv[1])}`).href) {
  if (!process.argv[2]) throw new Error('Give the output folder for retained synthetic fixtures.');
  const made = makeCompletionFixtures(process.argv[2]);
  const observations = process.argv.includes('--check') ? made.cases.map(one => {
    const result = checkScriptWordTemplate(one.input, made.folder);
    return { name: one.name, expected_passed: one.expected_passed, passed: result.passed,
      matched: result.passed === one.expected_passed && result.applicable === one.expected_applicable, problems: result.problems };
  }) : null;
  console.log(JSON.stringify({ folder: made.folder, cases_file: made.cases_file, count: made.cases.length, observations }));
  if (observations?.some(one => !one.matched)) process.exitCode = 1;
}
