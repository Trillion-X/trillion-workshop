// Exercises the existing correction owner, answer schema judge and workflow
// engine. Fixture evidence below is deliberately synthetic and grants nothing.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { schemaProblems } from '../read-data/answer-schema.mjs';
import { checkSteps } from '../read-data/check-bindings.mjs';
import { runWorkflow } from '../../write-a-job-done-in-several-steps-have/read-data/run-a-workflow.mjs';

const read = relative => JSON.parse(fs.readFileSync(new URL(relative, import.meta.url), 'utf8'));
const fixture = read('./fixtures/research-plan-before-reuse-evidence.json');
const record = read('../corrections/research-plan-records-reuse-evidence.json');
const before = fixture.definition;
const after = correctedDefinition(before, record).definition;
const clone = value => structuredClone(value);
const find = (definition, id) => definition.steps.find(step => step.id === id);
const validate = (stage, answer, definition = after) => schemaProblems(find(definition, stage).config.input.submit, answer);
const evidence = () => [{ reference: 'fixture:disposable-source', detail: 'Synthetic local fixture; no real source or licence verdict is asserted.' }];
const unknown = () => ({ status: 'unresolved', missing: 'The exact source fact has not been established.', next_action: 'Read the existing authoritative source and retain its observation.' });
const recorded = value => ({ status: 'recorded', value, evidence: evidence() });
function candidate(kind, id) {
  return {
    id, name: `Synthetic ${kind} candidate`,
    source: recorded('fixture:source'),
    licence: recorded('Fixture-only licence text, not a legal permission'),
    version: recorded('fixture-revision-1'),
    invocation: recorded('fixture-command --input fixture.json; fixture output only'),
    ...(kind === 'whole' ? { scope: 'The entire synthetic fixture component' } :
      kind === 'part' ? { parts: ['fixture/source.mjs', 'fixture/data.json'] } :
      { mechanism: 'The synthetic transformation described by the fixture source' }),
  };
}
function reuse() {
  return Object.fromEntries(['whole', 'part', 'principle'].map(kind => [kind, {
    status: 'found', search_evidence: evidence(), candidates: [candidate(kind, `${kind}-fixture`)],
  }]));
}
function research() {
  return {
    lanes: ['discovery', 'failures', 'cutting-edge', 'domain-a', 'domain-b', 'industry-floor'].map((id, i) => ({
      id, mandate: 'Disposable fixture research surface with no actual external claim.',
      strategy: 'Read the existing synthetic fixture only.',
      findings: Array.from({ length: 3 }, (_, j) => ({
        id: `f${3 * i + j}`, fact: `Synthetic observation ${3 * i + j}; no external source truth is asserted.`,
        source: `https://example.invalid/fixture/${3 * i + j}`, status: 'research paper',
      })),
    })),
    reuse: reuse(),
  };
}
function plan() {
  return {
    document: 'fixture:plan-document',
    sections: Array.from({ length: 4 }, (_, i) => ({ title: `Fixture section ${i}`, claims: [{ text: 'A synthetic fact from the fixture research.', cites: ['f0'] }] })),
    what_they_all_get_wrong: Array.from({ length: 3 }, () => ({ gap: 'A synthetic gap stated only for this fixture.', cites: ['f1'] })),
    reuse_decisions: [
      { part: 'Fixture component', disposition: 'taken', candidate_ids: ['whole-fixture'], cites: ['f2'], rationale: 'The fixture record already names this whole component.' },
      { part: 'Fixture adapter', disposition: 'adapted', candidate_ids: ['part-fixture'], cites: ['f3'], rationale: 'The fixture record identifies the two selected source files.' },
      { part: 'Fixture missing behavior', disposition: 'new', candidate_ids: ['principle-fixture'], cites: ['f4'], rationale: 'The fixture distinguishes the existing principle from a missing behavior.', why_existing_is_not_enough: 'The synthetic source does not implement the required fixture behavior.' },
    ],
  };
}

function harness(stage, definition = after, heldResearch = research()) {
  const selected = definition.steps.filter(step => step.id === stage || step.id.startsWith(`${stage}#`));
  const ids = new Set(selected.map(step => step.id));
  const edges = definition.edges.filter(edge => ids.has(edge.from) && ids.has(edge.to));
  const seeds = stage === 'plan' ? [
    { id: 'current_state#answer', kind: 'return', config: { value: { exists: [], missing: [] } } },
    { id: 'research#answer', kind: 'return', config: { value: heldResearch } },
    { id: 'per_system#answer', kind: 'return', config: { value: { systems: [] } } },
  ] : [];
  for (let index = 0; index < seeds.length; index++) edges.push({ from: seeds[index].id, to: seeds[index + 1]?.id ?? stage, kind: 'always' });
  edges.push({ from: `${stage}#answer`, to: 'fixture-next', kind: 'always' });
  return {
    id: `workflow:fixture-reuse-evidence-${stage}`, name: 'Disposable reuse contract fixture', kind: 'workflow', is_active: true, version: 1,
    steps: [...seeds, ...selected, { id: 'fixture-next', kind: 'ask', config: { name: 'anyone', input: { do: 'Fixture boundary reached.', submit: { type: 'object' } } } }],
    edges,
  };
}
async function walk(stage, answer, { definition = after, heldResearch = research(), correctedAnswer } = {}) {
  const graph = harness(stage, definition, heldResearch);
  return runWorkflow({ definitions: [graph], workflow_id: graph.id, input: {}, answers: {
    [stage]: answer, ...(correctedAnswer === undefined ? {} : { [`${stage}#again`]: correctedAnswer }),
  }, partition: 'disposable-reuse-evidence-fixture' });
}
const reached = result => result.status === 'paused' && result.waiting?.length === 1 && result.waiting[0].step_id === 'fixture-next';
async function refuses(stage, answer, options) {
  const result = await walk(stage, answer, options);
  assert.equal(reached(result), false, JSON.stringify(result));
  assert.ok(result.status === 'failed' || result.waiting?.some(item => item.step_id === `${stage}#again`), JSON.stringify(result));
}

test('the correction applies once to its observed original and replays unchanged', () => {
  assert.equal(hash(before), fixture.definition_sha256);
  assert.equal(correctedDefinition(before, record).changed, true);
  assert.equal(correctedDefinition(after, record).changed, false);
  assert.deepEqual(correctedDefinition(after, record).definition, after);
  assert.equal(record.steps.length, 12);
});

test('every unowned step, every edge, existing guards, audit and keeper remain unchanged', () => {
  const changedIds = new Set(record.steps.map(step => step.step));
  assert.equal(before.steps.length, after.steps.length);
  assert.deepEqual(before.edges, after.edges);
  for (const step of before.steps) if (!changedIds.has(step.id)) assert.deepEqual(find(after, step.id), step, step.id);
  for (const subject of ['research', 'research#again', 'plan', 'plan#again']) {
    const oldAsk = find(before, subject), newAsk = find(after, subject);
    assert.deepEqual(newAsk.config.input.submit, newAsk.config.context.submit);
    assert.deepEqual(newAsk.config.context.checks.slice(0, oldAsk.config.context.checks.length), oldAsk.config.context.checks);
    assert.deepEqual(newAsk.config.input.checks.slice(0, oldAsk.config.input.checks.length), oldAsk.config.input.checks);
    for (const [suffix, property] of [['#checks', 'held'], ['#wrong', 'problems']]) {
      const oldValues = find(before, subject + suffix).config.value[property];
      assert.deepEqual(find(after, subject + suffix).config.value[property].slice(0, oldValues.length), oldValues);
    }
  }
});

test('all new executable check bindings come from the unchanged existing compiler', () => {
  for (const subject of ['research', 'research#again', 'plan', 'plan#again']) {
    const start = find(before, subject).config.context.checks.length;
    const compiled = checkSteps(subject, find(after, subject).config.context.checks);
    assert.deepEqual(find(after, `${subject}#checks`).config.value.held.slice(start), compiled.steps.find(step => step.id === `${subject}#checks`).config.value.held.slice(start));
    assert.deepEqual(find(after, `${subject}#wrong`).config.value.problems.slice(start), compiled.steps.find(step => step.id === `${subject}#wrong`).config.value.problems.slice(start));
    assert.equal(compiled.uses.length, 0);
  }
});

test('a concurrent change to any selected step is refused without altering the input', () => {
  for (const part of record.steps) {
    const changed = clone(before);
    find(changed, part.step).concurrent_fixture_change = true;
    const old = clone(changed);
    assert.throws(() => correctedDefinition(changed, record), /step_changed/);
    assert.deepEqual(changed, old);
  }
});

test('a newer unrelated step survives the focused correction', () => {
  const newer = clone(before);
  find(newer, 'scope').config.context.unrelated_fixture_fact = 'Retained current owner change';
  const result = correctedDefinition(newer, record);
  assert.equal(result.changed, true);
  assert.deepEqual(find(result.definition, 'scope'), find(newer, 'scope'));
});

test('both original and correction asks enforce the new schemas', () => {
  for (const suffix of ['', '#again']) {
    assert.deepEqual(validate(`research${suffix}`, research()), []);
    assert.deepEqual(validate(`plan${suffix}`, plan()), []);
    const legacyResearch = research(); delete legacyResearch.reuse;
    const legacyPlan = plan(); delete legacyPlan.reuse_decisions;
    assert.ok(validate(`research${suffix}`, legacyResearch).length > 0);
    assert.ok(validate(`plan${suffix}`, legacyPlan).length > 0);
  }
});

for (const kind of ['whole', 'part', 'principle']) {
  test(`${kind} reuse requires the class record and its source evidence`, () => {
    const answer = research(); delete answer.reuse[kind];
    assert.ok(validate('research', answer).length > 0);
    const empty = research(); empty.reuse[kind].search_evidence = [];
    assert.ok(validate('research', empty).length > 0);
    const none = research(); none.reuse[kind] = { status: 'none-found', search_evidence: evidence(), reason: 'The retained fixture search found no candidate in this class.' };
    assert.deepEqual(validate('research', none), []);
    none.reuse[kind].candidates = [];
    assert.ok(validate('research', none).length > 0, 'none-found cannot also carry a competing found payload');
  });
}

for (const field of ['source', 'licence', 'version', 'invocation']) {
  test(`${field} requires evidence or a complete explicit unresolved state`, () => {
    const omitted = research(); delete omitted.reuse.whole.candidates[0][field];
    assert.ok(validate('research', omitted).length > 0);
    const unsupported = research(); unsupported.reuse.whole.candidates[0][field] = { status: 'recorded', value: 'Fixture value without supporting evidence' };
    assert.ok(validate('research', unsupported).length > 0);
    const unresolvedAnswer = research(); unresolvedAnswer.reuse.whole.candidates[0][field] = unknown();
    assert.deepEqual(validate('research', unresolvedAnswer), []);
    delete unresolvedAnswer.reuse.whole.candidates[0][field].next_action;
    assert.ok(validate('research', unresolvedAnswer).length > 0);
  });
}

test('part reuse names actual selected pieces and principle reuse names its mechanism', () => {
  const missingParts = research(); delete missingParts.reuse.part.candidates[0].parts;
  assert.ok(validate('research', missingParts).length > 0);
  const emptyParts = research(); emptyParts.reuse.part.candidates[0].parts = [];
  assert.ok(validate('research', emptyParts).length > 0);
  const missingMechanism = research(); delete missingMechanism.reuse.principle.candidates[0].mechanism;
  assert.ok(validate('research', missingMechanism).length > 0);
});

test('whitespace and Unicode format-only text cannot stand in for evidence or identifiers', () => {
  for (const blank of ['', ' \t\n\r', '\u200b\u2060\ufeff']) {
    const bad = research(); bad.reuse.whole.candidates[0].source.evidence[0].detail = blank;
    assert.ok(validate('research', bad).length > 0);
    const badId = research(); badId.reuse.whole.candidates[0].id = blank;
    assert.ok(validate('research', badId).length > 0);
    const badReason = plan(); badReason.reuse_decisions[2].why_existing_is_not_enough = blank;
    assert.ok(validate('plan', badReason).length > 0);
  }
});

test('unknown evidence is admitted honestly without synthesizing a licence, invocation or completed facet receipt', () => {
  const answer = research();
  for (const kind of ['whole', 'part', 'principle']) {
    for (const field of ['source', 'licence', 'version', 'invocation']) answer.reuse[kind].candidates[0][field] = unknown();
  }
  assert.deepEqual(validate('research', answer), []);
  const noCandidates = research();
  for (const kind of ['whole', 'part', 'principle']) noCandidates.reuse[kind] = unknown();
  assert.deepEqual(validate('research', noCandidates), []);
  assert.equal(JSON.stringify(record).includes('completed_facet'), false);
  assert.deepEqual(find(after, 'audit'), find(before, 'audit'));
});

test('taken and adapted decisions name candidates while new decisions state why existing candidates are insufficient', () => {
  for (const at of [0, 1]) {
    const bad = plan(); bad.reuse_decisions[at].candidate_ids = [];
    assert.ok(validate('plan', bad).length > 0);
  }
  const missing = plan(); delete missing.reuse_decisions[2].why_existing_is_not_enough;
  assert.ok(validate('plan', missing).length > 0);
  const noRationale = plan(); delete noRationale.reuse_decisions[0].rationale;
  assert.ok(validate('plan', noRationale).length > 0);
  const unresolvedPlan = plan(); unresolvedPlan.reuse_decisions = [{
    part: 'Fixture uncertain part', disposition: 'unresolved', rationale: 'The fixture source does not decide this yet.', candidate_ids: [], cites: ['f0'],
    missing: 'An observed compatibility result', next_action: 'Read the existing owner result before choosing.',
  }];
  assert.deepEqual(validate('plan', unresolvedPlan), []);
});

test('the old compiled graph admits omitted reuse metadata and the corrected graph holds it', async () => {
  const answer = research(); delete answer.reuse;
  assert.equal(reached(await walk('research', answer, { definition: before })), true);
  await refuses('research', answer);
  const oldPlan = plan(); delete oldPlan.reuse_decisions;
  assert.equal(reached(await walk('plan', oldPlan, { definition: before })), true);
  await refuses('plan', oldPlan);
});

test('the actual compiled graph accepts complete evidence records and the correction round', async () => {
  assert.equal(reached(await walk('research', research())), true);
  assert.equal(reached(await walk('plan', plan())), true);
  const repeatedFinding = research(); repeatedFinding.lanes[0].findings[0].id = 'f3';
  assert.equal(reached(await walk('research', repeatedFinding, { correctedAnswer: research() })), true);
  const unknownCandidate = plan(); unknownCandidate.reuse_decisions[0].candidate_ids = ['not-admitted'];
  assert.equal(reached(await walk('plan', unknownCandidate, { correctedAnswer: plan() })), true);
});

test('all three explicit unresolved class results remain executable without an invented candidate', async () => {
  const answer = research();
  for (const kind of ['whole', 'part', 'principle']) answer.reuse[kind] = unknown();
  assert.deepEqual(validate('research', answer), []);
  assert.equal(reached(await walk('research', answer)), true);
  const unresolvedPlan = plan(); unresolvedPlan.reuse_decisions = [{
    part: 'Fixture uncertain part', disposition: 'unresolved', candidate_ids: [], cites: ['f0'], rationale: 'The current evidence leaves the fixture decision unresolved.',
    missing: 'A compatible candidate result', next_action: 'Read the already-owned source and result.',
  }];
  assert.equal(reached(await walk('plan', unresolvedPlan, { heldResearch: answer })), true);
});

test('evidenced no-candidate results permit a factual new-build rationale without a fabricated candidate', async () => {
  const answer = research();
  for (const kind of ['whole', 'part', 'principle']) answer.reuse[kind] = {
    status: 'none-found', search_evidence: evidence(), reason: 'The retained disposable search record contains no candidate for this fixture class.',
  };
  assert.deepEqual(validate('research', answer), []);
  assert.equal(reached(await walk('research', answer)), true);
  const built = plan(); built.reuse_decisions = [{
    part: 'Fixture absent behavior', disposition: 'new', candidate_ids: [], cites: ['f0'],
    rationale: 'The retained fixture search result contains no reusable candidate.',
    why_existing_is_not_enough: 'The admitted fixture observation and recorded searches identify the absent behavior.',
  }];
  assert.deepEqual(validate('plan', built), []);
  assert.equal(reached(await walk('plan', built, { heldResearch: answer })), true);
});

test('malformed or conflicting evidence states are refused without a hardcoded licence catalogue', () => {
  for (const bad of [null, [], 3, 'recorded', {}, { status: 'imagined', value: 'Unsupported state' }, { ...unknown(), value: 'A smuggled recorded value' }]) {
    const answer = research(); answer.reuse.whole.candidates[0].licence = bad;
    assert.ok(validate('research', answer).length > 0, JSON.stringify(bad));
  }
  const future = research();
  future.reuse.whole.candidates[0].licence = recorded('Newly documented fixture terms; no catalogue branch is required');
  future.reuse.whole.candidates[0].version = recorded('A future fixture revision named by its source');
  assert.deepEqual(validate('research', future), []);
});

test('compiled required-field checks hold a missing class or candidate licence even with a supplied answer', async () => {
  const missingClass = research(); delete missingClass.reuse.part;
  await refuses('research', missingClass);
  const missingLicence = research(); delete missingLicence.reuse.whole.candidates[0].licence;
  await refuses('research', missingLicence);
});

for (const [name, mutate] of [
  ['a missing lane', answer => { answer.lanes.pop(); }],
  ['fewer than eighteen distinct findings', answer => { for (const lane of answer.lanes) for (const item of lane.findings) item.id = 'one-id'; }],
  ['fewer than twelve distinct sources', answer => { for (const lane of answer.lanes) for (const item of lane.findings) item.source = 'https://example.invalid/one'; }],
  ['advice presented as a finding', answer => { answer.lanes[0].findings[0].fact = 'We should adopt the synthetic source instead of describing a fact.'; }],
]) {
  test(`the retained original research guards still refuse ${name}`, async () => {
    const answer = research(); mutate(answer); await refuses('research', answer);
  });
}

test('original plan citation guards remain active', async () => {
  const answer = plan(); answer.sections[0].claims[0].cites = ['not-admitted'];
  await refuses('plan', answer);
});

test('new plan references cannot cite an absent candidate or unadmitted rationale source', async () => {
  const missingCandidate = plan(); missingCandidate.reuse_decisions[0].candidate_ids = ['not-found'];
  await refuses('plan', missingCandidate);
  const missingSource = plan(); missingSource.reuse_decisions[0].cites = ['not-admitted'];
  await refuses('plan', missingSource);
  const empty = plan(); empty.reuse_decisions = [];
  await refuses('plan', empty);
});

test('a missing required record fails at the existing ask schema boundary before any correction answer is consumed', async () => {
  const answer = research(); delete answer.reuse;
  const result = await walk('research', answer, { correctedAnswer: answer });
  assert.equal(result.status, 'failed');
  assert.match(String(result.error_message), /answer\.reuse: is missing/);
});

test('both shape-valid plan attempts are refused when a candidate reference remains unadmitted', async () => {
  const answer = plan(); answer.reuse_decisions[0].candidate_ids = ['not-admitted'];
  const result = await walk('plan', answer, { correctedAnswer: answer });
  assert.equal(result.status, 'failed');
  assert.match(String(result.error_message), /Every candidate named by a plan decision/);
});

test('the actual existing engine also enforces nested recorded/unresolved contracts and nonblank evidence', async () => {
  for (const mutate of [
    answer => { answer.reuse.whole.candidates[0].licence = { status: 'recorded', value: 'Unsupported fixture licence claim' }; },
    answer => { answer.reuse.part.candidates[0].parts = []; },
    answer => { answer.reuse.principle.candidates[0].invocation = { status: 'unresolved', missing: 'A fixture gap' }; },
    answer => { answer.reuse.whole.candidates[0].source.evidence[0].detail = '\u200b\u2060'; },
  ]) {
    const answer = research(); mutate(answer);
    const result = await walk('research', answer);
    assert.equal(result.status, 'failed');
    assert.match(String(result.error_message), /does not fit what it asks for/);
  }
});
