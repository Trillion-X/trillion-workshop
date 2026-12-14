// A rule excludes only the facts its negative condition actually matches. All rows and words below are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { judge, makeJudge, ruleApplies } from '../do-work/judge-words.mjs';
import { withSpokenOrigins } from '../../check-against-a-persons-rules-and-verdicts/do-work/spoken-origins.mjs';
import { check, compileVerdictRules } from '../../check-against-a-persons-rules-and-verdicts/do-work/rules-and-verdicts.mjs';

const writing = { id: 'fixture-writing', words: ['zorblax'], says: 'Do not add this word.',
  unless: { path: 'origin', where: 'recorded' } };
const text = 'We zorblax the notes.';

test('unless leaves missing, different and unverified facts subject to the rule', () => {
  const run = makeJudge([writing]);
  for (const value of [undefined, {}, { origin: null }, { origin: 'added' }, { origin: 'unverified' }]) {
    assert.equal(run([{ text, value }]).length, 1, JSON.stringify(value));
  }
  assert.equal(run([{ text, value: { origin: 'recorded' } }]).length, 0);
  assert.equal(ruleApplies(writing, { text, value: { origin: 'recorded elsewhere' } }), true);
});

test('unless uses exact where values and all conditions must match', () => {
  const row = { ...writing, unless: [{ path: 'origin', where: ['recorded', 'quoted'] }, { path: 'review.verified', where: true }] };
  assert.equal(ruleApplies(row, { text, value: { origin: 'recorded', review: { verified: true } } }), false);
  for (const value of [{ origin: 'recorded' }, { origin: 'recorded', review: { verified: false } }, { origin: 'added', review: { verified: true } }]) {
    assert.equal(ruleApplies(row, { text, value }), true);
  }
});

test('when and unless compose without changing the positive condition', () => {
  const row = { ...writing, when: { path: 'channel', where: 'public' } };
  assert.equal(ruleApplies(row, { text, value: { channel: 'public' } }), true);
  assert.equal(ruleApplies(row, { text, value: { channel: 'public', origin: 'recorded' } }), false);
  assert.equal(ruleApplies(row, { text, value: { channel: 'private' } }), false);
  assert.equal(ruleApplies(row, { text }), false);
});

test('a malformed unless is refused at compilation, including with no input', () => {
  for (const unless of [null, [], [{ path: 'origin' }], 'origin', { path: '', where: 'recorded' }]) {
    assert.throws(() => makeJudge([{ ...writing, unless }]), /unless/);
  }
});

test('excluding the only rule never turns uncovered input into a pass', () => {
  assert.equal(judge({ items: [{ text, value: { origin: 'recorded' } }], rules: [writing] }).status, 'no-applicable-rule');
  assert.equal(judge({ text, rules: [writing] }).status, 'failed');
});

test('across rules use only included items while retaining unknown-origin input', () => {
  const row = { ...writing, across: true, count_at_most: 1 };
  const items = [{ text, value: { origin: 'recorded' } }, { text }, { text, value: { origin: 'added' } }];
  const findings = makeJudge([row])(items);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].found, 2);
});

test('literal recording provenance can exclude a writing rule while generated, changed and unverified words still fail', () => {
  const fold = { lowercase: true, collapse_space: true, strip_trailing: '[.!?]+' };
  const spans = [{ clip: 'fixture-take', from: 1, to: 5, text, speaker_verified: true }];
  const rules = [{ ...writing, unless: { path: 'origin', where: 'own-words' } },
    { id: 'fixture-mechanical', pattern: 'cut-off-', says: 'Keep a complete word.' }];
  const cases = [
    [text, spans, 'own-words', 'pass'],
    ['We zorblax the notes today.', spans, 'added-words', 'fail'],
    ['They zorblax the notes.', spans, 'added-words', 'fail'],
    [text, [{ ...spans[0], speaker_verified: false }], 'unverified-speaker', 'fail'],
    [text, [], 'added-words', 'fail'],
  ];
  for (const [words, evidence, origin, verdict] of cases) {
    const units = withSpokenOrigins([{ text: words, kind: 'line', facts: { origin: 'own-words' } }], evidence, { fold });
    const result = check(units, rules).results[0];
    assert.equal(result.facts.origin, origin);
    assert.equal(result.verdict, verdict);
    assert.deepEqual(result.waived, []);
  }
  assert.equal(check([{ text, kind: 'line' }], rules).results[0].verdict, 'fail');
});

test('a rule without unless still rejects a mechanical fault in verified recorded words', () => {
  const words = 'We zorblax the cut-off-';
  const units = withSpokenOrigins([{ text: words, kind: 'line' }],
    [{ clip: 'fixture-take', from: 1, to: 5, text: words, speaker_verified: true }],
    { fold: { lowercase: true, collapse_space: true } });
  const result = check(units, [{ ...writing, unless: { path: 'origin', where: 'own-words' } },
    { id: 'fixture-mechanical', pattern: 'cut-off-', says: 'Keep a complete word.' }]).results[0];
  assert.equal(result.verdict, 'fail');
  assert.deepEqual(result.breaks.map(finding => finding.rule), ['fixture-mechanical']);
});

const document = rows => compileVerdictRules({ rows, fold: { lowercase: true, collapse_space: true },
  stage: { default: 'final' }, stance_rule: 'fixture-stance', novel: { rule: 'fixture-novel', says: 'No owner rule applies.' },
  agree_clears: { rules: [] } });

test('verdict-document rows retain origin facts for applicability and the actual predicate', () => {
  const mechanical = { id: 'fixture-mechanical', pattern: 'cut-off-', says: 'Keep a complete word.' };
  const verdictRules = document([{ ...writing, unless: { path: 'origin', where: 'own-words' } }, mechanical]);
  const sourced = withSpokenOrigins([{ text, kind: 'line' }],
    [{ clip: 'fixture-take', from: 1, to: 5, text, speaker_verified: true }], { fold: verdictRules.doc.fold });
  assert.equal(check(sourced, [mechanical], { verdictRules }).results[0].verdict, 'pass');
  for (const facts of [undefined, {}, { origin: 'unverified-speaker' }, { origin: 'added-words' }]) {
    const result = check([{ text, kind: 'line', facts }], [mechanical], { verdictRules }).results[0];
    assert.equal(result.verdict, 'fail');
    assert.ok(result.breaks.some(finding => finding.rule === writing.id));
  }
});

test('verdict reading rows skip only proven excluded facts and remain unsettled without evidence', () => {
  const mechanical = { id: 'fixture-mechanical', pattern: 'cut-off-', says: 'Keep a complete word.' };
  const reading = { id: 'fixture-reading', unless: { path: 'origin', where: 'own-words' },
    ask: { question: 'Did the new wording change the register?', options: ['yes', 'no'], fail: 'yes', per: 'unit' } };
  const verdictRules = document([mechanical, reading]);
  const own = check([{ text, kind: 'line', facts: { origin: 'own-words' } }], [mechanical], { verdictRules });
  assert.equal(own.results[0].verdict, 'pass');
  assert.equal(own.questions.length, 0);
  for (const facts of [undefined, { origin: 'unverified-speaker' }]) {
    const result = check([{ text, kind: 'line', facts }], [mechanical], { verdictRules });
    assert.equal(result.results[0].verdict, 'uncertain');
    assert.equal(result.questions.length, 1);
  }
});

test('a JSON artifact keeps its explicit document reading rows, without passing uncalibrated or unanswered questions', () => {
  const generic = { id: 'fixture-words', words: ['zorblax'], says: 'An ordinary word rule.' };
  const row = { id: 'fixture-edit-reading', kinds: ['fixture-edit'],
    when: { path: 'format.option', where: 'fixture-format' },
    unless: { path: 'status', where: 'not-selected' },
    says: 'Read the selected edit.',
    ask: { question: 'Does the edit contradict its stated source?', options: ['yes', 'no'], fail: 'yes', per: 'unit',
      calibration: { status: 'usable', t_pass: 0.2, t_fail: 0.8 } } };
  const unit = { kind: 'fixture-edit', view: { format: { option: 'fixture-format' }, status: 'selected' } };
  const verdictRules = document([row]);
  const missing = check([unit], [generic], { verdictRules, stage: 'review' });
  assert.equal(missing.questions.length, 1);
  assert.equal(missing.questions[0].text, JSON.stringify(unit.view));
  assert.equal(missing.results[0].verdict, 'uncertain');
  assert.deepEqual(missing.results[0].applicable_rule_ids, [row.id]);
  assert.ok(!missing.results[0].uncertain.some(f => f.rule === 'fixture-novel' || f.rule === 'no-applicable-rule'));
  const id = missing.questions[0].id;
  assert.equal(check([unit], [generic], { verdictRules, answers: { [id]: { yes: 0.1, no: 0.9 } } }).results[0].verdict, 'pass');
  assert.equal(check([unit], [generic], { verdictRules, answers: { [id]: { yes: 0.9, no: 0.1 } } }).results[0].verdict, 'fail');
  const unqualified = document([{ ...row, ask: { ...row.ask, calibration: { status: 'unseparable' } } }]);
  assert.equal(check([unit], [generic], { verdictRules: unqualified, answers: { [id]: { yes: 0, no: 1 } } }).results[0].verdict, 'uncertain');
  for (const view of [{ ...unit.view, status: 'not-selected' }, { format: { option: 'other-format' } }]) {
    const excluded = check([{ ...unit, view }], [generic], { verdictRules, stage: 'review' });
    assert.equal(excluded.questions.length, 0);
    assert.equal(excluded.results[0].qualification, 'unqualified');
  }
});
