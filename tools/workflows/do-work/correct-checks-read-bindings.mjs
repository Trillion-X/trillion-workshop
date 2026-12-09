/** Correct only one named step, one reviewed correction record at a time: the unexecuted checks gather program and its input
 * bindings, or the input keys a tool step carries that its tool's input schema refuses, moved to its context (`input_keys_moved_to_context`).
 * A record in ../corrections names the exact step it was made against, its text replacements, the stdin values it
 * adds (if any) and the exact step it makes. The recipe's declared Files allowance, all edges, other steps,
 * permissions, approval rules and measurement limits remain the original owner's values.
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';

const ordered=value=>Array.isArray(value)?value.map(ordered):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
const same=(a,b)=>JSON.stringify(ordered(a))===JSON.stringify(ordered(b));
export const hash=value=>createHash('sha256').update(JSON.stringify(ordered(value))).digest('hex');

/** The reviewed correction record ../corrections/NAME.json, with its name. */
export function correction(name) {
  if(typeof name!=='string'||!/^[a-z0-9-]+$/.test(name))throw new Error('correction_name_required');
  return {...JSON.parse(fs.readFileSync(new URL(`../corrections/${name}.json`,import.meta.url),'utf8')),name};
}

export function sourceCompareParam(row) {
  if(typeof row.source_is_sql_null!=='boolean')throw new Error('source_null_state_missing');
  return row.source_is_sql_null?null:JSON.stringify(row.source);
}

/** Move the input keys a tool's own input schema refuses (a step's description) to the step's context, where descriptions live.
 * The step's tool, its other input and all edges stay the original's. */
function moveInputKeysToContext(step,rule) {
  const keys=rule.input_keys_moved_to_context;
  if(step.kind!=='ask'||step.config.name!==rule.tool||!Array.isArray(keys)||!keys.length)throw new Error('tool_step_contract_changed');
  const {input,context}=step.config;
  if(!input||typeof input!=='object'||!context||typeof context!=='object'||keys.some(key=>!Object.hasOwn(input,key)||Object.hasOwn(context,key)))
    throw new Error('tool_step_input_changed');
  for(const key of keys) {
    context[key]=input[key];
    delete input[key];
  }
}

function changeGather(step,rule) {
  if(step.kind!=='ask'||step.config.name!=='python3'||!same(step.config.files_read,rule.files_read))throw new Error('gather_contract_changed');
  const input=step.config.input;
  if(input.argv.length!==3||input.argv[0]!=='-I'||input.argv[1]!=='-c')throw new Error('gather_program_shape_changed');
  let program=input.argv[2];
  for(const change of rule.replacements) {
    if(typeof change.before!=='string'||!change.before||typeof change.after!=='string'||program.split(change.before).length!==2)
      throw new Error('gather_program_anchor_changed');
    program=program.replace(change.before,()=>change.after);
  }
  input.argv[2]=program;
  const added=Object.entries(rule.stdin_values_added??{});
  if(added.length) {
    const values=input.stdin.transform[0].args.values;
    if(values.length!==1||added.some(([key])=>values[0][key]!==undefined))throw new Error('gather_binding_changed');
    for(const [key,value] of added)values[0][key]=structuredClone(value);
  }
}

export function correctedDefinition(before,rule) {
  const definition=structuredClone(before);
  if(!Array.isArray(definition.steps)||!Array.isArray(definition.edges))throw new Error('definition_shape_changed');
  const matches=definition.steps.filter(step=>step.id===rule.step);
  if(matches.length!==1)throw new Error('step_missing_or_duplicated');
  const step=matches[0];
  if(hash(step)===rule.corrected_step_sha256)return {changed:false,definition};
  if(hash(step)!==rule.original_step_sha256)throw new Error('step_changed');
  if(rule.input_keys_moved_to_context)moveInputKeysToContext(step,rule);
  else changeGather(step,rule);
  if(hash(step)!==rule.corrected_step_sha256)throw new Error('corrected_step_differs');
  return {changed:true,definition};
}

export async function applyCorrection({database,by,rule},{sqlRows}={}) {
  if(typeof database!=='string'||!database||typeof by!=='string'||!by)throw new Error('database_and_actor_required');
  if(typeof rule?.name!=='string'||typeof rule.source_key!=='string'||!rule.source_key)throw new Error('correction_record_required');
  sqlRows??=(await import('../read-data/workflow-rows.mjs')).sqlRows;
  const rows=(sql,params)=>sqlRows(sql,params,{setting:{database,command:'trillion',tries:4}});
  const found=rows('select recipe,definition,source,source is null as source_is_sql_null from public.workflow_recipes where recipe=$1',[rule.recipe]);
  if(found.length!==1)throw new Error('original_recipe_missing');
  const before=found[0],fixed=correctedDefinition(before.definition,rule);
  if(!fixed.changed)return {recipe:rule.recipe,correction:rule.name,changed:false,definition_sha256:hash(fixed.definition)};
  const source={...(before.source??{}),[rule.source_key]:{by,
    source_path:`tools/workflows/corrections/${rule.name}.json`,
    why:rule.why,original_definition_sha256:hash(before.definition)}};
  const wrote=rows('update public.workflow_recipes set definition=$1::jsonb,source=$2::jsonb where recipe=$3 and definition=$4::jsonb and source is not distinct from $5::jsonb returning recipe',
    [JSON.stringify(fixed.definition),JSON.stringify(source),rule.recipe,JSON.stringify(before.definition),sourceCompareParam(before)]);
  if(wrote.length!==1)throw new Error('original_recipe_changed');
  const read=rows('select recipe,definition,source from public.workflow_recipes where recipe=$1',[rule.recipe]);
  if(read.length!==1||!same(read[0].definition,fixed.definition)||!same(read[0].source,source))throw new Error('recipe_readback_differs');
  return {recipe:rule.recipe,correction:rule.name,changed:true,definition_sha256:hash(fixed.definition),read_back:true};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  if(args.length!==6||args[0]!=='--correction'||args[2]!=='--database'||args[4]!=='--by') {
    process.stderr.write('Use --correction THE_RECORD_NAME --database THE_WORKFLOWS_DATABASE --by THE_ACTUAL_ACTOR.\n');process.exitCode=2;
  } else Promise.resolve().then(()=>applyCorrection({database:args[3],by:args[5],rule:correction(args[1])}))
    .then(answer=>process.stdout.write(JSON.stringify(answer)+'\n'),
      error=>{process.stderr.write(`The original recipe was not confirmed corrected (${error.message}); inspect its current row before retrying.\n`);process.exitCode=1;});
}
