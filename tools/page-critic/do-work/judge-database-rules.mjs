// tools/page-critic/do-work/judge-database-rules.mjs
//
// Purpose
//   Decides a grade_rule whose reading is not a page: a database's own SQL, a media file, or a repository. Each rule is
//   read by the reader its reads.kind names: a rule that names its own SQL (reads.sql) runs that SQL in each database subject
//   and takes each answered row's columns as the values; media-file and repository rules are read by
//   read-values-of-a-subject.mjs (ffprobe values of a file, tracked and untracked bytes of a checkout). Every reading's
//   values go to the one comparison home, judge-words.mjs (measuredFails, measuredCalibration). No rule has code of its
//   own here: a new rule of a known kind is a new row, and a new kind is a new reader there.
//
//   import { judgeDatabaseRules, readThroughSqlHere } from '.../tools/page-critic/do-work/judge-database-rules.mjs';
//   await judgeDatabaseRules({ rubrics: [grade_rule facts with id], subjects: [{ kind: 'database', name } | { kind: 'media-file', path | identity, role? } | { kind: 'repository', path }], readRows })
//   -> { said, findings: [{ rubric, subject, state, says, values }], verdicts, calibration, refused, not_applicable, elapsed_ms }
//   readRows(database, sql) answers the rows as [{column: value}] and throws an error whose `missing_relation` is true when the
//   database does not hold what the SQL names. readThroughSqlHere is the reader that asks tool:run-sql-in-my-database's
//   own entry (sql_here.py) on this computer.
//
//   node judge-database-rules.mjs < { "rubrics": [...], "subjects": [...] }     prints the report as JSON
//
//   import { judgeNamedRules } from '.../judge-database-rules.mjs';
//   await judgeNamedRules({ rules: ['grade_rule:<id>', ...], rules_in, subjects, readRows })
//   -> the report above, plus held (no finding and no refused rule) and problems (each finding's says and each refusal's why)
//   node judge-database-rules.mjs < { "rules": [...], "rules_in": "<database>", "subjects": [...] }     the same as JSON
//   { "rules_of_kind": "media-file" } in place of rules judges every measured grade_rule row whose reads.kind is that kind of subject
//   (so a rule added later as a row judges the next cut too); an owner that keeps none refuses, never passes by judging nothing.
//   This is the entry a workflow step's grade-rule check runs (tools/workflows/recipe-check-kinds.json): it reads each named
//   rule's grade_rule row (things, kind grade_rule) from rules_in itself (a database name, or { credential_name } as a run's
//   store names its held connection), and a named rule this module cannot decide is refused.
//
//   A database subject may carry only: { column, values }: of the rule's reading only the rows whose `column` holds one of
//   `values` are judged (the rows one workflow step kept), and each value no row of the reading holds is a finding, since
//   what was not read cannot be said to keep the rule. An `only` with no values refuses the rule for that subject.
//
// Non-negotiable invariants
//   1. Only a rule that names its own SQL (reads.sql) or whose reads.kind has a reader, and whose fails_when is a measured
//      comparison, is decided here. Any other rule is not this module's: it is left out of every list (page rules belong to judge-words.mjs).
//   2. A rule is trusted only when its comparison gets every known case right (measuredCalibration); otherwise it is
//      listed under refused and decides nothing, never a pass.
//   3. A database that does not hold what the SQL names makes the rule not applicable there, never a pass and never a
//      refusal. Any other error in reading a subject is a refusal of that rule for that subject, with the reader's words.
//   4. A column the database gives as a whole number in text (a count) is a number in the comparison.
//   5. A rule is read only over the subjects of its own kind; a subject of another kind is never read for it.
//   6. A rule named to judgeNamedRules is never left out: no row, or a row this module cannot decide, is a refusal, so a
//      step's enforced check never passes a rule nobody judged.
//   7. A subject's `only` values are each judged or each a finding; a scoped reading never passes by reading nothing.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { measuredCalibration, measuredFails } from './judge-words.mjs';
import { SUBJECT_READERS } from './read-values-of-a-subject.mjs';

const numberOf = value => (typeof value === 'string' && /^-?\d+(\.\d+)?$/.test(value) ? Number(value) : value);
const fill = (template, values) => String(template).replace(/\{(\w+)\}/g, (whole, name) => (values[name] === undefined ? 'not read' : String(values[name])));

// The kind of subject a rule is decided over: a rule that names its own SQL reads databases; any other rule reads the subjects of
// its reads.kind when a reader for that kind exists (read-values-of-a-subject.mjs); a page rule has none and is not this module's.
const subjectKindOf = rule => (typeof rule.reads?.sql === 'string' ? 'database' : rule.reads?.kind in SUBJECT_READERS ? rule.reads.kind : null);
const nameOf = subject => subject.name ?? subject.path ?? subject.identity;

export async function judgeDatabaseRules({ rubrics, subjects, readRows }) {
  const started = performance.now();
  if (!Array.isArray(rubrics)) throw new Error('rubrics is required: the grade_rule rows (their facts, with id)');
  if (!Array.isArray(subjects) || !subjects.length) throw new Error('subjects is required: [{ kind: "database", name } | { kind: "media-file", path, role? } | { kind: "repository", path }]');
  if (typeof readRows !== 'function') throw new Error('readRows is required: (database, sql) answers the rows');
  const report = { findings: [], verdicts: [], calibration: [], refused: [], not_applicable: [] };
  for (const rubric of rubrics) {
    const kind = Array.isArray(rubric.fails_when) ? subjectKindOf(rubric) : null;
    if (!kind) continue;
    const score = measuredCalibration(rubric);
    report.calibration.push({ rubric: rubric.id, decided_by: 'measured', ...score });
    if (!score.passed) { report.refused.push({ rubric: rubric.id, why: score.why }); continue; }
    for (const subject of subjects.filter(one => one.kind === kind)) {
      const only = subject.only;
      if (only !== undefined && !(typeof only?.column === 'string' && only.column && Array.isArray(only.values) && only.values.length)) {
        report.refused.push({ rubric: rubric.id, subject: nameOf(subject), why: 'only must name a column and at least one value of it to judge' });
        continue;
      }
      let rows;
      try { rows = kind === 'database' ? await readRows(subject.name, rubric.reads.sql) : await SUBJECT_READERS[kind](subject); } catch (error) {
        if (error?.missing_relation) report.not_applicable.push({ rubric: rubric.id, subject: nameOf(subject), why: error.message });
        else report.refused.push({ rubric: rubric.id, subject: nameOf(subject), why: String(error?.message ?? error) });
        continue;
      }
      if (only) {
        const wanted = new Set(only.values.map(String));
        rows = rows.filter(row => wanted.has(String(row[only.column])));
        const read = new Set(rows.map(row => String(row[only.column])));
        for (const value of [...wanted].filter(one => !read.has(one))) {
          const says = `${value}: no row of ${rubric.id}'s reading of ${nameOf(subject)} holds it as ${only.column}, so it is not judged`;
          report.verdicts.push({ rubric: rubric.id, subject: nameOf(subject), state: says, decided_by: 'measured', accepted: false });
          report.findings.push({ rubric: rubric.id, subject: nameOf(subject), state: says, decided_by: 'measured', accepted: false, says, values: { [only.column]: value } });
        }
      }
      for (const row of rows) {
        const values = { subject: nameOf(subject), ...(kind === 'database' ? { database: subject.name } : {}), ...Object.fromEntries(Object.entries(row).map(([name, value]) => [name, numberOf(value)])) };
        const accepted = !measuredFails(rubric, values);
        const verdict = { rubric: rubric.id, subject: values.subject, state: fill(rubric.state ?? rubric.says, values), decided_by: 'measured', accepted };
        report.verdicts.push(verdict);
        if (!accepted) report.findings.push({ ...verdict, says: fill(rubric.says, values), values });
      }
    }
  }
  report.elapsed_ms = Math.round(performance.now() - started);
  report.said = `${report.findings.length} finding(s) in ${report.verdicts.length} reading(s); ${report.refused.length} refused, ${report.not_applicable.length} not applicable.`;
  return report;
}

// The named grade_rule rows, read from their owner's database (rules_in), judged over the subjects; a named rule with no
// row, or one this module does not decide (no calibration entry after judging), is refused by name.
const RULE_ROWS = "SELECT id, facts FROM things WHERE kind = 'grade_rule' AND id = ANY($1::text[])";
// Every measured grade_rule row whose reading is of one kind of subject (`rules_of_kind`: media-file, repository): a step that
// judges what it made by the kind of thing it made names no rule, so a rule added later as a row judges it too.
const RULE_ROWS_OF_KIND = "SELECT id, facts FROM things WHERE kind = 'grade_rule' AND facts->'reads'->>'kind' = $1 AND facts->>'decided_by' = 'measured' ORDER BY id";
export async function judgeNamedRules({ rules: named, rules_of_kind, rules_in, subjects, readRows }) {
  const ofKind = rules_of_kind !== undefined;
  if (ofKind ? typeof rules_of_kind !== 'string' || !rules_of_kind || named !== undefined : !Array.isArray(named) || !named.length || !named.every(rule => typeof rule === 'string' && rule)) {
    throw new Error('rules is required: the grade_rule ids to judge, or rules_of_kind alone: the kind of subject whose measured rules to judge');
  }
  const heldBy = typeof rules_in?.credential_name === 'string' && rules_in.credential_name;
  if (!(typeof rules_in === 'string' && rules_in) && !heldBy) throw new Error('rules_in is required: the database that keeps the grade_rule rows, by name or as { credential_name }');
  const rows = await readRows(rules_in, ofKind ? RULE_ROWS_OF_KIND : RULE_ROWS, [ofKind ? rules_of_kind : named]);
  const found = new Map(rows.map(row => [row.id, { ...(typeof row.facts === 'string' ? JSON.parse(row.facts) : row.facts), id: row.id }]));
  const rules = ofKind ? [...found.keys()] : named;
  const report = await judgeDatabaseRules({ rubrics: rules.filter(rule => found.has(rule)).map(rule => found.get(rule)), subjects, readRows });
  for (const rule of rules) {
    if (!found.has(rule)) report.refused.push({ rubric: rule, why: `${heldBy || rules_in} keeps no grade_rule row ${rule}` });
    else if (!report.calibration.some(one => one.rubric === rule)) report.refused.push({ rubric: rule, why: `${rule} names no SQL or reader of a kind this judge reads, or no measured fails_when, so it is not judged here` });
  }
  if (ofKind && !rules.length) report.refused.push({ rubric: `rules of ${rules_of_kind}`, why: `${heldBy || rules_in} keeps no measured grade_rule row that reads a ${rules_of_kind}, so nothing was judged` });
  report.held = report.findings.length === 0 && report.refused.length === 0;
  report.problems = [...report.findings.map(finding => finding.says), ...report.refused.map(one => `${one.rubric}${one.subject ? ` (${one.subject})` : ''} refused: ${one.why}`)];
  report.said = `${report.findings.length} finding(s) in ${report.verdicts.length} reading(s); ${report.refused.length} refused, ${report.not_applicable.length} not applicable.`;
  return report;
}

// The reader for this computer: one request to the SQL tool's own entry, answered as {"result": {rows}} or {"error"}.
const SQL_HERE = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'run-sql-in-my-database', 'do-work', 'sql_here.py');
const MISSING_RELATION = /does not exist|undefined_table|undefined table/i;
export function readThroughSqlHere(database, sql, params) {
  return new Promise((resolve, reject) => {
    const named = typeof database?.credential_name === 'string' ? { credential_name: database.credential_name } : { database };
    const child = spawn('python3', ['-I', SQL_HERE, '--answer', JSON.stringify({ ...named, sql, ...(params ? { params } : {}) })], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('error', reject);
    child.on('close', () => {
      let answer;
      try { answer = JSON.parse(out); } catch { return reject(new Error(err.trim() || 'the SQL tool answered nothing')); }
      if (answer.error) {
        const words = typeof answer.error === 'string' ? answer.error : JSON.stringify(answer.error);
        return reject(Object.assign(new Error(words), { missing_relation: MISSING_RELATION.test(words) }));
      }
      resolve(answer.result?.rows ?? []);
    });
  });
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { rubrics, rules, rules_of_kind, rules_in, subjects } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const report = rules || rules_of_kind ? await judgeNamedRules({ rules, rules_of_kind, rules_in, subjects, readRows: readThroughSqlHere }) : await judgeDatabaseRules({ rubrics, subjects, readRows: readThroughSqlHere });
  process.stdout.write(`${JSON.stringify(report, null, 1)}\n`);
}
