/** Correct only the named steps of one recipe, one reviewed correction record at a time: the unexecuted checks gather program and
 * its input bindings, the input keys a tool step carries that its tool's input schema refuses, moved to its context
 * (`input_keys_moved_to_context`), or reviewed changes at named paths of a step (`changes`: a text replaced once, a value set or
 * removed), a reviewed step added (`added_step`) or reviewed edges moved, removed or added (`edges_changed`). A record in
 * ../corrections names the exact step (or `steps`) it was made against, its changes and the exact step it makes, and each
 * edge it changes exactly as it was. The recipe's declared Files allowance, every edge and step a record does not name,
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

/** One reviewed change at `path` inside a step: a text found exactly once and replaced (text_before -> text_after), or a value set,
 * added or removed (no value_before: the path holds nothing yet; no value_after: the value is removed). The value found must equal
 * value_before, so a step changed since the review is refused, never overwritten. */
function changeAtPath(step,change) {
  const path=change.path;
  if(!Array.isArray(path)||!path.length||path.some(key=>typeof key!=='string'||!key))throw new Error('change_path_required');
  // A key reaches into an object by its name and into a list by its position (a whole number written as text, such as the
  // program text of an inline step at config.input.argv.2); a list's value is only ever replaced, never removed.
  const reaches=(holder,key)=>holder&&typeof holder==='object'&&Object.hasOwn(holder,key)&&(!Array.isArray(holder)||/^(0|[1-9]\d*)$/.test(key));
  let holder=step;
  for(const key of path.slice(0,-1)) {
    if(!reaches(holder,key))throw new Error('change_path_missing');
    holder=holder[key];
  }
  if(!holder||typeof holder!=='object')throw new Error('change_path_missing');
  const key=path.at(-1);
  if(Array.isArray(holder)&&!reaches(holder,key))throw new Error('change_path_missing');
  if(Object.hasOwn(change,'text_before')) {
    const text=holder[key];
    if(typeof text!=='string'||typeof change.text_before!=='string'||!change.text_before||typeof change.text_after!=='string'
      ||text.split(change.text_before).length!==2)throw new Error('change_text_anchor_changed');
    holder[key]=text.replace(change.text_before,()=>change.text_after);
    return;
  }
  const had=Object.hasOwn(holder,key);
  if(had!==Object.hasOwn(change,'value_before')||(had&&!same(holder[key],change.value_before)))throw new Error('change_value_changed');
  if(Object.hasOwn(change,'value_after'))holder[key]=structuredClone(change.value_after);
  else if(Array.isArray(holder))throw new Error('change_list_value_removed');
  else delete holder[key];
}

/** A reviewed step the recipe does not hold yet (`added_step`, its id the part's `step`): added once. A step of that id that is
 * not exactly the reviewed one is refused, never overwritten. */
function addStep(steps,part) {
  const step=part.added_step;
  if(!step||typeof step!=='object'||step.id!==part.step||hash(step)!==part.corrected_step_sha256)throw new Error('added_step_differs');
  const found=steps.filter(held=>held.id===part.step);
  if(found.length===1&&hash(found[0])===part.corrected_step_sha256)return false;
  if(found.length)throw new Error('step_changed');
  steps.push(structuredClone(step));
  return true;
}

/** Reviewed changes to a workflow's edges (`edges_changed`, each {before?, after?}): an edge `before` is found exactly once and
 * replaced by `after`, or removed when there is no `after`; an `after` with no `before` is added. A record already applied (every
 * `after` there once, no `before` left) changes nothing; an edge in any other state is refused, and nothing is written. */
function changeEdges(edges,part) {
  const list=part.edges_changed;
  if(!Array.isArray(list)||!list.length||list.some(change=>!change||typeof change!=='object'||(change.before===undefined&&change.after===undefined)))
    throw new Error('edges_changed_required');
  const count=edge=>edges.filter(held=>same(held,edge)).length;
  if(list.every(change=>(change.after===undefined||count(change.after)===1)&&(change.before===undefined||count(change.before)===0)))return false;
  for(const change of list) {
    if(change.after!==undefined&&count(change.after)!==0)throw new Error('edge_changed');
    if(change.before===undefined) {
      edges.push(structuredClone(change.after));
      continue;
    }
    if(count(change.before)!==1)throw new Error('edge_changed');
    const at=edges.findIndex(held=>same(held,change.before));
    if(change.after===undefined)edges.splice(at,1);
    else edges[at]=structuredClone(change.after);
  }
  return true;
}

/** The definition with each step a record names corrected: a record names one step (its fields at the top) or several of one
 * recipe (`steps`, each with its own hashes). A step already corrected is left alone; a step that is neither the reviewed
 * original nor the corrected step is refused, and nothing is written. A part may instead add a reviewed step (`added_step`)
 * or change the workflow's edges (`edges_changed`), each applied once by the same rule. */
export function correctedDefinition(before,rule) {
  const definition=structuredClone(before);
  if(!Array.isArray(definition.steps)||!Array.isArray(definition.edges))throw new Error('definition_shape_changed');
  let changed=false;
  for(const part of rule.steps??[rule]) {
    // `inside` names a workflow the recipe carries in its `uses` (a step of that inline workflow); without it the step is the recipe's own.
    const holders=part.inside===undefined?[definition]:(definition.uses??[]).filter(used=>used?.id===part.inside);
    if(holders.length!==1||!Array.isArray(holders[0].steps))throw new Error('inside_workflow_missing_or_duplicated');
    const {steps,edges}=holders[0];
    if(part.edges_changed!==undefined) {
      if(!Array.isArray(edges))throw new Error('definition_shape_changed');
      changed=changeEdges(edges,part)||changed;
      continue;
    }
    if(part.added_step!==undefined) {
      changed=addStep(steps,part)||changed;
      continue;
    }
    const matches=steps.filter(step=>step.id===part.step);
    if(matches.length!==1)throw new Error('step_missing_or_duplicated');
    const step=matches[0];
    if(hash(step)===part.corrected_step_sha256)continue;
    if(hash(step)!==part.original_step_sha256)throw new Error('step_changed');
    if(part.changes)part.changes.forEach(change=>changeAtPath(step,change));
    else if(part.input_keys_moved_to_context)moveInputKeysToContext(step,part);
    else changeGather(step,part);
    if(hash(step)!==part.corrected_step_sha256)throw new Error('corrected_step_differs');
    changed=true;
  }
  return {changed,definition};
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
