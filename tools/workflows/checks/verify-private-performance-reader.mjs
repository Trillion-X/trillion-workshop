// Scoped reuse of the existing private Python verification protocol and owner route.
// Private sources and inputs stay in one immutable staged envelope. No content
// workflow, source install, provider, model or database writer is invoked.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { gunzipSync } from 'node:zlib';

const [commit, bundlePath, bundleSha256, out, ...extra] = process.argv.slice(2);
assert.match(commit ?? '', /^[0-9a-f]{40}$/);
assert.ok(isAbsolute(bundlePath ?? '') && isAbsolute(out ?? '') && extra.length === 0);
assert.match(bundleSha256 ?? '', /^[0-9a-f]{64}$/);
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const report = { protocol:'native-private-performance-reader/2', started_at:new Date().toISOString(), ok:false,
  source_commit:commit, scope:'Actual native Python reader execution and explicit source fixtures. No map/recipe installation, original run, content decision, model/provider call or publication.',
  machine:{platform:process.platform,architecture:process.arch,node:process.version,logical_cores:cpus().length,
    load_average:loadavg(),free_memory_bytes:freemem(),total_memory_bytes:totalmem()},
  concurrency:1, programs:{}, attempts:[], checks:[], database_writes:false, original_run_executed:false };
const keep = () => writeFileSync(join(out,'native-performance-reader.json'),JSON.stringify(report,null,2)+'\n');
let failed;
try {
  assert.equal(process.platform,'darwin');
  assert.equal(execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),commit);
  const paths=['tools/workflows/checks/verify-private-performance-reader.mjs','checks/private-performance-reader-native.json'];
  execFileSync('git',['ls-files','--error-unmatch','--',...paths],{encoding:'utf8'});
  assert.equal(execFileSync('git',['status','--porcelain','--',...paths],{encoding:'utf8'}),'');
  report.source=paths.map(path=>({path,git_blob:execFileSync('git',['rev-parse',`${commit}:${path}`],{encoding:'utf8'}).trim(),sha256:sha(readFileSync(path))}));
  const staged=readFileSync(bundlePath);
  assert.ok(staged.length<1024*1024);assert.equal(sha(staged),bundleSha256);
  const envelope=JSON.parse(staged.toString('utf8'));
  assert.equal(envelope.protocol,'private-python-checks-envelope/1');assert.equal(envelope.encoding,'gzip-base64');
  const raw=gunzipSync(Buffer.from(envelope.content,'base64'),{maxOutputLength:2*1024*1024});
  assert.equal(raw.length,envelope.decoded_bytes);assert.equal(sha(raw),envelope.decoded_sha256);
  const payload=JSON.parse(raw.toString('utf8'));
  assert.equal(payload.protocol,'private-performance-reader-checks/1');
  assert.deepEqual(Object.keys(payload.programs).sort(),['full_candidate','full_original','live_helper_controls']);
  assert.deepEqual(Object.keys(payload.inputs).sort(),['full_reader','helper']);
  report.private_input={path:bundlePath,bytes:staged.length,sha256:bundleSha256,decoded_bytes:raw.length,decoded_sha256:sha(raw)};
  const dep=payload.expected_dependency;
  assert.ok(isAbsolute(dep.path));assert.match(dep.sha256,/^[0-9a-f]{64}$/);
  assert.equal(sha(readFileSync(dep.path)),dep.sha256,'The observed existing SQL bridge source changed.');
  report.existing_sql_bridge=dep;
  for(const[name,program]of Object.entries(payload.programs)){
    assert.equal(typeof program.source,'string');assert.equal(sha(Buffer.from(program.source)),program.sha256);
    report.programs[name]={bytes:Buffer.byteLength(program.source),sha256:program.sha256};
  }
  for(const input of Object.values(payload.inputs)){assert.equal(sha(Buffer.from(input.stdin)),input.sha256);JSON.parse(input.stdin);}
  const bootstrap=execFileSync('/usr/bin/which',['python3'],{encoding:'utf8'}).trim();
  assert.ok(isAbsolute(bootstrap)&&!bootstrap.includes('\n'));
  const ownerProbe=[
    'import json,sys,os,hashlib',
    'sys.path.insert(0,os.path.dirname(sys.argv[1]))',
    'import agency_database',
    'command=agency_database.sql_here_command()',
    'assert command[3]==agency_database.sql_here_entry()',
    'print(json.dumps({"command":command,"owner_module":agency_database.__file__,"bootstrap_version":sys.version,"bootstrap_executable":sys.executable}))'
  ].join('\n');
  const selected=spawnSync(bootstrap,['-I','-B','-c',ownerProbe,dep.path],{encoding:'utf8',timeout:10000,maxBuffer:65536});
  assert.equal(selected.status,0);assert.equal(selected.signal,null);assert.equal(selected.error,undefined);
  const route=JSON.parse(selected.stdout);
  assert.ok(Array.isArray(route.command)&&route.command.length===4);
  assert.equal(route.command[1],'-I');assert.equal(route.command[2],'-B');
  assert.ok(isAbsolute(route.command[0])&&isAbsolute(route.command[3]));
  assert.equal(realpathSync(route.owner_module),realpathSync(dep.path));
  const resolved=route.command[0],real=realpathSync(resolved),before=sha(readFileSync(real));
  report.existing_configured_sql_runtime={
    resolution:'The unchanged observed agency_database.sql_here_command() owner resolves its own DATA sql_here.python. Only its interpreter and placed entry paths are read; no settings or credential values are returned.',
    command:route.command,owner_module:route.owner_module,owner_sha256:dep.sha256,
    placed_entry_sha256:sha(readFileSync(route.command[3])),
    bootstrap:{resolved_path:bootstrap,real_path:realpathSync(bootstrap),sha256:sha(readFileSync(realpathSync(bootstrap))),version:route.bootstrap_version,executable:route.bootstrap_executable},
    qualification:'This is the existing SQL owner configured runtime. The workflow reader still names bare python3; its installed host uses inherited PATH, so this check does not by itself certify every original run selects this interpreter.'
  };
  const identity=spawnSync(resolved,['-I','-B','-c','import json,sys,platform;print(json.dumps({"executable":sys.executable,"version":sys.version,"implementation":sys.implementation.name,"platform":platform.system(),"machine":platform.machine(),"prefix":sys.prefix,"base_prefix":sys.base_prefix}))'],{encoding:'utf8',timeout:10000,maxBuffer:65536});
  assert.equal(identity.status,0);assert.equal(identity.signal,null);assert.equal(identity.error,undefined);
  report.python={resolved_path:resolved,real_path:real,executable_sha256:before,identity:JSON.parse(identity.stdout),stderr:identity.stderr,
    argv_flags:['-I','-B','-c'],resolution:'The existing agency_database.sql_here_command() configured interpreter; -B suppresses bytecode writes only. The retained v1 inherited-PATH runtime failure is not overwritten.'};
  const found=spawnSync('/usr/bin/which',['wf'],{encoding:'utf8',timeout:10000,maxBuffer:65536});
  if(found.status===0&&isAbsolute(found.stdout.trim())&&!found.stdout.trim().includes('\n')){
    const host=found.stdout.trim(),file=realpathSync(host),info=spawnSync(host,['build-info'],{encoding:'utf8',timeout:10000,maxBuffer:65536});
    let parsed=null;try{parsed=JSON.parse(info.stdout);}catch{}
    report.workflow_host_in_this_environment={resolved_path:host,real_path:file,executable_sha256:sha(readFileSync(file)),build_info_exit:info.status,build_info:parsed,stdout:info.stdout,stderr:info.stderr};
  }
  keep();
  for(const[name,inputName]of [['full_original','full_reader'],['full_candidate','full_reader'],['live_helper_controls','helper']]){
    const program=payload.programs[name],input=payload.inputs[inputName],started=Date.now();
    const result=spawnSync(resolved,['-I','-B','-c',program.source],{input:input.stdin,encoding:'utf8',timeout:90000,maxBuffer:4*1024*1024});
    const attempt={name,program_sha256:program.sha256,input_sha256:input.sha256,input_kind:input.kind,
      elapsed_ms:Date.now()-started,exit_code:result.status,signal:result.signal,error:result.error?{code:result.error.code,message:result.error.message}:null,
      stdout:result.stdout,stderr:result.stderr};
    try{attempt.output=JSON.parse(result.stdout);}catch(error){attempt.output_parse_error=error.message;}
    report.attempts.push(attempt);keep();
  }
  const by=Object.fromEntries(report.attempts.map(x=>[x.name,x]));
  for(const a of report.attempts)assert.ok(a.exit_code===0&&a.signal===null&&!a.error&&a.output,`${a.name} did not finish with a JSON answer`);
  const original=by.full_original.output,candidate=by.full_candidate.output,helper=by.live_helper_controls.output;
  const {own_performance,...unchanged}=candidate;
  assert.deepEqual(unchanged,original,'Existing reader outputs differ; inspect real source changes before attributing a code failure.');
  report.checks.push({name:'All existing complete-reader output fields preserved',passed:true});
  assert.equal(own_performance.owner_database,JSON.parse(payload.inputs.full_reader.stdin).database);
  assert.equal(helper.actual_live_kind_count,0,'The live source map changed from the observed unmapped state.');
  assert.equal(own_performance.status,'unmapped');assert.equal(own_performance.records.length,0);
  report.checks.push({name:'Exact complete candidate reads the actual unmapped owner state without fabricated evidence',passed:true});
  assert.equal(helper.ok,true,'Inspect native helper statuses/source receipts before any compatibility or live-source claim.');
  assert.equal(helper.cases.length,5);assert.ok(helper.cases.every(x=>x.passed));
  assert.deepEqual(helper.cases.map(x=>x.expected_status),['read','empty','unmapped','read_error','partial']);
  assert.ok(helper.recorded_semantics.verdicts.length===2&&helper.recorded_semantics.verdicts.every(x=>x.verdict==='no baseline yet'));
  assert.ok(helper.recorded_semantics.observations.length===2&&helper.recorded_semantics.observations.every(x=>x.has_observation_receipt===false));
  assert.equal(helper.recorded_semantics.winning_block,null);
  report.checks.push({name:'Actual source tuples and explicit empty/unmapped/error/partial controls preserve recorded no-baseline and unknown provenance',passed:true});
  assert.equal(sha(readFileSync(real)),before);assert.equal(sha(readFileSync(bundlePath)),bundleSha256);assert.equal(sha(readFileSync(dep.path)),dep.sha256);
  report.python.executable_sha256_after=before;report.private_input_unchanged_after=true;report.existing_sql_bridge_unchanged_after=true;
  report.machine_after={load_average:loadavg(),free_memory_bytes:freemem()};report.ok=true;
} catch(error) { failed=error;report.error={code:error.code??null,message:error.message}; }
finally { report.finished_at=new Date().toISOString();keep(); }
process.stdout.write(JSON.stringify({ok:report.ok,attempts:report.attempts.length,checks:report.checks.length,proof:join(out,'native-performance-reader.json'),error:report.error??null})+'\n');
if(failed)process.exitCode=1;
