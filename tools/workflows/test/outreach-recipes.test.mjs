// tools/workflows: the three outreach workflows (job posts, local businesses by zip code, a LinkedIn content system), read
// from their workflow rows: each is shipped, valid and names no tool nothing offers; they join the existing tools; the
// call step reuses the one conversation exchange; no person, company, place or address is named; and the candidate rule
// rows they read are requests the Workshop rule owner runs. Nothing here sends anything.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { CHECK_VOCABULARY, HOST_TOOLS, recipeProblems, recipeToolGaps, recipeToolIds } from '../read-data/recipe-problems.mjs';
import { workshopRows } from '../read-data/workshop-tool-ids.mjs';
import { awaitingRepair } from './awaiting-repair.mjs';
import { publicRecipes } from '../read-data/public-recipes.mjs';
import { askedSteps } from '../read-data/asked-steps.mjs';

const tools = new URL('tools/', new URL('../../../package.json', import.meta.url)).pathname;
const json = path => JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
// Every recipe file; a step's words are its asked step's (read-data/asked-steps.mjs).
const recipes = new Map(publicRecipes().map(payload => [payload.id, payload]));
const rows = workshopRows(tools);
const known = new Set(rows.map(({ payload }) => payload.id));
const folderOf = new Map(rows.map(({ folder, payload }) => [payload.id, folder]));
const hostRows = json('../host-tools.json').tools;
const OUTREACH = ['workflow:reach-companies-with-a-long-open-job-post', 'workflow:reach-local-businesses-by-zip-code', 'workflow:run-a-linkedin-content-system'];
const stepsOf = id => askedSteps(recipes.get(id));
const stepOf = (recipe, id) => stepsOf(recipe).find(step => step.id === id);

test('each outreach recipe is shipped, valid and names no tool that nothing offers', { skip: awaitingRepair(OUTREACH) }, () => {
  for (const id of OUTREACH) {
    const recipe = recipes.get(id);
    assert.ok(recipe, `${id} is a recipe file`);
    assert.deepEqual(recipeProblems(recipe), [], id);
    assert.deepEqual(recipeToolGaps(recipe, { known }), [], id);
  }
});

test('the recipes join the existing tools instead of building their own', () => {
  const folders = new Set(OUTREACH.flatMap(id => recipeToolIds(recipes.get(id))).map(tool => folderOf.get(tool)).filter(Boolean));
  for (const folder of ['formula-engine', 'research-a-creator-or-topic', 'how-someone-does-their-thing', 'send-messages', 'customer-follow-up', 'traffic-attribution', 'judge-words', 'funnels-and-offers', 'run-experiments', 'social-posts']) {
    assert.ok(folders.has(folder), `a recipe step uses a tool of tools/${folder}`);
  }
});

test('the call step uses the one conversation exchange that exists outside this repository, found by its job', () => {
  const call = stepOf('workflow:reach-local-businesses-by-zip-code', 'call');
  const read = stepOf('workflow:reach-local-businesses-by-zip-code', 'call-outcomes');
  for (const [step, operation] of [[call, 'start_exchange'], [read, 'read_exchange']]) {
    const [tool] = recipeToolIds({ steps: [step] });
    const host = hostRows.find(row => row.tool === tool);
    assert.ok(HOST_TOOLS.has(tool) && host, `${tool} is a host tool`);
    assert.deepEqual([host.service, host.operation], ['agentphone', operation]);
    assert.ok(host.job && !known.has(tool), `${tool} has a job and no Workshop row builds a second one`);
  }
  assert.ok(call.do.includes(hostRows.find(row => row.tool === 'tool:start-an-exchange').job), 'the step names the tool by its job');
  assert.ok(!rows.some(({ payload }) => /\bexchange\b/i.test(payload.job ?? '') && /phone|call/i.test(payload.job ?? '')), 'no Workshop row places a phone call');
});

test('the differs-from check kind is a DATA row of the vocabulary', () => {
  const row = CHECK_VOCABULARY.kinds.find(kind => kind.kind === 'differs-from');
  assert.deepEqual(row.fields.map(field => [field.field, field.shape, field.required]), [['path', 'path', true], ['of', 'path', true]]);
});

test('the recipes name no person, company, place or address of their own', () => {
  const text = JSON.stringify(OUTREACH.map(id => recipes.get(id)));
  assert.doesNotMatch(text, /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[a-z]{2,}/, 'no email address');
  assert.doesNotMatch(text, /\b\d{5}\b/, 'no zip code');
});

test('the candidate rule rows are requests the Workshop rule owner runs: every rule holds or not on a made-up candidate, and none is a second rule language', async () => {
  const { initSync, classifyRecord: classifyByRules } = await import('../../formula-engine/built-stored-bytes/formula-engine/formula_engine.js');
  initSync({ module: (await import('node:fs')).readFileSync(new URL('../../formula-engine/built-stored-bytes/formula-engine/formula_engine_bg.wasm', import.meta.url)) });
  const rows = json('../read-data/candidate-rules.json').records;
  const now = Date.parse('2026-11-02T00:00:00Z');
  const candidates = {
    'open-job-posts': { employees: 40, posted_at: '2026-09-20T00:00:00Z' },
    'local-businesses-by-place': { slow_quote_reviews: 3, recent_reviews: 2, recent_review_share: 0.5 },
    'vendors-by-verifiable-proof': { proof: { named_customers: 6, review_count: 120, review_rating: 4.2, uptime_percent: null, price_published: 1, security_attestations: 0, last_release_at: null } },
  };
  const fired = Object.fromEntries(rows.map(row => {
    const record = candidates[row.id];
    const kept = row.keep.every(rule => classifyByRules({ facts: row.facts, rules: [rule], record, now_ms: now }).result !== null);
    return [row.id, { kept, signals: row.signals.filter(signal => classifyByRules({ facts: row.facts, rules: [signal.rule], record, now_ms: now }).result?.key === signal.rule.key).map(signal => signal.rule.key) }];
  }));
  assert.deepEqual(fired, {
    'open-job-posts': { kept: true, signals: ['open-a-month', 'open-three-weeks'] },
    'local-businesses-by-place': { kept: true, signals: ['slow-quotes', 'review-spike'] },
    'vendors-by-verifiable-proof': { kept: true, signals: ['named-customers', 'many-reviews', 'price-on-the-page'] },
  });
});
