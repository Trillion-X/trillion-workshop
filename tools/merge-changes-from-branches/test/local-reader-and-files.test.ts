// The local reader (sql_here.py --lines) answers a transaction under `statements`, its own documented shape, where the engine's
// run of the SQL tool answers under `rows`: a record, a branch and a merge through it answer what they wrote, never "refused"
// after a commit (Dec 9 2026: each wrote, then answered "(intermediate value) is not iterable" or "Cannot read properties of
// undefined (reading 'length')"). Kept bytes are read and kept through the person's Files (live-namespace's keptBytesHere), so a
// `lines` unit over `1f:` identities merges instead of conflicting for want of a reader. A tool the engine answers with `how`
// (on-your-computer) runs here from this tree, and nothing outside the tree is run.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runHere, runOp, type Io } from '../do-work/merge.ts';
import { keptBytesHere } from '../../live-namespace/do-work/kept-bytes-on-this-computer.mjs';
import { openIdentityCache } from '../../live-namespace/do-work/local-identity-cache.mjs';
import { startThrowaway, type Throwaway } from './database.ts';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';

const OWNER = 'owner_for_who_runs_it';
let db: Throwaway;
before(async () => { db = await startThrowaway([OWNER]); });
after(async () => { await db?.stop(); });

// The engine's answers, reshaped the way the local reader answers a transaction.
const asTheLocalReader: Io = {
  sql: async request => {
    const answer = await db.io.sql(request) as { rows: unknown[] };
    return ('statements' in request ? { statements: answer.rows } : answer) as never;
  },
};
const op = (ask: Record<string, unknown>) => runOp({ database: OWNER, by: 'actor:tester', ...ask } as never, asTheLocalReader);

test('through the local reader a record, a branch and a merge answer what they wrote', async () => {
  const first = await op({ op: 'record', thing: 'row:local', kind: 'kind-a', content: { title: 't', facts: { a: 0, b: 0 } } });
  assert.equal(first.status, 'done', JSON.stringify(first));
  const branched = await op({ op: 'branch', thing: 'row:local', from: 'main', names: ['try/a', 'try/b'] });
  assert.equal(branched.status, 'done', JSON.stringify(branched));
  assert.equal((await op({ op: 'record', thing: 'row:local', ref: 'try/a', set: { 'facts.a': 1 } })).status, 'done');
  assert.equal((await op({ op: 'record', thing: 'row:local', ref: 'try/b', set: { 'facts.b': 2 } })).status, 'done');
  const merged = await op({ op: 'merge', thing: 'row:local', into: 'main', from: ['try/a', 'try/b'] });
  assert.equal(merged.status, 'done', JSON.stringify(merged));
  const [thing] = await db.plain(OWNER, 'select head, facts from public.things where id = $1', ['row:local']);
  assert.equal(thing.head, merged.version);
  assert.deepEqual(thing.facts, { a: 1, b: 2 });
});

test('keptBytesHere reads a kept file whole, trusts it only by its identity, and keeps merged bytes once they read back', async () => {
  const at = mkdtempSync(join(tmpdir(), 'merge-files-hooks-'));
  const body = new TextEncoder().encode('line one\nline two\n'), identity = makeHashCodeHexFromBytes(body);
  const kept = join(at, 'kept.json');
  writeFileSync(kept, JSON.stringify({ [identity]: 'line one\nline two\n' }));
  // A reader that writes what Files holds for the identity, or refuses not_found; a sender that answers read_back for its list.
  const reader = join(at, 'reader.mjs');
  writeFileSync(reader, `import {readFileSync,writeFileSync} from 'node:fs';let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{` +
    `const a=JSON.parse(s),k=JSON.parse(readFileSync(${JSON.stringify(kept)},'utf8'));` +
    `if(a.identity==='1f:'+'b'.repeat(64)){writeFileSync(a.out,'other bytes');process.stdout.write('{}\\n');return}` +
    `if(!(a.identity in k)){process.stderr.write('Files refused read_file_span (not_found)');process.exit(1)}` +
    `writeFileSync(a.out,k[a.identity]);process.stdout.write(JSON.stringify({identity:a.identity})+'\\n')})`);
  const sender = join(at, 'sender.mjs');
  writeFileSync(sender, `import {readFileSync} from 'node:fs';const l=process.argv[process.argv.indexOf('--list')+1];` +
    `for(const line of readFileSync(l,'utf8').split('\\n').filter(Boolean)){const r=JSON.parse(line);` +
    `process.stdout.write(JSON.stringify({identity:r.identity,name:'/2026-12-09/x',read_back:true})+'\\n')}`);
  const hooks = keptBytesHere(process.execPath, { reader, sender, program: '/nowhere/live-namespace' });
  assert.deepEqual(await hooks.readBytes!(identity), body);
  assert.equal(await hooks.readBytes!('1f:' + 'a'.repeat(64)), null);
  await assert.rejects(Promise.resolve(hooks.readBytes!('1f:' + 'b'.repeat(64))), /other bytes/);
  assert.equal(await hooks.keepBytes!(body), identity);
  const refusing = keptBytesHere(process.execPath, { reader, sender: reader, program: '/nowhere/live-namespace' });
  await assert.rejects(Promise.resolve(refusing.keepBytes!(body)), /did not keep the bytes/);
});

test('runHere runs an on-your-computer tool from this tree with its input on stdin, and refuses a run outside it', () => {
  const tree = mkdtempSync(join(tmpdir(), 'merge-run-here-'));
  writeFileSync(join(tree, 'echo.mjs'), `let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{console.log('noise');console.log(JSON.stringify({result:{value:JSON.parse(s).n+1}}))})`);
  assert.deepEqual(runHere('tool:echo', { run: 'node echo.mjs' }, { n: 1 }, tree), { value: 2 });
  assert.throws(() => runHere('tool:echo', { run: 'node ../outside.mjs' }, {}, tree), /not `node <a file in this Workshop>`/);
  assert.throws(() => runHere('tool:echo', { run: 'node echo.mjs --job {job}' }, {}, tree), /not `node <a file in this Workshop>`/);
  assert.throws(() => runHere('tool:echo', { run: 'python3 echo.py' }, {}, tree), /not `node <a file in this Workshop>`/);
});

// Measured Dec 9 2026: every plan and file of a merge was read through Files one process at a time, again on the next merge. A
// file read once is kept by its identity in the caller's cache and checked against the identity each time it is read from it;
// files asked together are read together, and one identity asked twice at once is read once.
test('keptBytesHere reads each identity from Files once, together with the others asked, and from the cache after that', async () => {
  const at = mkdtempSync(join(tmpdir(), 'merge-files-cache-'));
  const bodies = ['one', 'two', 'three'].map(text => new TextEncoder().encode(text)), identities = bodies.map(body => makeHashCodeHexFromBytes(body));
  const held = join(at, 'held.json'), asked = join(at, 'asked.log');
  writeFileSync(held, JSON.stringify(Object.fromEntries(identities.map((identity, at) => [identity, ['one', 'two', 'three'][at]]))));
  const reader = join(at, 'reader.mjs');
  writeFileSync(reader, `import {readFileSync,writeFileSync,appendFileSync} from 'node:fs';let s='';process.stdin.on('data',c=>s+=c).on('end',()=>{` +
    `const a=JSON.parse(s);appendFileSync(${JSON.stringify(asked)},'start '+a.identity+'\\n');setTimeout(()=>{writeFileSync(a.out,JSON.parse(readFileSync(${JSON.stringify(held)},'utf8'))[a.identity]);appendFileSync(${JSON.stringify(asked)},'end '+a.identity+'\\n');process.stdout.write('{}\\n')},1500)})`);
  const cache = openIdentityCache({ dir: join(at, 'cache'), budgetBytes: 1024 * 1024 });
  const hooks = keptBytesHere(process.execPath, { reader, sender: reader, program: '/nowhere/live-namespace' }, cache);
  const got = await Promise.all([...identities, identities[0]].map(identity => hooks.readBytes!(identity)));
  assert.deepEqual(got.map(bytes => new TextDecoder().decode(bytes!)), ['one', 'two', 'three', 'one']);
  const log = readFileSync(asked, 'utf8').split('\n').filter(Boolean);
  assert.equal(log.filter(line => line.startsWith('start ')).length, 3, 'the identity asked twice at once was read once');
  assert.ok(log.slice(0, 3).every(line => line.startsWith('start ')), 'the three files were all asked for before any was answered');
  assert.deepEqual(await hooks.readBytes!(identities[1]), bodies[1]);
  assert.equal(readFileSync(asked, 'utf8').split('\n').filter(line => line.startsWith('start ')).length, 3, 'the second read came from the cache');
  // a cache file that no longer holds the identity's bytes is read again from Files
  writeFileSync(join(at, 'cache', identities[2].replace(':', '_')), 'damaged');
  assert.deepEqual(await hooks.readBytes!(identities[2]), bodies[2]);
  assert.equal(readFileSync(asked, 'utf8').split('\n').filter(line => line.startsWith('start ')).length, 4);
});
