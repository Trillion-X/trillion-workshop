import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { requestFromRow } from '../do-work/apply-a-computer-row.mjs';
import { wantedFromRow, candidateOf } from '../do-work/native-engine-build.mjs';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const input = {computer_name:'fixture',workshop_commit:'1'.repeat(40),commit:'2'.repeat(40),archive_blake3:'3'.repeat(64),binary_blake3:'4'.repeat(64)};
const candidate = candidateOf(input, '5'.repeat(64));
const row = {name:'fixture',address:'192.0.2.2',os:'linux',arch:'x86_64',libc:'gnu',_what:'synthetic CLI fixture',
  runs:{rendered_from_workshop:'1'.repeat(40),units:[],engine_build:{engine_commit:'a'.repeat(40),engine_archive_blake3:'b'.repeat(64),engine_binary_blake3:'c'.repeat(64),engine_sha256:'d'.repeat(64)},preserved_payload:'large unchanged row '.repeat(100000)}};

async function fixture() {
  const folder = await mkdtemp(join(tmpdir(), 'native-owner-cli-test-'));
  const sqlPath = join(folder, 'read-only-sql.mjs');
  const rowPath = join(folder, 'row.json');
  const wanted = wantedFromRow(row, input, candidate);
  const dbRow = {...row,what_this_is:row._what,runs:JSON.stringify(row.runs),version:'1',site:null};
  await writeFile(rowPath, JSON.stringify({columns:[],rows:[dbRow]}));
  await writeFile(sqlPath, `import {readFileSync} from 'node:fs';
const connection=readFileSync(3,'utf8');
let text='';for await(const part of process.stdin)text+=part;
const request=JSON.parse(text);
if(connection!=='synthetic-only'||!/^select name,/.test(request.sql)||request.params[0]!=='fixture')throw Error('Only the fixture row read is allowed');
process.stdout.write(readFileSync(process.argv[2]));
`);
  const targets = {sql_runner:[process.execPath,sqlPath,rowPath],held_value_reader:[process.execPath],row_connection_name:'synthetic-connection'};
  const targetsPath = join(folder, 'targets.json'), wantedPath = join(folder, 'wanted.json');
  await writeFile(targetsPath, JSON.stringify(targets));await writeFile(wantedPath, JSON.stringify(wanted));
  return {folder,wanted,targetsPath,wantedPath};
}

test('the actual native --make CLI drains a large unchanged row through its stdout pipe', {timeout:30000}, async()=>{
  const f=await fixture();
  try {
    const child=spawn(process.execPath,[join(repo,'tools/start-a-computer/do-work/apply-a-computer-row.mjs'),'--make','--targets',f.targetsPath,f.wantedPath],
      {cwd:repo,stdio:['ignore','pipe','pipe','pipe']});
    const out=[],err=[];child.stdout.on('data',chunk=>out.push(chunk));child.stderr.on('data',chunk=>err.push(chunk));
    // A pipe consumer can be briefly busy. The owner must flush its whole request before exiting.
    child.stdout.pause();const resume=setTimeout(()=>child.stdout.resume(),150);
    const ended=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',(code,signal)=>resolve({code,signal}));});
    child.stdio[3].end('synthetic-only');
    const result=await ended;clearTimeout(resume);
    assert.equal(result.code,0,Buffer.concat(err).toString());
    const actual=Buffer.concat(out),expected=Buffer.from(JSON.stringify(requestFromRow(row,f.wanted),null,1)+'\n');
    assert.equal(actual.length,expected.length,'The real --make CLI must not exit while its request remains buffered');
    assert.equal(sha(actual),sha(expected));
    assert.equal(JSON.parse(actual).computer,'fixture');
  } finally {await rm(f.folder,{recursive:true,force:true});}
});
