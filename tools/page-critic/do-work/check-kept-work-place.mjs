// The keeper's existing work-place check, using its declared SQL owner.
// The rule rows and comparison still belong to judge-database-rules.mjs.
// This adapter writes nothing and never starts, answers or repeats a workflow.
import { pathToFileURL } from 'node:url';

const text = value => typeof value === 'string' && value.length > 0 && !/[\0\r\n]/.test(value);
const same = (left, right) => JSON.stringify(left) === JSON.stringify(right);

export function checkedRequest(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || !text(input.database) || !text(input.rules_in)
      || !Array.isArray(input.rules) || !input.rules.length
      || !input.rules.every(rule => text(rule) && rule.startsWith('grade_rule:') && rule.length > 11)
      || new Set(input.rules).size !== input.rules.length
      || ['id', 'identity'].some(key => input[key] != null && !text(input[key]))
      || Object.keys(input).some(key => !['database', 'rules_in', 'rules', 'id', 'identity'].includes(key))) {
    throw new Error('The work-place check needs the kept database, its id or identity when one was kept, and the named rules in their own database.');
  }
  return input;
}

export function rowsThroughOwner(door) {
  return async (database, sql, params = []) => {
    const answer = await door.run('tool:run-sql-in-my-database', {
      database, sql, params, statement_timeout_ms: 120000,
    });
    if (!answer || !Array.isArray(answer.rows) || answer.error) {
      throw new Error('The SQL owner did not return complete rows for the work-place check.');
    }
    return answer.rows;
  };
}

export async function checkKeptWorkPlace(input, { readRows, judge }) {
  const request = checkedRequest(input);
  if (!request.id && !request.identity) {
    return { checked: false, why: 'this run kept no bytes and no row, so no place was recorded' };
  }
  const selector = request.id ? 'id' : 'identity';
  const value = request.id ?? request.identity;
  const kept = await readRows(request.database,
    `SELECT COALESCE(jsonb_agg(id), '[]'::jsonb) AS ids FROM things WHERE ${selector} = $1 AND facts->>'source_path' IS NOT NULL`, [value]);
  if (kept.length !== 1 || !Array.isArray(kept[0]?.ids) || !kept[0].ids.every(text)) {
    throw new Error('The SQL owner did not return the kept things whose source path is recorded.');
  }
  const ids = kept[0].ids;
  if (!ids.length) {
    return { checked: false, why: 'the kept thing records no path it was made at; the rules read only a recorded path' };
  }
  const rows = await readRows(request.rules_in,
    "SELECT COALESCE(jsonb_agg(facts), '[]'::jsonb) AS rules FROM things WHERE kind = 'grade_rule' AND state = 'active' AND id = ANY($1::text[])", [request.rules]);
  if (rows.length !== 1 || !Array.isArray(rows[0]?.rules)) {
    throw new Error('The SQL owner did not return the active work-place rule rows.');
  }
  const rules = rows[0].rules;
  const want = request.rules.map(rule => rule.slice(rule.indexOf(':') + 1)).sort();
  const have = rules.map(rule => rule?.id).sort();
  if (!same(have, want)) {
    throw new Error('work-place check: the active rules read from ' + request.rules_in + ' were ' + JSON.stringify(have)
      + ', not ' + JSON.stringify(want) + '; refusing rather than passing unjudged');
  }
  const report = await judge({ rubrics: rules, subjects: [{ kind: 'database', name: request.database }], readRows });
  if (!report || !['calibration', 'refused', 'findings', 'verdicts'].every(key => Array.isArray(report[key]))) {
    throw new Error('work-place check: the existing judge did not return a complete report');
  }
  const decided = report.calibration.map(one => one.rubric).sort();
  const refused = report.refused.filter(one => want.includes(one.rubric));
  const mine = report.findings.filter(one => ids.includes(one.values?.name));
  if (!same(decided, want) || refused.length) {
    throw new Error('work-place check: a rule was not decided (decided ' + JSON.stringify(decided)
      + ', refused ' + JSON.stringify(refused) + ')');
  }
  if (mine.length) throw new Error('work-place check: refused. ' + mine.map(one => one.says).join(' | '));
  return { checked: true, things: ids, rules: want, readings: report.verdicts.length, findings: 0, elapsed_ms: report.elapsed_ms };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    let raw = '';
    for await (const chunk of process.stdin) {
      raw += chunk;
      if (Buffer.byteLength(raw, 'utf8') > 65536) throw new Error('The work-place check request is too large.');
    }
    const request = checkedRequest(JSON.parse(raw));
    const [{ openRecordsDoor }, { judgeDatabaseRules }] = await Promise.all([
      import('../../records-door/read-data/records-door.mjs'),
      import('./judge-database-rules.mjs'),
    ]);
    const result = await checkKeptWorkPlace(request, { readRows: rowsThroughOwner(openRecordsDoor()), judge: judgeDatabaseRules });
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch (error) {
    console.error(String(error?.message ?? error));
    process.exitCode = 1;
  }
}
