import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { ALL_VERSION_RUNS_SQL, CHECKS_SQL, VERSION_SQL, passChecker, runsOfPieceSql, stagesOf, startPlayer } from '../do-work/play-an-edit.mjs';

// All client, team, run and key identities below are disposable test fixtures, not production memberships.
const binding = { client: 'fixture-client-a', database: 'client_a', team: 'fixture-team-a' };
const piece = 'subject-fixture', thing = `project_folder:${piece}`, stable = `thing:fixture:piece:${piece}`;
const head = `1f:${'a'.repeat(64)}`;
const named = '11-22-workflow_named', owned = '12-22-workflow_owned';
const foreign = '13-22-workflow_FOREIGN', unknown = '14-22-workflow_UNKNOWN', words = '15-22-workflow_WORDS';
const prefix = id => `record:calendar-task:step-wf-${id}:`;

async function fixture(t, { legacy = false, ownerRunIds = [named] } = {}) {
  const db = new PGlite(); t.after(() => db.close());
  await db.exec(`
    create table wf_runs(run_id text primary key, workflow text, status text, waiting jsonb, started_at timestamptz, updated_at timestamptz, request text${legacy ? '' : ', piece text, input_database text'});
    create table idea_resolutions(piece text, run text);
    create table piece_gate_decisions(piece text, run text);
    create table packaging_candidates(piece text, run text);
    create table workflow_recipes(recipe text primary key, definition jsonb);
    create table answers_by_closure(run text, step text, at timestamptz);
    create table calendar_tasks(id text primary key, title text, plain_title text, plain_detail text, parent_id jsonb, status text,
      waiting_on text, made_at timestamptz, changed_at timestamptz, evidence text, assignees jsonb, taken_by text);
    create table task_changes(id serial primary key, task_id text, at timestamptz, kind text, status text, title text);
    create table task_statuses(name text, mark text, tone text, counts_as_done boolean, closed boolean, place integer);
    create table task_shows(task_id text, ref text, label text, made_at timestamptz);
    create table task_facts(id serial primary key, task_id text, kind text, said text, number numeric, of_number numeric, at timestamptz);
    create table task_fact_kinds(name text, label text, place integer, tone text);
    insert into task_statuses values ('In progress','doing',null,false,false,1),('Done','done',null,true,true,2),('Waiting','wait',null,false,false,3);
  `);
  for (const [id, database, name] of [[named, '', 'Explicit owner run'], [owned, 'client_a', 'Original content work'],
    [foreign, 'client_b', 'FOREIGN PRIVATE WORK'], [unknown, '', 'UNKNOWN PRIVATE WORK'], [words, null, 'WORDS PRIVATE WORK']]) {
    const workflow = `workflow:${id}`;
    const values = [id, workflow, 'paused', '[]', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', `${stable} ${thing}`];
    if (!legacy) values.push(id === words ? null : stable, database);
    await db.query(`insert into wf_runs values(${values.map((_, i) => `$${i + 1}`).join(',')})`, values);
    await db.query('insert into workflow_recipes values($1,$2)', [workflow, JSON.stringify({ steps: [{ id: name, type: 'ask' }] })]);
    await db.query('insert into answers_by_closure values($1,$2,$3)', [id, name, '2026-01-02T00:00:00Z']);
    await db.query('insert into calendar_tasks values($1,$2,$2,null,null,$3,null,$4,$4,$5,$6,$7)',
      [prefix(id) + 'work', name, 'In progress', '2026-01-02T00:00:00Z', name + ' evidence', JSON.stringify(['actor:' + id]), 'actor:' + id]);
    await db.query('insert into task_changes(task_id,at,kind,status) values($1,$2,$3,$4)', [prefix(id) + 'work','2026-01-02T00:00:00Z','take','In progress']);
    await db.query('insert into task_shows values($1,$2,$3,$4)', [prefix(id) + 'work','https://fixture.test/' + id,name,'2026-01-02T00:00:00Z']);
    await db.query('insert into task_facts(task_id,kind,said,at) values($1,$2,$3,$4)', [prefix(id) + 'work','next',name,'2026-01-02T00:00:00Z']);
  }
  // These shared-store records have a matching piece label but no client ownership. Strict discovery must ignore them.
  await db.query('insert into packaging_candidates values($1,$2)', [stable, foreign]);
  const calls = [], answers = [];
  const ask = async (database, sql, params) => {
    calls.push({ database, sql, params });
    if (database === 'client_a') {
      if (sql === VERSION_SQL) return params[0] === thing && params[1] === head ? [{ id: head, piece_id: stable, note: {}, made_at: '2026-01-01T00:00:00Z' }] : [];
      if (sql === ALL_VERSION_RUNS_SQL) return ownerRunIds.map(r => ({ r }));
      if (sql === CHECKS_SQL) return [];
    }
    assert.equal(database, 'shared_runs');
    const rows = (await db.query(sql, params)).rows;
    answers.push({ sql, rows }); return rows;
  };
  return { db, calls, answers, ask,
    read: (clientAccess = binding) => stagesOf({ database: 'client_a', runsDatabase: 'shared_runs', piece, version: head, clientAccess }, ask) };
}

test('strict SQL scopes the original run, definitions and answers by the complete input database and piece pair', async t => {
  const f = await fixture(t);
  const data = (await f.db.query(runsOfPieceSql({ clientScoped: true }), [[named], stable, thing, 'client_a'])).rows[0].data;
  assert.deepEqual(data.runs.map(r => r.run_id).sort(), [named, owned].sort());
  assert.equal(JSON.stringify(data).includes('FOREIGN'), false);
  assert.equal(JSON.stringify(data).includes('UNKNOWN'), false);
  assert.equal(JSON.stringify(data).includes('WORDS'), false);
});

test('the actual progress projection admits an unreferenced typed original run and preserves its native task owner and evidence', async t => {
  const f = await fixture(t);
  const data = await f.read();
  const task = data.tasks.find(row => row.id === prefix(owned) + 'work');
  assert.ok(task, 'the original content run need not already have produced a version or render');
  assert.equal(task.status, 'In progress'); assert.equal(task.taken_by, 'actor:' + owned);
  assert.equal(task.evidence, 'Original content work evidence');
  for (const value of ['FOREIGN','UNKNOWN','WORDS']) {
    assert.equal(JSON.stringify(data).includes(value), false);
    assert.equal(JSON.stringify(f.answers).includes(value), false, 'foreign shared rows do not reach a later JavaScript filter');
  }
  const taskRead = f.calls.find(call => call.sql.includes('scoped_tasks'));
  assert.deepEqual([...taskRead.params[0]].sort(), [named, owned].sort());
});

test('an old schema has no inferred typed association but still permits explicit owner references', async t => {
  const f = await fixture(t, { legacy: true });
  const data = (await f.db.query(runsOfPieceSql({ clientScoped: true }), [[named], stable, thing, 'client_a'])).rows[0].data;
  assert.deepEqual(data.runs.map(r => r.run_id), [named]);
  const projected = await f.read();
  assert.ok(projected.tasks.some(row => row.id === prefix(named) + 'work'));
  assert.equal(projected.tasks.some(row => row.id === prefix(owned) + 'work'), false);
});

test('a complete recorded contradiction refuses even an explicit owner reference before shared data returns', async t => {
  const f = await fixture(t, { ownerRunIds: [named, foreign] });
  await f.db.query('update wf_runs set piece=$1,input_database=$2 where run_id=$3', ['thing:fixture:piece:other', 'client_a', named]);
  const data = await f.read();
  assert.ok(data.tasks.some(row => row.id === prefix(owned) + 'work'));
  assert.equal(data.tasks.some(row => [prefix(named) + 'work', prefix(foreign) + 'work'].includes(row.id)), false);
  assert.equal(JSON.stringify(f.answers).includes('FOREIGN'), false);
  assert.equal(JSON.stringify(f.answers).includes('Explicit owner run'), false);
  const taskRead = f.calls.find(call => call.sql.includes('scoped_tasks'));
  assert.deepEqual(taskRead.params[0], [owned]);
});

test('a running reader recognizes a newly recorded pair after an old schema gains columns', async t => {
  const f = await fixture(t, { legacy: true });
  await f.db.query('update wf_runs set request=$1 where run_id=$2', ['', owned]);
  for (const access of [binding, null]) {
    const before = await f.read(access);
    assert.equal(before.tasks.some(row => row.id === prefix(owned) + 'work'), false);
  }
  await f.db.exec("alter table wf_runs add column piece text not null default '', add column input_database text not null default ''");
  await f.db.query('update wf_runs set piece=$1,input_database=$2 where run_id=$3', [stable, 'client_a', owned]);
  for (const access of [binding, null]) {
    const after = await f.read(access);
    assert.ok(after.tasks.some(row => row.id === prefix(owned) + 'work'), 'no cached missing-column result can hide a subsequent real subject');
  }
});

test('signed HTTP progress uses the configured database and refuses the other team before any task read', async t => {
  const f = await fixture(t);
  const keys = generateKeyPairSync('ed25519'), origin = 'https://fixture.test';
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const bearer = team => {
    const text = `${b64({ alg: 'EdDSA', kid: 'fixture' })}.${b64({ sub: 'fixture-user', email: 'fixture@example.test', emailVerified: true,
      iss: origin, aud: origin, exp: Date.now() / 1000 + 120, team_ids: [team] })}`;
    return `Bearer ${text}.${sign(null, Buffer.from(text), keys.privateKey).toString('base64url')}`;
  };
  const passCheck = passChecker({ keys: origin + '/jwks', issuer: origin, audience: origin, teamClaim: 'team_ids' },
    async () => ({ keys: [{ ...keys.publicKey.export({ format: 'jwk' }), kid: 'fixture' }] }));
  const root = mkdtempSync(join(tmpdir(), 'typed-run-player-'));
  const edit = Buffer.from(JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
    spine: { segments: [{ id: 'clip', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] } }));
  let served;
  t.after(async () => {
    if (served) { served.server.closeAllConnections(); await new Promise(resolve => served.server.close(resolve)); }
    rmSync(root, { recursive: true, force: true });
  });
  served = await startPlayer({ database: 'client_a', runsDatabase: 'shared_runs', piece, cache: root, clientAccess: binding, passCheck }, {
    readHead: ({ database, piece: asked, ref }) => {
      assert.equal(database, 'client_a'); assert.equal(asked, piece);
      return { thing, ref, head, generation: 1, parent: null, parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(edit) };
    }, readSmall: () => edit, startStream: async () => ({ address: value => value, stop() {} }),
    previewSegments: async () => { const out = join(root, 'preview.mp4'); writeFileSync(out, 'fixture'); return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 7 }; },
    listen: () => ({ stop() {} }), ask: f.ask,
  });
  const url = `${served.url}stages.json?piece=${piece}&version=${head}&database=client_b&client=fixture-client-b`;
  const deniedAt = f.calls.length;
  const denied = await fetch(url, { headers: { Authorization: bearer('fixture-team-b') } });
  assert.equal(denied.status, 403); await denied.text(); assert.equal(f.calls.length, deniedAt);
  const allowed = await fetch(url, { headers: { Authorization: bearer('fixture-team-a') } });
  assert.equal(allowed.status, 200);
  const data = await allowed.json();
  assert.ok(data.tasks.some(row => row.id === prefix(owned) + 'work'));
  assert.equal(JSON.stringify(data).includes('FOREIGN'), false);
  assert.ok(f.calls.every(call => ['client_a','shared_runs'].includes(call.database)));
});
