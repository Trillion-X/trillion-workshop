// tools/better-auth-official/test/policy-pages.test.mjs
//
// /terms and /privacy are drawn from the site's own words (settings.site.policy), never from this tool's files: a site that gives
// them gets both pages with its words, escaped; a site that gives none gets no page at either address.
import { tempFolder } from '../../../test-helpers/temp-folder.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const given = JSON.parse(readFileSync(new URL('../settings.json', import.meta.url), 'utf8'));
const policy = {
  terms: { title: 'Example terms', description: 'The terms for Example.', sections: [{ heading: 'Who runs it', body: 'Example Co runs it.\n\nSecond <b>paragraph</b>.' }] },
  privacy: { title: 'What we keep', description: 'What Example keeps.', sections: [{ heading: 'Sign-in', body: 'Your email.' }] },
};
const scratchDir = tempFolder(join(tmpdir(), 'policy-pages-test-'));
writeFileSync(join(scratchDir, 'settings.json'), JSON.stringify({ ...given, site: { ...given.site, policy } }));
process.env.BETTER_AUTH_SETTINGS = join(scratchDir, 'settings.json');
const { pageAnswer } = await import('../pages.mjs');

test('/terms and /privacy are drawn from the site\'s own words, escaped, with a way back to sign in', () => {
  const terms = pageAnswer('/terms');
  assert.equal(terms.status, 200);
  const html = terms.body.toString();
  assert.match(html, /<title>Example terms<\/title>/);
  assert.match(html, /<h2 class="page-item-heading">Who runs it<\/h2>/);
  assert.match(html, /<p class="page-body">Example Co runs it\.<\/p><p class="page-body">Second &lt;b&gt;paragraph&lt;\/b&gt;\.<\/p>/);
  assert.doesNotMatch(html, /<b>paragraph/);
  assert.match(html, /href="\/sign-in"/);
  const privacy = pageAnswer('/privacy');
  assert.equal(privacy.status, 200);
  assert.match(privacy.body.toString(), /<h1 class="page-heading">What we keep<\/h1>/);
});

test('a site that gives no policy words gets no page at either address', () => {
  const pagesPath = fileURLToPath(new URL('../pages.mjs', import.meta.url));
  const run = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { pageAnswer } = await import(${JSON.stringify(pagesPath)}); console.log(JSON.stringify([pageAnswer('/terms'), pageAnswer('/privacy')].map(answer => answer === null)));`],
  { env: { ...process.env, BETTER_AUTH_SETTINGS: '' }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.trim(), '[true,true]');
});

test('sign-in links only policy pages that this site answers and claims agreement only when terms exist', () => {
  const pagesPath = fileURLToPath(new URL('../pages.mjs', import.meta.url));
  const cases = [
    { name: 'none', policy: null, paths: [] },
    { name: 'empty', policy: {}, paths: [] },
    { name: 'incomplete', policy: { terms: { title: 'Terms' }, privacy: { description: 'Privacy' } }, paths: [] },
    { name: 'terms', policy: { terms: policy.terms }, paths: ['/terms'] },
    { name: 'privacy', policy: { privacy: policy.privacy }, paths: ['/privacy'] },
    { name: 'both', policy, paths: ['/terms', '/privacy'] },
  ];
  for (const entry of cases) {
    const settingsPath = join(scratchDir, `${entry.name}.json`);
    writeFileSync(settingsPath, JSON.stringify({ ...given, site: { ...given.site, policy: entry.policy } }));
    const run = spawnSync(process.execPath, ['--input-type=module', '-e',
      `const { pageAnswer } = await import(${JSON.stringify(pagesPath)});
      const html = pageAnswer('/sign-in').body.toString();
      const paths = [...html.matchAll(/href="(\\/(?:terms|privacy))"/g)].map(match => match[1]);
      console.log(JSON.stringify({ html, paths, statuses: paths.map(path => pageAnswer(path)?.status ?? null) }));`],
    { env: { ...process.env, BETTER_AUTH_SETTINGS: settingsPath }, encoding: 'utf8' });
    assert.equal(run.status, 0, `${entry.name}: ${run.stderr}`);
    const answer = JSON.parse(run.stdout);
    assert.deepEqual(answer.paths, entry.paths, `${entry.name}: sign-in names exactly the available policies`);
    assert.ok(answer.statuses.every(status => status === 200), `${entry.name}: every policy link answers its page`);
    assert.equal(answer.html.includes('By continuing you agree'), entry.paths.includes('/terms'), `${entry.name}: agreement names actual terms`);
    assert.doesNotMatch(answer.html, /\{\{/, `${entry.name}: no undrawn placeholder`);
    if (entry.name === 'both') assert.match(answer.html, /By continuing you agree to the <a[^>]*>Terms<\/a> and <a[^>]*>What we keep<\/a>\./);
  }
});
