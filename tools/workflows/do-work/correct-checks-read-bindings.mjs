/** Correct only the unexecuted checks gather program and its input bindings.
 * The recipe's declared Files allowance, all edges, other steps, permissions,
 * approval rules and measurement limits remain the original owner's values.
 */
import fs from 'node:fs';
import {createHash} from 'node:crypto';

const ordered=value=>Array.isArray(value)?value.map(ordered):value&&typeof value==='object'
  ?Object.fromEntries(Object.keys(value).sort().map(key=>[key,ordered(value[key])])):value;
const same=(a,b)=>JSON.stringify(ordered(a))===JSON.stringify(ordered(b));
export const hash=value=>createHash('sha256').update(JSON.stringify(ordered(value))).digest('hex');
export const CORRECTION=JSON.parse(fs.readFileSync(new URL('../corrections/checks-reuse-declared-files-read.json',import.meta.url),'utf8'));

export function sourceCompareParam(row) {
  if(typeof row.source_is_sql_null!=='boolean')throw new Error('source_null_state_missing');
  return row.source_is_sql_null?null:JSON.stringify(row.source);
}

export function correctedDefinition(before,rule=CORRECTION) {
  const definition=structuredClone(before);
  if(!Array.isArray(definition.steps)||!Array.isArray(definition.edges))throw new Error('definition_shape_changed');
  const matches=definition.steps.filter(step=>step.id===rule.step);
  if(matches.length!==1)throw new Error('gather_step_missing_or_duplicated');
  const step=matches[0];
  if(hash(step)===rule.corrected_step_sha256)return {changed:false,definition};
  if(hash(step)!==rule.original_step_sha256)throw new Error('gather_step_changed');
  if(step.kind!=='ask'||step.config.name!=='python3'||!same(step.config.files_read,rule.files_read))throw new Error('gather_contract_changed');
  const input=step.config.input;
  if(input.argv.length!==3||input.argv[0]!=='-I'||input.argv[1]!=='-c')throw new Error('gather_program_shape_changed');
  let program=input.argv[2];
  for(const change of rule.replacements) {
    if(typeof change.before!=='string'||!change.before||typeof change.after!=='string'||program.split(change.before).length!==2)
      throw new Error('gather_program_anchor_changed');
    program=program.replace(change.before,change.after);
  }
  input.argv[2]=program;
  const values=input.stdin.transform[0].args.values;
  if(values.length!==1||values[0].files_labels!==undefined||values[0].files_read!==undefined)throw new Error('gather_binding_changed');
  values[0].files_labels={$kind:'binding',select:{from:'input',path:'files_labels'}};
  values[0].files_read=structuredClone(step.config.files_read);
  if(hash(step)!==rule.corrected_step_sha256)throw new Error('corrected_gather_differs');
  return {changed:true,definition};
}

export async function applyCorrection({database,by},{sqlRows}={}) {
  if(typeof database!=='string'||!database||typeof by!=='string'||!by)throw new Error('database_and_actor_required');
  sqlRows??=(await import('../read-data/workflow-rows.mjs')).sqlRows;
  const rows=(sql,params)=>sqlRows(sql,params,{setting:{database,command:'trillion',tries:4}});
  const found=rows('select recipe,definition,source,source is null as source_is_sql_null from public.workflow_recipes where recipe=$1',[CORRECTION.recipe]);
  if(found.length!==1)throw new Error('original_recipe_missing');
  const before=found[0],fixed=correctedDefinition(before.definition);
  if(!fixed.changed)return {recipe:CORRECTION.recipe,changed:false,definition_sha256:hash(fixed.definition)};
  const source={...(before.source??{}),checks_files_read_correction:{by,
    source_path:'tools/workflows/corrections/checks-reuse-declared-files-read.json',
    why:CORRECTION.why,original_definition_sha256:hash(before.definition)}};
  const wrote=rows('update public.workflow_recipes set definition=$1::jsonb,source=$2::jsonb where recipe=$3 and definition=$4::jsonb and source is not distinct from $5::jsonb returning recipe',
    [JSON.stringify(fixed.definition),JSON.stringify(source),CORRECTION.recipe,JSON.stringify(before.definition),sourceCompareParam(before)]);
  if(wrote.length!==1)throw new Error('original_recipe_changed');
  const read=rows('select recipe,definition,source from public.workflow_recipes where recipe=$1',[CORRECTION.recipe]);
  if(read.length!==1||!same(read[0].definition,fixed.definition)||!same(read[0].source,source))throw new Error('recipe_readback_differs');
  return {recipe:CORRECTION.recipe,changed:true,definition_sha256:hash(fixed.definition),read_back:true};
}
