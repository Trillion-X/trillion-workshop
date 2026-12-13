/**
 * Read-only native verification of one already reviewed stored-workflow candidate.
 *
 * The committed request names the exact current row and the existing correction
 * record. This program imports correctedDefinition from its existing owner; it
 * never calls applyCorrection, updates a database, starts a content workflow,
 * builds an engine, edits an installed tool, or adopts an original run's answer.
 *
 * The existing bounded SQL reader obtains the complete original on this computer.
 * The existing native checker is called in this process, so the full candidate
 * never crosses a tool door and its future bindings/words are not interpolated by
 * a second workflow. Only temporary candidate, reader cache and proof files are
 * written in the clean-checkout tool's unique output folder.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { cpus, freemem, loadavg, totalmem } from 'node:os';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { correctedDefinition, hash } from '../do-work/correct-checks-read-bindings.mjs';

const ROOT=resolve(dirname(fileURLToPath(import.meta.url)),'../../..');
const digest=(name,bytes)=>createHash(name).update(bytes).digest('hex');
const gitBlob=bytes=>digest('sha1',Buffer.concat([Buffer.from(`blob ${bytes.length}\0`),bytes]));
const readJson=file=>JSON.parse(readFileSync(file,'utf8'));

export function admitSnapshot(row,request) {
  if(!row||typeof row!=='object')throw new Error('original_recipe_missing');
  for(const key of ['recipe','database','kept_at','definition_md5','row_md5'])
    if(row[key]!==request.expected[key])throw new Error(`original_recipe_changed:${key}`);
  if(row.steps!==request.expected.steps||row.edges!==request.expected.edges)
    throw new Error('original_graph_counts_changed');
  if(!Number.isSafeInteger(row.bytes)||row.bytes<=0||!Number.isSafeInteger(row.wire)||row.wire<=0)
    throw new Error('original_definition_size_missing');
  return row;
}

export function reconstructedCandidate(original,rule,request) {
  if(hash(original)!==request.expected.canonical_sha256)throw new Error('original_complete_definition_changed');
  if(hash(rule)!==request.correction.canonical_sha256)throw new Error('correction_record_changed');
  const corrected=correctedDefinition(original,rule);
  if(!corrected.changed)throw new Error('candidate_was_not_constructed_from_original');
  if(hash(corrected.definition)!==request.candidate.canonical_sha256)throw new Error('complete_candidate_differs');
  if(corrected.definition.steps.length!==request.candidate.steps||corrected.definition.edges.length!==request.candidate.edges)
    throw new Error('candidate_graph_counts_differ');
  const originalIds=original.steps.map(step=>step.id);
  assert.deepEqual(corrected.definition.steps.slice(0,originalIds.length).map(step=>step.id),originalIds,'Every original step identity/order remains');
  return corrected.definition;
}

export function admitNativeVerdict(answer) {
  if(answer?.passing!==1||!Array.isArray(answer.failing)||answer.failing.length||!Array.isArray(answer.unread)||answer.unread.length)
    throw new Error('native_checker_did_not_pass_complete_row');
  if(!Array.isArray(answer.judged_by)||answer.judged_by.length!==1||!/^1f:[0-9a-f]{64}$/.test(answer.judged_by[0]?.wf_blake3??''))
    throw new Error('native_checker_identity_missing');
  return answer;
}

const HEAD_SQL=`SELECT current_database() AS database, recipe, kept_at::text AS kept_at,
  md5(definition::text) AS definition_md5, md5(to_jsonb(w)::text) AS row_md5,
  length(definition::text) AS bytes, octet_length(definition::text) AS utf8_bytes,
  octet_length(to_json(definition::text)::text) AS wire,
  jsonb_array_length(definition->'steps') AS steps, jsonb_array_length(definition->'edges') AS edges
  FROM public.workflow_recipes w WHERE recipe=$1`;

function dependencyLink(out,dependencyRoot) {
  const target=realpathSync(dependencyRoot);
  if(!target.startsWith(`${realpathSync(out)}/`))throw new Error('dependency_root_is_not_this_checks_output');
  const packageFile=join(target,'@noble/hashes/package.json');
  const packageData=readJson(packageFile);
  if(packageData.name!=='@noble/hashes'||packageData.version!=='2.4.0')throw new Error('pinned_hash_dependency_differs');
  const link=join(ROOT,'node_modules/@noble');
  mkdirSync(dirname(link),{recursive:true});
  const selected=join(target,'@noble');
  if(existsSync(link)) {
    if(realpathSync(link)!==realpathSync(selected))throw new Error('checkout_dependency_link_already_names_other_bytes');
  } else symlinkSync(selected,link,'dir');
  return {name:packageData.name,version:packageData.version,package_sha256:digest('sha256',readFileSync(packageFile))};
}

export async function verify({out,dependencyRoot,requestFile,requestIdentity}) {
  if(!isAbsolute(out)||!isAbsolute(dependencyRoot)||!isAbsolute(requestFile))throw new Error('absolute_temporary_paths_required');
  if(!/^1f:[0-9a-f]{64}$/.test(requestIdentity))throw new Error('immutable_private_request_identity_required');
  const actualOut=realpathSync(out);
  if(actualOut===ROOT||actualOut.startsWith(`${ROOT}/`))throw new Error('verification_output_must_be_outside_source_checkout');
  const proof={scope:'Read-only complete candidate native structural check; no target workflow execution, installation or full E2E claim',
    started_at:new Date().toISOString(),ok:false,node:process.version,platform:process.platform,architecture:process.arch,
    capacity:{logical_cores:cpus().length,load_average:loadavg(),free_memory_bytes:freemem(),total_memory_bytes:totalmem()},
    source_files:{},business_steps_executed:false,database_writes:false};
  const keepProof=()=>writeFileSync(join(actualOut,'verification.json'),`${JSON.stringify(proof,null,2)}\n`);
  try {
    proof.dependency=dependencyLink(actualOut,dependencyRoot);
    const {makeHashCodeHexFromBytes}=await import(pathToFileURL(join(ROOT,'tools/content-identity/read-data/identity.mjs')));
    const privateBytes=readFileSync(requestFile);
    if(makeHashCodeHexFromBytes(privateBytes)!==requestIdentity)throw new Error('private_request_bytes_changed');
    const privateBundle=JSON.parse(privateBytes.toString('utf8'));
    const request=privateBundle.request;
    if(!request||typeof request!=='object'||!privateBundle.correction||typeof privateBundle.correction!=='object')throw new Error('private_request_shape_missing');
    proof.private_request={identity:requestIdentity,bytes:privateBytes.length,path:requestFile};
    proof.maker=request.maker;proof.expected=request.expected;proof.candidate_expected=request.candidate;proof.correction=request.correction;
    for(const [path,expected] of Object.entries(request.owner_source_blobs)) {
      const bytes=readFileSync(join(ROOT,path));const actual=gitBlob(bytes);
      if(actual!==expected)throw new Error(`owner_source_changed:${path}`);
      proof.source_files[path]={git_blob:actual,bytes:bytes.length,sha256:digest('sha256',bytes)};
    }
    const {checkStoredRows,operationCommand}=await import(pathToFileURL(join(ROOT,'tools/check-stored-workflow-rows/do-work/check-stored-workflow-rows.mjs')));
    const {definitionsOf,readSql}=await import(pathToFileURL(join(ROOT,'tools/check-stored-workflow-rows/do-work/read-stored-rows.mjs')));
    const {programPath,startsOf}=await import(pathToFileURL(join(ROOT,'tools/check-stored-workflow-rows/do-work/check-with-the-engine.mjs')));
    const given=operationCommand();const command=[programPath(given[0]),...given.slice(1)];
    const road={pin:request.computer,credential:request.credential};
    const head=async()=>{
      const answers=await readSql({command,...road,statements:[{sql:HEAD_SQL,params:[request.expected.recipe]}]});
      if(answers.length!==1||answers[0].error||answers[0].rows?.length!==1)throw new Error(`original_head_read_failed:${answers[0]?.error??'one row required'}`);
      return admitSnapshot(answers[0].rows[0],request);
    };
    proof.source_before=await head();keepProof();
    const listed={recipe:request.expected.recipe,md5:proof.source_before.definition_md5,bytes:proof.source_before.bytes,wire:proof.source_before.wire};
    const place={place:`guarded:${request.expected.database}`,roads:[road],rows:[listed]};
    const read=await definitionsOf({command,place,keep:join(actualOut,'source-reader'),recipes:[request.expected.recipe]});
    if(read.length!==1||read[0].recipe!==request.expected.recipe||read[0].md5!==request.expected.definition_md5||read[0].changed_while_read)
      throw new Error('original_definition_changed_while_read');
    if(digest('md5',Buffer.from(read[0].text))!==request.expected.definition_md5)throw new Error('complete_source_text_hash_differs');
    proof.source_after_read=await head();
    const original=JSON.parse(read[0].text);
    const rule=privateBundle.correction;
    const candidate=reconstructedCandidate(original,rule,request);
    const candidateFile=join(actualOut,'candidate-definition.json');
    writeFileSync(candidateFile,`${JSON.stringify(candidate)}\n`);
    const readBack=readJson(candidateFile);
    if(hash(readBack)!==request.candidate.canonical_sha256)throw new Error('temporary_candidate_readback_differs');
    proof.candidate={canonical_sha256:hash(readBack),file_sha256:digest('sha256',readFileSync(candidateFile)),file_bytes:readFileSync(candidateFile).length,
      steps:readBack.steps.length,edges:readBack.edges.length,original_steps_retained:original.steps.length,
      native_starts:startsOf({recipe:request.expected.recipe,definition:readBack}).map(start=>start.place)};
    // These controls exercise the verification guard only; they are not additional native compiler verdicts.
    proof.source_guard_controls=[];
    for(const key of ['recipe','database','kept_at','definition_md5','row_md5']) {
      assert.throws(()=>admitSnapshot({...proof.source_before,[key]:`${proof.source_before[key]}:changed`},request),/original_recipe_changed/);
      proof.source_guard_controls.push({field:key,changed_value_refused:true});
    }
    const wfBefore=readFileSync(request.wf);proof.wf={path:request.wf,bytes:wfBefore.length,sha256_before:digest('sha256',wfBefore)};
    keepProof();
    proof.native_check=await checkStoredRows({judge_with:[{label:'Installed wf; exact guarded reviewed stored-workflow correction',wf:request.wf}],
      keep_folder:join(actualOut,'native-checker'),rows:[{place:'Fresh guarded current original plus existing owner correction, temporary local candidate',recipe:request.expected.recipe,definition:readBack}],
      only_failing:true,width:1});
    admitNativeVerdict(proof.native_check);
    proof.wf.sha256_after=digest('sha256',readFileSync(request.wf));
    if(proof.wf.sha256_after!==proof.wf.sha256_before)throw new Error('installed_native_engine_changed_during_check');
    proof.source_after_check=await head();
    proof.ok=true;proof.finished_at=new Date().toISOString();keepProof();
    process.stdout.write(`${JSON.stringify({ok:true,candidate:proof.candidate.canonical_sha256,passing:proof.native_check.passing,wf:proof.native_check.judged_by[0].wf_blake3,proof:join(actualOut,'verification.json')})}\n`);
    return proof;
  } catch(error) {
    proof.error=String(error.message??error);proof.finished_at=new Date().toISOString();keepProof();throw error;
  }
}

if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  if(args.length!==8||args[0]!=='--out'||args[2]!=='--dependency-root'||args[4]!=='--request-file'||args[6]!=='--request-identity')throw new Error('Use --out THE_UNIQUE_CHECK_OUTPUT --dependency-root ITS_PINNED_DEPENDENCY_FOLDER --request-file THE_PRIVATE_JSON --request-identity ITS_IMMUTABLE_IDENTITY');
  verify({out:args[1],dependencyRoot:args[3],requestFile:args[5],requestIdentity:args[7]}).catch(error=>{process.stderr.write(`Read-only native verification did not pass: ${error.message}\n`);process.exitCode=1;});
}
