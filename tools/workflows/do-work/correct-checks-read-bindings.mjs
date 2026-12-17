/** Correct only the named steps of one recipe, one reviewed correction record at a time: the unexecuted checks gather program and
 * its input bindings, the input keys a tool step carries that its tool's input schema refuses, moved to its context
 * (`input_keys_moved_to_context`), or reviewed changes at named paths of a step (`changes`: a text replaced once, a value set or
 * removed), a reviewed step added (`added_step`) or removed (`removed_step`), a reviewed inline workflow added to the recipe's
 * `uses` (`added_use`: a loop body or a check reader a reviewed step names), reviewed edges moved, removed or added (`edges_changed`), or reviewed
 * changes to the recipe's input_schema column (`input_schema`, its original and corrected hashes and its changes). A record in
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

/** Replace a unique text at `path` (text_before -> text_after), optionally through a unique `text_through` marker after it.
 * The enclosing reviewed hash covers the whole range, so a shared correction need not copy the original range's private bytes.
 * Values are set, added or removed only when their state matches value_before (omitted means the path holds nothing yet). */
export function changeAtPath(step,change) {
  const path=change.path;
  if(!Array.isArray(path)||!path.length||path.some(key=>typeof key!=='string'||!key))throw new Error('change_path_required');
  // A key reaches into an object by its name and into a list by its position (a whole number written as text, such as the
  // program text of an inline step at config.input.argv.2); a list's value is only ever replaced, never removed. A list grows
  // by one value at its end: the last key is the list's length, with no value_before (a check rule added after the ones a
  // checked step holds, without copying the whole list into the record).
  const reaches=(holder,key)=>holder&&typeof holder==='object'&&Object.hasOwn(holder,key)&&(!Array.isArray(holder)||/^(0|[1-9]\d*)$/.test(key));
  let holder=step;
  for(const key of path.slice(0,-1)) {
    if(!reaches(holder,key))throw new Error('change_path_missing');
    holder=holder[key];
  }
  if(!holder||typeof holder!=='object')throw new Error('change_path_missing');
  const key=path.at(-1);
  const appends=Array.isArray(holder)&&key===String(holder.length)&&!Object.hasOwn(change,'value_before')
    &&!Object.hasOwn(change,'text_before')&&Object.hasOwn(change,'value_after');
  if(appends) {
    holder.push(structuredClone(change.value_after));
    return;
  }
  if(Array.isArray(holder)&&!reaches(holder,key))throw new Error('change_path_missing');
  if(Object.hasOwn(change,'text_before')) {
    const text=holder[key];
    if(typeof text!=='string'||typeof change.text_before!=='string'||!change.text_before||typeof change.text_after!=='string'
      ||text.split(change.text_before).length!==2)throw new Error('change_text_anchor_changed');
    const [prefix,remainder]=text.split(change.text_before);
    let suffix=remainder;
    if(Object.hasOwn(change,'text_through')) {
      const end=change.text_through;
      if(typeof end!=='string'||!end||text.split(end).length!==2||!remainder.includes(end))
        throw new Error('change_text_end_anchor_changed');
      suffix=remainder.slice(remainder.indexOf(end)+end.length);
    }
    holder[key]=prefix+change.text_after+suffix;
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

/** A reviewed inline workflow the recipe does not carry yet in its `uses` (`added_use`, its id the part's `use`): a loop's body
 * or a check's reader that a reviewed step names by definition_id. Added once; a carried workflow of that id that is not exactly
 * the reviewed one is refused, never overwritten (Dec 11 2026: the edit decides each layer in a loop over the kept order). */
function addUse(definition,part) {
  const used=part.added_use;
  if(!used||typeof used!=='object'||used.id!==part.use||hash(used)!==part.corrected_use_sha256)throw new Error('added_use_differs');
  definition.uses??=[];
  const found=definition.uses.filter(held=>held?.id===part.use);
  if(found.length===1&&hash(found[0])===part.corrected_use_sha256)return false;
  if(found.length)throw new Error('use_changed');
  definition.uses.push(structuredClone(used));
  return true;
}

/** A reviewed step the recipe no longer holds (`removed_step: true`, its id the part's `step`, its reviewed bytes as
 * `original_step_sha256`): removed once. A step of that id that is not exactly the reviewed one is refused; a recipe that holds
 * no step of that id was already corrected and changes nothing. Its edges are removed by the same record's `edges_changed`, and
 * correctedDefinition refuses a result whose edges still name a removed step.
 * Dec 10 2026 (wave1-cascade-builder): the content workflow's publish and learn groups moved out of it into leaf workflows that
 * start from the accepted version's row (Brian, Dec 10 2026: one seed "is supposed to go down many branches and leaves ...
 * automatically triggered"); a step left in the row with no edge into it would be a second start step. */
function removeStep(steps,part) {
  if(part.removed_step!==true||typeof part.original_step_sha256!=='string')throw new Error('removed_step_differs');
  const found=steps.filter(held=>held.id===part.step);
  if(!found.length)return false;
  if(found.length!==1||hash(found[0])!==part.original_step_sha256)throw new Error('step_changed');
  steps.splice(steps.indexOf(found[0]),1);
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

/** A record that changes only the recipe's input_schema names no step, edge or added step of its own. */
const schemaOnly=rule=>rule.input_schema!==undefined&&!['step','edges_changed','added_step','removed_step','added_use'].some(key=>Object.hasOwn(rule,key));

/** The recipe's input_schema (the workflow_recipes column wf checks a start's input against) with a record's reviewed
 * `input_schema` part applied: {original_sha256, corrected_sha256, changes}, each change as changeAtPath takes it. A schema
 * already corrected is left alone; one that is neither the reviewed original nor the corrected schema is refused. A record
 * with no `input_schema` part leaves the column as it is.
 * Dec 9 2026 (dec8-e1b): workflow:change-a-computer-row could not start, since wf hands a start's work_place in its input
 * and the schema's additionalProperties false refused it, while wf refuses a run that names no work place. */
export function correctedInputSchema(before,rule) {
  const part=rule.input_schema;
  if(part===undefined)return {changed:false,input_schema:before};
  if(!part||typeof part!=='object'||!Array.isArray(part.changes)||!part.changes.length)throw new Error('input_schema_changes_required');
  if(!before||typeof before!=='object'||Array.isArray(before))throw new Error('input_schema_shape_changed');
  if(hash(before)===part.corrected_sha256)return {changed:false,input_schema:before};
  if(hash(before)!==part.original_sha256)throw new Error('input_schema_changed');
  const schema=structuredClone(before);
  part.changes.forEach(change=>changeAtPath(schema,change));
  if(hash(schema)!==part.corrected_sha256)throw new Error('corrected_input_schema_differs');
  return {changed:true,input_schema:schema};
}

/** The workflows a part runs inside (`starts_only_inside`, a reviewed list of workflow ids): wf refuses a start of the part
 * on its own and holds every later answer of a run of it started on its own (workflow-host part_of). Set once: a definition
 * that already names exactly that list is left alone, one that names another list is refused. */
function setParents(definition,part) {
  const parents=part.starts_only_inside;
  if(!Array.isArray(parents)||!parents.length||parents.some(id=>typeof id!=='string'||!/^workflow:[a-z0-9][a-z0-9:._-]*$/.test(id)))
    throw new Error('starts_only_inside_differs');
  if(definition.starts_only_inside===undefined){definition.starts_only_inside=[...parents];return true;}
  if(same(definition.starts_only_inside,parents))return false;
  throw new Error('starts_only_inside_changed');
}

/** The definition with each step a record names corrected: a record names one step (its fields at the top) or several of one
 * recipe (`steps`, each with its own hashes). A step already corrected is left alone; a step that is neither the reviewed
 * original nor the corrected step is refused, and nothing is written. A part may instead add a reviewed step (`added_step`),
 * remove one (`removed_step`) or change the workflow's edges (`edges_changed`), each applied once by the same rule. */
export function correctedDefinition(before,rule) {
  const definition=structuredClone(before);
  if(!Array.isArray(definition.steps)||!Array.isArray(definition.edges))throw new Error('definition_shape_changed');
  let changed=false;
  const removed=new Map();
  for(const part of rule.steps??(schemaOnly(rule)?[]:[rule])) {
    if(part.starts_only_inside!==undefined) {
      changed=setParents(definition,part)||changed;
      continue;
    }
    if(part.added_use!==undefined) {
      changed=addUse(definition,part)||changed;
      continue;
    }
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
    if(part.removed_step!==undefined) {
      changed=removeStep(steps,part)||changed;
      (removed.get(holders[0])??removed.set(holders[0],new Set()).get(holders[0])).add(part.step);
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
  for(const [holder,ids] of removed)
    if((holder.edges??[]).some(edge=>ids.has(edge?.from)||ids.has(edge?.to)))throw new Error('edge_names_a_removed_step');
  return {changed,definition};
}

/** The ids of the recipe's own steps a corrected definition no longer holds, in their order. */
export const removedStepIds=(before,after)=>{
  const kept=new Set((after.steps??[]).map(step=>step.id));
  return (before.steps??[]).map(step=>step.id).filter(id=>!kept.has(id));
};

export async function applyCorrection({database,by,rule},{sqlRows}={}) {
  if(typeof database!=='string'||!database||typeof by!=='string'||!by)throw new Error('database_and_actor_required');
  if(typeof rule?.name!=='string'||typeof rule.source_key!=='string'||!rule.source_key)throw new Error('correction_record_required');
  sqlRows??=(await import('../read-data/workflow-rows.mjs')).sqlRows;
  const rows=(sql,params)=>sqlRows(sql,params,{setting:{database,command:'trillion',tries:4}});
  const found=rows('select recipe,definition,input_schema,source,source is null as source_is_sql_null,kept_at::text as read_kept_at from public.workflow_recipes where recipe=$1',[rule.recipe]);
  if(found.length!==1)throw new Error('original_recipe_missing');
  const before=found[0],fixed=correctedDefinition(before.definition,rule),schema=correctedInputSchema(before.input_schema,rule);
  const shas={definition_sha256:hash(fixed.definition),...(rule.input_schema===undefined?{}:{input_schema_sha256:hash(schema.input_schema)})};
  if(!fixed.changed&&!schema.changed)return {recipe:rule.recipe,correction:rule.name,changed:false,...shas};
  // Carry the exact timestamp read with this definition; JSON timestamp decoding can lose PostgreSQL microseconds.
  if(typeof before.read_kept_at!=='string'||!before.read_kept_at)throw new Error('original_recipe_read_time_missing');
  const source={...(before.source??{}),[rule.source_key]:{by,
    source_path:`tools/workflows/corrections/${rule.name}.json`,
    why:rule.why,original_definition_sha256:hash(before.definition),
    ...(schema.changed?{original_input_schema_sha256:hash(before.input_schema)}:{})}};
  // input_schema is written only when the record changes it ($6 null keeps the column), and compared as it was read either way.
  // A record that removes steps names each one in the same statement (recipes.removes_steps, read by the owner's trigger
  // refuse_stale_recipe_writes, which refuses a write that drops a step it does not name: Dec 10 2026, wave1-cascade-builder).
  const removing=removedStepIds(before.definition,fixed.definition);
  const named=removing.length?'with named as (select set_config(\'recipes.removes_steps\', $8::text, true) as removes) ':'';
  // Carry the exact timestamp from the same original read as the payload. A later timestamp must never authorize this copy.
  // kept_at::text preserves PostgreSQL microseconds; JSON date serialization can truncate them to milliseconds.
  const readTimeParam=removing.length?9:8;
  const wrote=rows(named+`update public.workflow_recipes set kept_at=set_config('recipes.read_kept_at', $${readTimeParam}::text, true)::timestamptz,definition=$1::jsonb,input_schema=coalesce($6::jsonb,input_schema),source=$2::jsonb where recipe=$3 and definition=$4::jsonb and input_schema is not distinct from $7::jsonb and source is not distinct from $5::jsonb and kept_at=$${readTimeParam}::timestamptz`+(removing.length?' and (select removes from named) is not null':'')+' returning recipe',
    [JSON.stringify(fixed.definition),JSON.stringify(source),rule.recipe,JSON.stringify(before.definition),sourceCompareParam(before),
      schema.changed?JSON.stringify(schema.input_schema):null,before.input_schema==null?null:JSON.stringify(before.input_schema),
      ...(removing.length?[removing.join(',')]:[]),before.read_kept_at]);
  if(wrote.length!==1)throw new Error('original_recipe_changed');
  const read=rows('select recipe,definition,input_schema,source from public.workflow_recipes where recipe=$1',[rule.recipe]);
  if(read.length!==1||!same(read[0].definition,fixed.definition)||!same(read[0].input_schema,schema.input_schema)||!same(read[0].source,source))
    throw new Error('recipe_readback_differs');
  return {recipe:rule.recipe,correction:rule.name,changed:true,...shas,read_back:true};
}

if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const args=process.argv.slice(2);
  if(args.length!==6||args[0]!=='--correction'||args[2]!=='--database'||args[4]!=='--by') {
    process.stderr.write('Use --correction THE_RECORD_NAME --database THE_WORKFLOWS_DATABASE --by THE_ACTUAL_ACTOR.\n');process.exitCode=2;
  } else Promise.resolve().then(()=>applyCorrection({database:args[3],by:args[5],rule:correction(args[1])}))
    .then(answer=>process.stdout.write(JSON.stringify(answer)+'\n'),
      error=>{process.stderr.write(`The original recipe was not confirmed corrected (${error.message}); inspect its current row before retrying.\n`);process.exitCode=1;});
}

