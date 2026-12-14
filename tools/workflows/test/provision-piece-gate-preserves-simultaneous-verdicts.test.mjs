// The new-pursuit provisioner's actual observed gate steps, corrected through the existing guarded data owner.
// PostgreSQL is isolated by the existing test fixture. This test never connects to an owner's production database.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, before, after } from 'node:test';
import { startThrowaway } from '../../merge-changes-from-branches/test/database.ts';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const name = 'provision-piece-gate-preserves-simultaneous-verdicts';
const fixture = JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const rule = JSON.parse(readFileSync(new URL(`../corrections/${name}.json`, import.meta.url), 'utf8'));
const fixed = correctedDefinition(fixture.definition, rule);
const step = (definition, id) => definition.steps.find(s => s.id === id);
const oldSql = step(fixture.definition, 'piece-gate-tables').config.input.sql;
const newSql = step(fixed.definition, 'piece-gate-tables').config.input.sql;
const releaseSql = step(fixture.definition, 'piece-gate').config.input.sql;
const databases = ['gate_provision_fresh', 'gate_provision_legacy', 'gate_provision_unrecognized'];
let db;
before(async () => { db = await startThrowaway(databases); });
after(async () => { await db?.stop(); });
const sql = (database, query, params = []) => db.plain(database, query, params);
const primaryKey = async database => (await sql(database, `SELECT array_agg(a.attname::text ORDER BY k.ord) AS columns
  FROM pg_constraint c
  CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY k(attnum,ord)
  JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum
  WHERE c.conrelid='public.piece_check_verdicts'::regclass AND c.contype='p'`))[0].columns;
const functionDefinition = async (database, signature) => (await sql(database,
  'SELECT pg_get_functiondef($1::regprocedure) AS definition', [signature]))[0].definition;
const observedState = async database => ({
  verdicts: await sql(database, 'SELECT to_jsonb(v) AS row FROM piece_check_verdicts v ORDER BY file_identity,check_id,at,passed'),
  results: await sql(database, 'SELECT to_jsonb(r) AS row FROM piece_results r ORDER BY piece_id,pulled_at'),
  snapshot: await sql(database, "SELECT piece_required_check_snapshot('Video','fixture-check') AS value"),
  constraints: await sql(database, `SELECT conname,convalidated,pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conrelid='public.piece_gate_decisions'::regclass ORDER BY conname`),
});

test('only the exact reviewed tables step changes and exact replay is unchanged', () => {
  assert.equal(fixture.recipe, rule.recipe);
  assert.equal(fixture.observed_definition_md5, rule.observed_definition_md5);
  assert.equal(rule.steps.length, 1);
  assert.equal(rule.steps[0].step, 'piece-gate-tables');
  assert.equal(hash(step(fixture.definition, 'piece-gate-tables')), rule.steps[0].original_step_sha256);
  assert.equal(hash(step(fixed.definition, 'piece-gate-tables')), rule.steps[0].corrected_step_sha256);
  assert.equal(fixed.changed, true);
  assert.equal(correctedDefinition(fixed.definition, rule).changed, false);
  assert.deepEqual(fixed.definition.steps.filter(s => s.id !== 'piece-gate-tables'), fixture.definition.steps.filter(s => s.id !== 'piece-gate-tables'));
  assert.deepEqual(fixed.definition.edges, fixture.definition.edges);
});

test('a newer selected step refuses instead of being overwritten', () => {
  const newer = structuredClone(fixture.definition);
  step(newer, 'piece-gate-tables').config.input.sql += '\n-- a newer reviewed change';
  assert.throws(() => correctedDefinition(newer, rule), /step_changed/);
});

test('an unrelated current correction is preserved while the selected step advances', () => {
  const newer = structuredClone(fixture.definition);
  step(newer, 'untouched-fixture').config.value = { status: 'Withdrawn', remains: 'the newer owner value' };
  newer.owner_metadata = { current: true };
  const result = correctedDefinition(newer, rule);
  assert.deepEqual(step(result.definition, 'untouched-fixture'), step(newer, 'untouched-fixture'));
  assert.deepEqual(result.definition.owner_metadata, newer.owner_metadata);
});

test('a fresh pursuit gets the four-column verdict key and all existing support tables', async () => {
  await sql(databases[0], newSql);
  await sql(databases[0], releaseSql);
  assert.deepEqual(await primaryKey(databases[0]), ['file_identity', 'check_id', 'at', 'passed']);
  const tables = await sql(databases[0], `SELECT relname FROM pg_class WHERE relnamespace='public'::regnamespace
    AND relname=ANY($1::text[]) ORDER BY relname`, [['piece_check_verdicts', 'piece_required_checks', 'piece_gate_decisions', 'piece_results', 'piece_verdicts', 'channel_verdict_thresholds']]);
  assert.equal(tables.length, 6);
  const constraints = (await observedState(databases[0])).constraints;
  for (const name of ['piece_gate_decisions_valid_pass', 'piece_gate_decisions_not_future']) {
    assert.ok(constraints.some(c => c.conname === name && c.convalidated));
  }
});

test('a recognized existing pursuit migrates without changing verdicts, snapshots, results or PR116 constraints', async () => {
  const database = databases[1];
  await sql(database, oldSql);
  await sql(database, releaseSql);
  await sql(database, "INSERT INTO piece_required_checks(kind,check_id,threshold,since) VALUES('Video','fixture-check','{\"max\":0}',now()-interval '2 hour')");
  await sql(database, `INSERT INTO piece_check_verdicts(piece,file_identity,check_id,passed,reviewer,maker,reason,evidence,run,at)
    VALUES('fixture:piece','fixture:file','fixture-check',true,'fixture:reviewer','fixture:maker','original pass','{"scope":"synthetic"}','fixture:run',now()-interval '1 hour'),
          ('fixture:piece','fixture:file','fixture-check',false,'fixture:reviewer','fixture:maker','original fail','{"scope":"synthetic"}','fixture:run',now()-interval '30 minutes')`);
  await sql(database, "INSERT INTO piece_results(piece_id,channel,metrics) VALUES('fixture:piece','fixture:channel','{\"views\":3}')");
  const before = await observedState(database);
  const beforeGate = await functionDefinition(database, 'public.piece_gate_misses(text,text,text[])');
  const beforeRelease = await functionDefinition(database, 'public.piece_may_go_out(text)');
  assert.deepEqual(await primaryKey(database), ['file_identity', 'check_id', 'at']);
  await sql(database, newSql);
  assert.deepEqual(await primaryKey(database), ['file_identity', 'check_id', 'at', 'passed']);
  assert.deepEqual(await observedState(database), before);
  assert.equal(await functionDefinition(database, 'public.piece_gate_misses(text,text,text[])'),
    beforeGate.replace('ORDER BY v.check_id, v.at DESC', 'ORDER BY v.check_id, v.at DESC, v.passed ASC'));
  assert.equal(await functionDefinition(database, 'public.piece_may_go_out(text)'), beforeRelease);
});

test('replaying the provisioner after migration is state preserving', async () => {
  const database = databases[1], before = await observedState(database);
  const gate = await functionDefinition(database, 'public.piece_gate_misses(text,text,text[])');
  await sql(database, newSql);
  assert.deepEqual(await observedState(database), before);
  assert.equal(await functionDefinition(database, 'public.piece_gate_misses(text,text,text[])'), gate);
});

test('an unrecognized verdict key refuses the whole provisioning statement without rewriting it', async () => {
  const database = databases[2];
  await sql(database, oldSql);
  await sql(database, `ALTER TABLE piece_check_verdicts DROP CONSTRAINT piece_check_verdicts_pkey,
    ADD CONSTRAINT piece_check_verdicts_pkey PRIMARY KEY(file_identity,check_id,at,run)`);
  const before = await observedState(database);
  const gate = await functionDefinition(database, 'public.piece_gate_misses(text,text,text[])');
  await assert.rejects(sql(database, newSql), /unexpected piece_check_verdicts primary key/);
  assert.deepEqual(await primaryKey(database), ['file_identity', 'check_id', 'at', 'run']);
  assert.deepEqual(await observedState(database), before);
  assert.equal(await functionDefinition(database, 'public.piece_gate_misses(text,text,text[])'), gate);
});

test('the provisioned PR116 constraints still reject contradictory, self-reviewed and future decisions', async () => {
  const database = databases[0];
  const cases = [
    { passed: true, misses: ['not clear'], reviewer: 'fixture:reviewer', maker: 'fixture:maker', seconds: -1 },
    { passed: true, misses: [], reviewer: 'fixture:maker', maker: 'fixture:maker', seconds: -1 },
    { passed: true, misses: [], reviewer: 'fixture:maker', maker: 'other:maker,fixture:maker', seconds: -1 },
    { passed: false, misses: ['fixture'], reviewer: null, maker: null, seconds: 3600 },
  ];
  for (const [n, c] of cases.entries()) {
    await assert.rejects(sql(database, `INSERT INTO piece_gate_decisions(run,piece,file_identity,kind,passed,misses,reviewer,maker,at)
      VALUES($1,'fixture:piece',$2,'Video',$3,$4::jsonb,$5,$6,now()+$7::integer*interval '1 second')`,
      [`fixture:run:${n}`, `fixture:file:${n}`, c.passed, JSON.stringify(c.misses), c.reviewer, c.maker, c.seconds]),
      error => error.code === '23514');
  }
  assert.equal((await sql(database, 'SELECT count(*)::integer AS n FROM piece_gate_decisions'))[0].n, 0);
});
