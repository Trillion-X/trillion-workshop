// tools/workflows/test/question-link-is-a-filled-verified-pattern.test.mjs
// workflow:answer-a-question-before-it-reaches-the-person builds its question's deep link from a deep_link_patterns row, filling every
// {name} from the caller's link_values, and sends only a link whose row is verified, that is https and that has no {name} left.
// Known bad (Dec 15 2026, run 1797273027-25976314088000): check-link read output.rows.0.link_verified of a build-action that found
// no row, and the run failed with binding-missing instead of ending at ended-no-verified-link.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { changeAtPath, correction, hash } from '../do-work/correct-checks-read-bindings.mjs';

const record = correction('question-link-is-a-filled-verified-pattern');
const part = id => record.steps.find(step => step.step === id);
const credential = { $kind: 'binding', select: { from: 'input', path: 'store.credential_name' } };
// The two steps exactly as the live row held them before this record.
const original = {
  'build-action': { id: 'build-action', kind: 'ask', config: { name: 'tool:run-sql-in-my-database', context: { step_id: 'build-action', title: 'Build the deep link for the action and check its pattern is verified' },
    input: { sql: part('build-action').changes[0].value_before, params: part('build-action').changes[1].value_before, credential_name: credential } } },
  'check-link': { id: 'check-link', kind: 'ask', config: { name: 'tool:run-sql-in-my-database', context: { step_id: 'check-link', title: "Check the built link's pattern is verified" },
    input: { sql: part('check-link').changes[0].value_before, params: part('check-link').changes[1].value_before, credential_name: credential } } },
};
const corrected = id => { const step = structuredClone(original[id]); part(id).changes.forEach(change => changeAtPath(step, change)); return step; };

test('the record changes only the two steps it names, once', () => {
  assert.equal(record.recipe, 'workflow:answer-a-question-before-it-reaches-the-person');
  for (const id of ['build-action', 'check-link']) {
    for (const key of ['original_step_sha256', 'corrected_step_sha256']) assert.match(part(id)[key], /^[0-9a-f]{64}$/);
    assert.equal(hash(corrected(id)), part(id).corrected_step_sha256);
    assert.throws(() => part(id).changes.forEach(change => changeAtPath(corrected(id), change)), /change_value_changed/, 'a second apply is refused');
  }
  const reads = corrected('check-link').config.input.params[0];
  assert.equal(reads.select.path, 'output.rows', 'check-link reads the rows build-action returned, never a field of a row that may not be there');
  assert.equal(JSON.stringify(record).includes('"omit_if_missing":true,"select":{"from":"steps"'), false, 'no missing verification is hidden');
});

test('the link is built from every value and verified only when its row is verified and nothing is left unfilled', async () => {
  const db = new PGlite();
  await db.exec(`create table deep_link_patterns (id text primary key, site text, action text, url_template text, target_label text, check_kind text,
    check_evidence text, link_verified boolean, button_verified boolean, verified_at timestamptz);
    insert into deep_link_patterns (id, url_template, target_label, link_verified, button_verified) values
      ('trillion-x-pursuits:review-a-version', 'https://app.trillionxpursuits.com/?screen=review&piece={piece}&ref={ref}', 'Review', true, false),
      ('namecheap:advanced-dns', 'https://ap.www.namecheap.com/domains/domaincontrol/{domain}/advancedns', 'Advanced DNS', true, false),
      ('not-checked', 'https://example.com/{piece}', 'Not checked', false, false);`);
  const build = async (pattern, domain, values) => (await db.query(corrected('build-action').config.input.sql, [pattern, domain, JSON.stringify(values ?? null)])).rows;
  const verified = async rows => (await db.query(corrected('check-link').config.input.sql, [JSON.stringify(rows)])).rows[0].verified;
  const ref = '1f:28ccd04bd299e811674760458e5d4d146cf39b8668359fd411f5adb753a000eb';
  const review = await build('trillion-x-pursuits:review-a-version', null, { piece: 'dec04-forehand-start-the-racket-throw-behind-you', ref });
  assert.equal(review[0].url, `https://app.trillionxpursuits.com/?screen=review&piece=dec04-forehand-start-the-racket-throw-behind-you&ref=${ref}`);
  assert.equal(await verified(review), true);
  assert.equal(await verified(await build('trillion-x-pursuits:review-a-version', null, { piece: 'x' })), false, 'a {ref} left unfilled');
  assert.equal(await verified(await build('trillion-x-pursuits:review-a-version', null, null)), false, 'no values at all');
  assert.equal(await verified(await build('no-such-pattern', null, null)), false, 'the run of Dec 15: no row is not verified, and nothing fails');
  assert.equal(await verified(await build('not-checked', null, { piece: 'x' })), false, 'a pattern nobody checked');
  const dns = await build('namecheap:advanced-dns', 'example.com', null);
  assert.equal(dns[0].url, 'https://ap.www.namecheap.com/domains/domaincontrol/example.com/advancedns');
  assert.equal(await verified(dns), true, 'the {domain} road works as before');
  assert.equal(await verified(await build('namecheap:advanced-dns', null, null)), false, 'a {domain} with no domain leaves no link');
  await db.close();
});
