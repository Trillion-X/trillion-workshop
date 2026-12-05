#!/usr/bin/env node
/** Read-only ownership proof. Creates one harmless owned Node child in temporary
 * storage. The child performs no move and exits naturally when stdin closes. */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID,createHash} from 'node:crypto';
import {readProcessSnapshotSync} from '../../running-programs/read-data/process-snapshot.mjs';
import {moversRunning} from '../do-work/move-a-workshop-place.mjs';

const root=fs.mkdtempSync(path.join(os.tmpdir(),'mover-argument-proof '));
const file=path.join(root,'move-a-workshop-place.mjs'),pin='owned-proof-'+randomUUID(),commit='0'.repeat(40);
fs.writeFileSync(file,"process.stdin.resume();process.stdin.on('end',()=>process.exit(0));process.stdout.write('ready\\n');setTimeout(()=>process.exit(2),90000).unref();\n",{flag:'wx',mode:0o600});
const args=[file,'--pin',pin,'--commit',commit,'--label','proof with spaces'];
const child=spawn(process.execPath,args,{stdio:['pipe','pipe','ignore'],env:{...process.env,PROCESS_PROOF_ENV:'not-an-argument'}});
const exited=once(child,'exit');
let answer;
try {
  const [chunk]=await once(child.stdout,'data');
  if(String(chunk)!=='ready\n')throw new Error('owned_child_not_ready');
  const snapshot=readProcessSnapshotSync();
  const own=snapshot.programs.find(p=>p.pid===child.pid);
  const exact=own?.command_complete===true&&JSON.stringify(own.argv)===JSON.stringify([process.execPath,...args]);
  let guard,refusal;
  try {guard=moversRunning(pin,snapshot);}catch {refusal='snapshot_cannot_rule_out_other_movers';}
  const sourceFiles=['../../running-programs/read-data/process-snapshot.mjs','../../running-programs/read-data/read-programs.js','../do-work/move-a-workshop-place.mjs'];
  const categories={zombie:0,confirmed_absent:0,unknown_existence_eperm:0,unknown_existence_other:0,incomplete_known_non_node:0,incomplete_node:0,incomplete_unknown_executable:0,
    incomplete_unknown_executable_own_uid:0,incomplete_unknown_executable_other_uid:0,
    incomplete_unknown_executable_unknown_uid:0,complete:0};
  const isNode=value=>/^node(\.exe)?$/.test(String(value??'').replace(/ \(deleted\)$/,'').split('/').pop());
  for(const p of snapshot.programs) {
    if(p.zombie){categories.zombie++;continue;}
    if(p.exited){categories.confirmed_absent++;continue;}
    if(p.command_complete&&Array.isArray(p.argv)&&p.argv.length){categories.complete++;continue;}
    if(p.executable&&!isNode(p.executable)&&!isNode(p.name)){categories.incomplete_known_non_node++;continue;}
    if(p.executable){categories.incomplete_node++;continue;}
    categories.incomplete_unknown_executable++;
    if(p.existence==='unknown')categories[p.existence_errno===1?'unknown_existence_eperm':'unknown_existence_other']++;
    categories[p.uid===undefined||p.uid===null?'incomplete_unknown_executable_unknown_uid':
      p.uid===process.getuid()?'incomplete_unknown_executable_own_uid':'incomplete_unknown_executable_other_uid']++;
  }
  answer={protocol:'native-mover-process-proof/1',platform:process.platform,list_complete:snapshot.list_complete,
    process_count:snapshot.programs.length,incomplete_count:snapshot.programs.filter(p=>p.command_complete!==true).length,
    categories,
    own_child:{pid:child.pid,argv_complete:own?.command_complete===true,argv_exact:exact,
      spaces_preserved:own?.argv?.at(-1)==='proof with spaces'},
    mover_guard:{found_owned_child:guard?.some(p=>p.pid===child.pid&&p.target===commit)??false,
      ...(refusal?{refusal}:{})},
    source:sourceFiles.map(name=>({path:name,sha256:createHash('sha256').update(fs.readFileSync(new URL(name,import.meta.url))).digest('hex')}))};
  answer.ok=exact&&answer.mover_guard.found_owned_child;
} catch {answer={protocol:'native-mover-process-proof/1',ok:false,refused:'owned_child_proof_unavailable'};}
finally {
  child.stdin.end();
  const [code]=await exited;
  answer.child_exit=code;
  answer.ok=answer.ok===true&&code===0;
  fs.rmSync(root,{recursive:true});
}
process.stdout.write(JSON.stringify(answer)+'\n');
process.exitCode=answer.ok?0:1;
