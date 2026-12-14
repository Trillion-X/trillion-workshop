// Read-only prewrite validation: apply the committed correction in memory and judge the complete graph locally.
// No oversized definition is sent through the public tool transport and no production row is written.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { accountDatabase, computerSettings, nativeAsk } from '../do-work/correct-a-stored-step-on-this-computer.mjs';
import { correctedDefinition, correctedInputSchema, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';
import { checkStoredRows } from '../../check-stored-workflow-rows/do-work/check-stored-workflow-rows.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const [commit, output, ...extra] = process.argv.slice(2);
const ruleName = 'content-script-reference-completion-after-review';
const validatorRecipe = 'workflow:check-every-stored-workflow-row-every-day';
const marks = row => ({ definition: row.definition_md5, input_schema: row.input_schema_md5, source: row.source_md5, kept_at: row.read_kept_at });
let result;
try {
  if (!/^[0-9a-f]{40}$/.test(commit ?? '') || !isAbsolute(output ?? '') || extra.length) throw new Error('Exact reviewed commit and absolute proof output are required.');
  assert.equal(execFileSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), commit);
  const ask = nativeAsk();
  const database = accountDatabase(ask, computerSettings());
  const read = (sql, params) => {
    if (!/^select\b/i.test(sql)) throw new Error('This validation helper only reads the canonical owner.');
    const reply = ask({ database, sql, params });
    if (reply.error || !Array.isArray(reply.result?.rows)) throw new Error('The existing SQL owner did not confirm this read.');
    return reply.result.rows;
  };
  const rule = correction(ruleName);
  const markSql = 'md5(definition::text) as definition_md5,md5(input_schema::text) as input_schema_md5,md5(source::text) as source_md5,kept_at::text as read_kept_at';
  const found = read(`select recipe,definition,input_schema,${markSql} from public.workflow_recipes where recipe=$1`, [rule.recipe]);
  if (found.length !== 1) throw new Error('The canonical content recipe is missing or ambiguous.');
  const before = found[0];
  const declared = read('select wakes from public.workflow_recipes where recipe=$1', [validatorRecipe]);
  if (declared.length !== 1) throw new Error('The existing daily validation owner is missing or ambiguous.');
  const programs = [...new Set((declared[0].wakes ?? []).filter(wake => wake.switched_on === true)
    .flatMap(wake => wake.input?.judge_with ?? []).map(judge => judge.wf)
    .filter(program => typeof program === 'string' && isAbsolute(program) && existsSync(program)))];
  if (programs.length !== 1) throw new Error('The current daily validation owner does not name one available native wf program on this computer.');
  const fixed = correctedDefinition(before.definition, rule);
  const schema = correctedInputSchema(before.input_schema, rule);
  const proofFolder = dirname(output);
  writeFileSync(join(proofFolder, 'canonical-graph-before.json'), JSON.stringify(before.definition) + '\n', { flag: 'wx', mode: 0o600 });
  writeFileSync(join(proofFolder, 'canonical-graph-candidate.json'), JSON.stringify(fixed.definition) + '\n', { flag: 'wx', mode: 0o600 });
  const judged = await checkStoredRows({
    judge_with: [{ label: 'current configured native workflow engine', wf: programs[0], repo: root, commit }],
    keep_folder: join(proofFolder, 'canonical-graph-judgements'),
    answer_paths: true, width: 1,
    rows: [
      { place: 'canonical baseline', recipe: rule.recipe, definition: before.definition },
      { place: 'reviewed in-memory correction', recipe: rule.recipe, definition: fixed.definition },
    ],
  });
  const after = read(`select ${markSql} from public.workflow_recipes where recipe=$1`, [rule.recipe]);
  const unchanged = after.length === 1 && isDeepStrictEqual(marks(after[0]), marks(before));
  const candidate = judged.rows?.find(row => row.place === 'reviewed in-memory correction');
  const passed = candidate?.pass === true && unchanged && judged.judged_by?.length === 1 && Boolean(judged.judged_by[0].wf_blake3);
  const { name: _name, ...rawRule } = rule;
  result = { protocol: 'reference-template-canonical-graph/1', read_only: true, production_mutation: false,
    source_commit: commit, recipe: rule.recipe, correction: ruleName, rule_sha256: hash(rawRule),
    before: marks(before), before_definition_sha256: hash(before.definition),
    candidate_definition_sha256: hash(fixed.definition), candidate_input_schema_sha256: hash(schema.input_schema),
    correction_changed_graph: fixed.changed, canonical_row_unchanged_after: unchanged, passed, judged,
    scope: 'The existing native wf check owner compiles the complete parent and every nested uses workflow, and its existing answer-path owner reads this commit\'s tool cards. No workflow step, wake effect, claim, approval or production mutation is executed.' };
  writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  process.stdout.write(JSON.stringify(result) + '\n');
  if (!passed) process.exitCode = 1;
} catch (error) {
  result = { protocol: 'reference-template-canonical-graph/1', read_only: true, production_mutation: false, passed: false,
    source_commit: commit, error: String(error.message).slice(0, 3000) };
  if (isAbsolute(output ?? '')) try { writeFileSync(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); } catch { /* Preserve the original proof. */ }
  process.stderr.write(JSON.stringify(result) + '\n');
  process.exitCode = 1;
}
