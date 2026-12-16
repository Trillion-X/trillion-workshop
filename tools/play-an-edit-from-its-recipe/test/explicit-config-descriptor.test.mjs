import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Ajv from 'ajv';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { VERSION_SQL, answerOfError, clientAccessFor, grantsChecker, passChecker, startPlayer } from '../do-work/play-an-edit.mjs';
import { runFolderOfThisStep } from '../do-work/files-road.mjs';
import { prepared } from './prepared.mjs';

const descriptor = JSON.parse(readFileSync(new URL('../what-this-tool-does-and-how-to-run-it.json', import.meta.url)))
  .records.find(row => row.payload.id === 'tool:play-an-edit-from-its-recipe').payload;
const validate = new Ajv({ allErrors: true }).compile(descriptor.input_schema);
const moduleUrl = new URL('../do-work/play-an-edit.mjs', import.meta.url);
const source = readFileSync(moduleUrl, 'utf8');
const marker = 'if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {';
assert.ok(source.includes(marker), 'exercise the actual CLI entry block');
const cli = source.slice(source.indexOf(marker)).replaceAll('import.meta.url', JSON.stringify(moduleUrl.href));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const execute = new AsyncFunction('process', 'resolve', 'fileURLToPath', 'readFileSync', 'existsSync',
  'clientAccessFor', 'grantsChecker', 'passChecker', 'startPlayer', 'previewOfVersion', 'readLabel', 'refuse', 'join', 'writeFileSync', 'renameSync', 'rmSync', 'answerOfError', 'runFolderOfThisStep', cli);
const pair = generateKeyPairSync('ed25519');
const jwk = { ...pair.publicKey.export({ format: 'jwk' }), kid: 'fixture-key' };
const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = payload => {
  const body = `${b64({ alg: 'EdDSA', kid: 'fixture-key' })}.${b64(payload)}`;
  return `Bearer ${body}.${sign(null, Buffer.from(body), pair.privateKey).toString('base64url')}`;
};

async function launch(input, serve = false) {
  const output = [], started = [], checked = [], reads = [], handedReaders = [];
  let live = null;
  let exit = 0;
  class Exit extends Error {}
  const process = { argv: ['node', fileURLToPath(moduleUrl), ...Object.entries(input).flatMap(([key, value]) => [`--${key.replaceAll('_', '-')}`, String(value)])],
    stdout: { write: text => output.push(text) }, exit: code => { exit = code; throw new Exit(); } };
  try {
    await execute(process, resolve, fileURLToPath, readFileSync, existsSync, clientAccessFor, grantsChecker,
      options => { checked.push(options); return passChecker(options, async () => ({ keys: [jwk] })); },
      async (options, ...rest) => {
        started.push(options);
        handedReaders.push(rest.length);
        if (serve) {
          const version = `1f:${'a'.repeat(64)}`;
          const edit = JSON.stringify({ encode: { width: 1080, height: 1920, fps: '30/1' },
            spine: { segments: [{ id: 'one', kind: 'clip', source: 'fixture.mp4', in: 0, out: 1, frames: 30 }] } });
          live = await startPlayer(options, {
            readHead: ({ database, piece, ref }) => {
              assert.equal(database, input.database); assert.equal(piece, input.piece);
              return { thing: `project_folder:${piece}`, ref, head: version, generation: 1, parent: null,
                parentEditIdentity: null, files: {}, editIdentity: makeHashCodeHexFromBytes(Buffer.from(edit)) };
            },
            readSmall: () => Buffer.from(edit),
            startStream: async () => ({ address: value => value, stop() {} }),
            preparePreview: prepared(async () => { const out = join(options.cache, 'preview.mp4'); writeFileSync(out, '0123456789');
              return { out, segments: 1, segments_reused: 1, rendered: [], flat_reused: true, bytes: 10, mbps: 0.1 }; }),
            ask: async (database, sql, params) => {
              reads.push({ database, sql, params });
              if (sql === VERSION_SQL) return [{ id: version, note: {}, made_at: '2026-12-12T00:00:00Z' }];
              if (database === input.runs_database) return [{ data: { runs: [], definitions: [], answered: [], statuses: [] } }];
              return [];
            },
            listen: () => ({ stop() {} }),
          });
          return live;
        }
        return { url: 'http://127.0.0.1:1/', server: { close() {} }, state: {
        head: `1f:${'a'.repeat(64)}`, plan: { piece: options.piece, ref: options.ref, generation: 1, segments: [], seconds: 0, prepared: {}, local_only: [] },
        captionProxiesMade: 0, timing_ms: {},
      } }; },
      () => { throw new Error('This test never renders a preview'); }, piece => `play-an-edit-from-its-recipe:${piece}`,
      message => { throw new Error(message); }, join, writeFileSync, renameSync, rmSync, answerOfError,
      // These launches are no workflow run's step: wf hands them no WF_RUN.
      () => runFolderOfThisStep({}));
  } catch (error) { if (!(error instanceof Exit)) throw error; }
  return { output: output.map(JSON.parse), started, checked, reads, handedReaders, live, exit, async close() {
    if (!live) return;
    live.server.closeAllConnections();
    await new Promise(resolve => live.server.close(resolve));
  } };
}

test('an issuer change preserves the exact subjects, rejects unrelated identities and can roll back', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'review-grants-'));
  try {
    const file = join(folder, 'policy.json');
    const input = { piece: 'fixture', database: 'client_a', cache: folder, pass_grants: file };
    const grant = (issuer, subject) => ({ issuer, audience: issuer, keys: issuer + '/keys', subjects: [subject] });
    const a = grant('https://first.example', 'one'), b = grant('https://second.example', 'two');
    const check = async grants => {
      writeFileSync(file, JSON.stringify({ database: input.database, grants }));
      const run = await launch(input);
      assert.equal(run.exit, 0);
      return run.started[0].passCheck;
    };
    const first = { iss: a.issuer, aud: a.audience, sub: 'one', exp: Date.now()/1000 + 120, email: 'same@example.com', emailVerified: true };
    const second = { ...first, iss: b.issuer, aud: b.audience, sub: 'two' };
    const both = await check([a,b]);
    assert.equal((await both(token(first))).subject, 'one');
    assert.equal((await both(token(second))).subject, 'two');
    // A pass an issuer verifies for a subject it does not grant is signed in and refused (403); one no issuer verifies is not signed in.
    for (const ungranted of [{ ...first, sub: 'other' }, { ...first, sub: 'two' }, { ...second, sub: 'one' }]) {
      assert.equal((await both(token(ungranted))).granted, false);
    }
    for (const wrong of [{ ...first, aud: b.audience }, { ...first, exp: 1 }, { ...second, iss: 'https://other.example' }]) {
      assert.equal(await both(token(wrong)), null);
    }
    // A subject scoped to the pieces about one subject is admitted with that scope; an unscoped subject opens every piece.
    const scoped = await check([{ ...a, subjects: ['one', { subject: 'proof', pieces_whose_subject: 'thing:proof' }] }]);
    assert.equal((await scoped(token(first))).piecesWhoseSubject, undefined);
    assert.equal((await scoped(token({ ...first, sub: 'proof' }))).piecesWhoseSubject, 'thing:proof');
    assert.equal((await scoped(token({ ...first, sub: 'thing:proof' }))).granted, false, 'the scope names pieces, never a pass subject');
    for (const subjects of [[{ subject: 'proof' }], [{ subject: 'proof', pieces_whose_subject: '' }], [{ subject: 'proof', pieces_whose_subject: 'x', more: 1 }],
      ['one', { subject: 'one', pieces_whose_subject: 'thing:proof' }], [' one'], []]) {
      writeFileSync(file, JSON.stringify({ database: input.database, grants: [{ ...a, subjects }] }));
      assert.equal((await launch(input)).exit, 1, JSON.stringify(subjects));
    }
    assert.equal(await (await check([b]))(token(first)), null);
    assert.equal((await (await check([a]))(token(first))).subject, 'one');
    assert.equal((await launch({ ...input, database: 'other' })).exit, 1);
    assert.equal((await launch({ ...input, person_header: 'person' })).exit, 1);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('the published descriptor admits explicit progress and signed client options that the actual CLI forwards unchanged', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'review-explicit-config-'));
  let result;
  try {
    const access = join(folder, 'client-access.json');
    writeFileSync(access, JSON.stringify({ client: 'fixture-client', database: 'client_a', team: 'fixture-team' }));
    const input = { piece: 'fixture-piece', database: 'client_a', cache: join(folder, 'cache'),
      feedback_database: 'comments_owner', runs_database: 'workflow_owner', client_access: access,
      pass_keys: 'https://fixture.invalid/api/auth/jwks', pass_issuer: 'https://fixture.invalid', pass_audience: 'fixture-review' };
    assert.equal(validate(input), true, JSON.stringify(validate.errors));
    result = await launch(input, true);
    assert.equal(result.exit, 0);
    assert.equal(result.started.length, 1);
    const options = result.started[0];
    assert.equal(options.database, 'client_a');
    assert.equal(options.feedbackDatabase, 'comments_owner');
    assert.equal(options.runsDatabase, 'workflow_owner');
    assert.deepEqual(options.clientAccess, { client: 'fixture-client', database: 'client_a', team: 'fixture-team', team_claim: 'team_ids' });
    assert.deepEqual(result.checked, [{ keys: input.pass_keys, issuer: input.pass_issuer, audience: input.pass_audience, admit: null, teamClaim: 'team_ids' }]);
    const claims = { sub: 'fixture-user', email: 'reviewer@example.test', emailVerified: true, team_ids: ['fixture-team'],
      iss: input.pass_issuer, aud: input.pass_audience, exp: Date.now() / 1000 + 60 };
    assert.deepEqual((await options.passCheck(token(claims))).teams, ['fixture-team']);
    assert.equal(await options.passCheck(token({ ...claims, iss: 'https://another.invalid' })), null);
    assert.equal(await options.passCheck(token({ ...claims, aud: 'another-review' })), null);
    const response = await fetch(`${result.live.url}stages.json?piece=${input.piece}&version=1f:${'a'.repeat(64)}`, {
      headers: { Authorization: token(claims) },
    });
    assert.equal(response.status, 200);
    assert.ok((await response.json()).tasks.some(row => row.id === `piece:${input.piece}`));
    assert.ok(result.reads.some(read => read.database === 'workflow_owner'), 'the actual HTTP progress handler reads the explicit workflow owner');
    assert.ok(result.reads.some(read => read.database === 'comments_owner'), 'comments keep their separately declared owner');
  } finally { await result?.close(); rmSync(folder, { recursive: true, force: true }); }
});

test('a computer\'s face map is a start option, never the test readers, so a player started with --faces still listens for ref moves', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'player-faces-'));
  try {
    const map = join(folder, 'faces.json');
    writeFileSync(map, JSON.stringify({ '/Library/Fonts/Fixture.ttf': map }));
    const result = await launch({ piece: 'fixture-piece', database: 'client_a', cache: join(folder, 'cache'), faces: map });
    assert.equal(result.exit, 0);
    assert.deepEqual(result.started[0].faces, { '/Library/Fonts/Fixture.ttf': map });
    // Any second argument means "a test's readers" to startPlayer and turns its row listener off (Dec 15 2026, review-player.service).
    assert.deepEqual(result.handedReaders, [0]);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});

test('legacy inputs remain valid and neither progress ownership nor client membership is inferred from the comment database', async () => {
  const input = { piece: 'fixture-piece', database: 'client_a', cache: '/fixture-cache', feedback_database: 'comments_owner' };
  assert.equal(validate(input), true, JSON.stringify(validate.errors));
  const result = await launch(input);
  assert.equal(result.exit, 0);
  assert.equal(result.started[0].runsDatabase, null);
  assert.equal(result.started[0].clientAccess, null);
  assert.equal(result.started[0].passCheck, null);
  assert.equal(result.started[0].feedbackDatabase, 'comments_owner');
});

test('explicit progress ownership is optional and malformed owners are refused before starting the server', async () => {
  const input = { piece: 'fixture-piece', database: 'client_a', cache: '/fixture-cache', runs_database: 'workflow_owner' };
  assert.equal(validate(input), true, JSON.stringify(validate.errors));
  assert.equal((await launch(input)).started[0].runsDatabase, 'workflow_owner');
  for (const value of ['', 'workflow-owner', 'other; select 1', 42]) assert.equal(validate({ ...input, runs_database: value }), false);
  const rejected = await launch({ ...input, runs_database: 'other; select 1' });
  assert.equal(rejected.exit, 1);
  assert.equal(rejected.started.length, 0);
  assert.match(rejected.output[0].error, /--runs-database is the held name/);
});

test('a supplied client binding cannot start without its signed issuer and audience or with another client database', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'review-explicit-binding-'));
  try {
    const access = join(folder, 'client-access.json');
    writeFileSync(access, JSON.stringify({ client: 'fixture-client', database: 'client_a', team: 'fixture-team' }));
    const full = { piece: 'fixture-piece', database: 'client_a', cache: join(folder, 'cache'), client_access: access,
      pass_keys: 'https://fixture.invalid/api/auth/jwks', pass_issuer: 'https://fixture.invalid', pass_audience: 'fixture-review' };
    for (const omitted of ['pass_issuer', 'pass_audience']) {
      const incomplete = { ...full }; delete incomplete[omitted];
      const result = await launch(incomplete);
      assert.equal(result.exit, 1);
      assert.equal(result.started.length, 0);
      assert.match(result.output[0].error, /--client-access needs/);
    }
    writeFileSync(access, JSON.stringify({ client: 'fixture-client', database: 'client_b', team: 'fixture-team' }));
    const mismatch = await launch(full);
    assert.equal(mismatch.exit, 1);
    assert.equal(mismatch.started.length, 0);
    assert.match(mismatch.output[0].error, /database/);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
