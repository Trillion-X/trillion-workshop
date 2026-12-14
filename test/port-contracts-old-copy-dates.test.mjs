// A port contract promises its old copy leaves within the rules' old_copy_days_at_most days of its baseline. The root test
// (every-feature-file-has-a-port-contract.test.mjs) refuses a contract whose deleted_by is later, but it reads every commit since
// the rules began and takes minutes; this one reads each contract file once, so a late date is found in a second.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from '../test-helpers/tool-rows.mjs';

const DAY_MS = 24 * 60 * 60 * 1000;
const rules = JSON.parse(readFileSync(join(root, 'ports/feature-files.json'), 'utf8'));
const matches = new RegExp(rules.contracts_match);

test(`every port contract's old copy is due within ${rules.old_copy_days_at_most} days of its baseline`, () => {
  const files = execFileSync('git', ['-C', root, 'ls-files', '-z', '--', 'tools'], { encoding: 'utf8', maxBuffer: 2 ** 26 })
    .split('\0').filter((path) => matches.test(path));
  assert.ok(files.length > 0, 'the contracts_match rule must find the port contracts');
  const late = [];
  for (const path of files) {
    const contract = JSON.parse(readFileSync(join(root, path), 'utf8'));
    const recorded = Date.parse(contract?.baseline?.recorded_at ?? '');
    if (!Number.isFinite(recorded)) continue;
    for (const source of Array.isArray(contract.sources) ? contract.sources : []) {
      const due = Date.parse(source?.old_copy?.deleted_by ?? '');
      if (Number.isFinite(due) && due - recorded > rules.old_copy_days_at_most * DAY_MS) {
        late.push(`${path}: ${source.path} is due ${source.old_copy.deleted_by}, baseline ${contract.baseline.recorded_at}`);
      }
    }
  }
  assert.deepEqual(late, [], `\n${late.join('\n')}\n\nThe old copy leaves within ${rules.old_copy_days_at_most} days of baseline.recorded_at.`);
});
