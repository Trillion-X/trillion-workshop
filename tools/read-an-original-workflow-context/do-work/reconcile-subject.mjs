#!/usr/bin/env node
// A fixed entry to the original recorder's metadata-only operation. Only the
// native owner reads/writes its row; the adapter supplies no SQL or subject.
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { contextOf, jsonOf, runNativeHost, safeNumbers, summary } from './answer-step.mjs';
import { nativeWithConfiguredPython } from './configured-native-runtime.mjs';

const PROTOCOL = 'original-native-run-subject/1';
const NATIVE = 'native-run-subject-reconciliation/1';
const IDENTITY = /^1f:[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const OPERATION = /^run-subject-reconcile:[0-9a-f]{64}$/;
const KEYS = new Set(['computer','run','actor','task_id','expected_claim','expected_snapshot','expected_host_commit','request_key','apply']);
const text = (value,max) => typeof value === 'string' && value.trim() && value.length <= max && !/[\0\r\n]/.test(value);

export function checkedSubject(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('One typed original metadata request is required.');
  const extra=Object.keys(input).find(key=>!KEYS.has(key)); if(extra) throw new Error('The original metadata adapter does not take '+extra+'.');
  if(!text(input.run,4096)||!isAbsolute(input.run)) throw new Error('Use the exact absolute original logical run.');
  if(!text(input.actor,1024)||!text(input.task_id,4096)||!/^record:calendar-task:[A-Za-z0-9:_./#~-]+$/.test(input.task_id)) throw new Error('Name the actual actor and held original coordination task.');
  if(typeof input.apply!=='boolean'||typeof input.request_key!=='string'||!/^[A-Za-z0-9_:/.-]{1,200}$/.test(input.request_key)) throw new Error('Use an explicit apply flag and the stable original operation key.');
  if(!IDENTITY.test(input.expected_snapshot??'')||!COMMIT.test(input.expected_host_commit??'')) throw new Error('Name the exact original snapshot and reviewed installed host.');
  const claim=input.expected_claim;
  if(!claim||typeof claim!=='object'||Array.isArray(claim)||Object.keys(claim).some(key=>!['taken_by','taken_at','take_request'].includes(key))
    ||claim.taken_by!==input.actor||!text(claim.taken_at,128)||!text(claim.take_request?.key,4096)||!text(claim.take_request?.signature,4096)
    ||claim.take_request.taken_at!==claim.taken_at||Buffer.byteLength(JSON.stringify(claim))>16384) throw new Error('Keep the actual exact canonical coordination claim witness.');
  safeNumbers(claim);return input;
}

function subjectOf(context) {
  const input=context.input;
  const piece=[input?.piece_id,input?.piece].find(value=>typeof value==='string'&&value.trim());
  if(typeof input?.database!=='string'||!input.database.trim()||!piece) throw new Error('The held original input must explicitly name both its database and piece.');
  return {piece,input_database:input.database};
}
const originalSame=(a,b)=>a.run===b.run&&a.folder===b.folder&&a.workflow===b.workflow&&a.snapshot===b.snapshot
  &&isDeepStrictEqual(a.files,b.files)&&isDeepStrictEqual(a.original,b.original);
function nativeOf(result) {
  if(result?.stdout_truncated) return null;
  try { const value=JSON.parse(result.stdout);safeNumbers(value);return value?.protocol===NATIVE?value:null; } catch { return null; }
}
function bound(value,request,context,subject) {
  return value?.protocol===NATIVE&&OPERATION.test(value.operation_identity??'')&&value.request_key===request.request_key
    &&value.run===context.run&&value.actor===request.actor&&value.coordination_task===request.task_id
    &&isDeepStrictEqual(value.coordination_claim,request.expected_claim)&&value.snapshot===context.snapshot
    &&isDeepStrictEqual(value.input_identity,context.files?.['input.json'])&&isDeepStrictEqual(value.subject,subject)
    &&value.workflow_replayed===false;
}
function currentSubject(value,request,context,subject) {
  const row=value?.row_after;
  return bound(value,request,context,subject)&&value.confirmed===true&&value.mutation_started===false&&value.outcome==='already-current'
    &&row?.run_id===context.run.split('/').at(-1)&&row.workflow===context.workflow
    &&row.piece===subject.piece&&row.input_database===subject.input_database&&isDeepStrictEqual(row,value.row_before);
}
function exactWrite(value,request,context,subject) {
  return bound(value,request,context,subject)&&value.confirmed===true&&value.mutation_started===true&&value.outcome==='reconciled'
    &&value.row_before?.run_id===context.run.split('/').at(-1)&&value.row_before.workflow===context.workflow
    &&isDeepStrictEqual(value.row_after,{...value.row_before,...subject});
}

export async function reconcileOriginalSubject(input,{runHost}) {
  const request=checkedSubject(input);
  const base={protocol:PROTOCOL,submitted:false,apply:request.apply,request_key:request.request_key,run:request.run,
    actor:request.actor,task_id:request.task_id,write_confirmed:false,previous_attempt_outcome:'not asserted'};
  const build=jsonOf(await runHost(['build-info'],'',request.actor),'wf build-info');
  if(build.protocol!=='workflow-host-build/1'||build.built_from!==request.expected_host_commit) return {...base,outcome:'host-build-mismatch',build};
  if(!Array.isArray(build.capabilities)||!build.capabilities.includes(NATIVE)) return {...base,outcome:'metadata-reconciliation-unsupported',build};
  const options=JSON.stringify({sections:['input','state'],answers:[],limit:1});
  const readContext=async label=>contextOf(jsonOf(await runHost(['context',request.run,'-'],options,request.actor),label));
  const before=await readContext('wf context before original metadata repair');
  if(before.run!==request.run||before.snapshot!==request.expected_snapshot) throw new Error('The original logical run or exact snapshot changed; no repair was submitted.');
  if(!IDENTITY.test(before.files?.['input.json']?.identity??'')||!Number.isSafeInteger(before.files?.['input.json']?.bytes)||before.files['input.json'].bytes<1) throw new Error('The original input identity and complete byte count were not verified.');
  const subject=subjectOf(before);
  const commandInput={request_key:request.request_key,expected_snapshot:request.expected_snapshot,expected_host_commit:request.expected_host_commit,
    task_id:request.task_id,expected_claim:request.expected_claim,apply:request.apply};
  let command;
  try { command=await runHost(['reconcile-run-subject',before.run,'-'],JSON.stringify(commandInput),request.actor); }
  catch(error) { command={code:null,started:true,stdout:'',stderr:'The native operation was not acknowledged: '+error.message}; }
  const receipt={...base,build,subject,before:summary(before),submitted:request.apply&&command.started!==false,
    native_exit_code:command.code??null,native_signal:command.signal??null,native_said:command.stderr??'',native_said_truncated:command.stderr_truncated===true};
  if(command.native_environment) receipt.native_environment=command.native_environment;
  const native=nativeOf(command);receipt.native_result=native;
  if(command.started===false) return {...receipt,outcome:'not-started',subject_present:null};
  let after;
  try { after=await readContext('wf context after original metadata repair'); }
  catch(error) { return {...receipt,outcome:'readback-unavailable',subject_present:null,previous_attempt_outcome:request.apply?'unknown':'not asserted',error:error.message,
    next:'Read the same original operation with apply:false. Never retry an uncertain UPDATE or advance the content workflow.'}; }
  receipt.after=summary(after);receipt.original_unchanged=originalSame(before,after);
  if(!receipt.original_unchanged) return {...receipt,outcome:'original-context-changed',subject_present:null,previous_attempt_outcome:request.apply?'unknown':'not asserted'};
  if(native?.outcome==='refused'&&native.mutation_started===false) return {...receipt,outcome:'refused',subject_present:null};
  let readback=native,readbackCode=command.code;
  if(request.apply) {
    try { const checked=await runHost(['reconcile-run-subject',before.run,'-'],JSON.stringify({...commandInput,apply:false}),request.actor);readback=nativeOf(checked);readbackCode=checked.code; }
    catch { readback=null;readbackCode=null; }
  }
  const present=readbackCode===0&&currentSubject(readback,request,before,subject);
  const notCurrent=!request.apply&&readbackCode===0&&bound(readback,request,before,subject)&&readback?.outcome==='not-current'&&readback.confirmed===true&&readback.mutation_started===false&&isDeepStrictEqual(readback.row_before,readback.row_after);
  const sameOperation=!native?.operation_identity||native.operation_identity===readback?.operation_identity;
  const wrote=request.apply&&command.code===0&&exactWrite(native,request,before,subject)&&sameOperation&&present;
  const wasCurrent=command.code===0&&currentSubject(native,request,before,subject)&&sameOperation&&present;
  return {...receipt,native_readback:readback,operation_identity:readback?.operation_identity??native?.operation_identity??null,
    outcome:wrote?'reconciled':present?(request.apply&&!wasCurrent?'subject-present-after-unknown':'already-current')
      :notCurrent?'not-current':'reconciliation-unconfirmed',
    subject_present:present?true:notCurrent?false:null,
    write_confirmed:wrote,previous_attempt_outcome:request.apply&&!wrote&&!wasCurrent?'unknown':'not asserted',
    write_attribution:wrote?'the acknowledged native conditional write and exact readback':'not asserted; a matching current pair is not proof of a previous write',
    next:present?'Read the existing client-scoped task progress through its normal polling route. No content step or task claim was changed.'
      :'Keep the original request identity and use apply:false to inspect. Do not retry an uncertain UPDATE or advance the content workflow.'};
}

function dependencies() {
  const source=process.env.WORKSHOP_SOURCE;
  if(!source||!isAbsolute(source)) throw new Error('The installed Workshop source_tree is required; no caller source path is accepted.');
  return {runHost:nativeWithConfiguredPython(runNativeHost,source)};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    let raw='';for await(const chunk of process.stdin){raw+=chunk;if(Buffer.byteLength(raw)>32768)throw new Error('The typed metadata request exceeds 32 KiB.');}
    process.stdout.write(JSON.stringify(await reconcileOriginalSubject(JSON.parse(raw),dependencies()))+'\n');
  } catch(error) {process.stdout.write(JSON.stringify({protocol:PROTOCOL,submitted:false,outcome:'refused',error:error.message})+'\n');process.exitCode=1;}
}
