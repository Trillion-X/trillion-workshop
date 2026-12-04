// A published copy (a record line naming `projection`): the Workshop's copy of a tool its source publishes through the
// source's own projection (tools/published-tools.json and source-projection/workshop.mjs). A source change comes to the copy
// in the copy's words, a copy's edit goes back to the source in the source's words, and a change on both sides of one line
// is refused on both roads.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileDigest, identityOfDigests } from '../../content-identity/read-data/manifest.mjs';
import { scratch } from '../../add-a-tool-to-a-project/test/fixtures.ts';
import { apply, plan, propose } from '../do-work/sync.ts';
import { commitUpstream, git, makeUpstream, refsOf } from './fixtures.ts';

const name = 'example-screen';
const folder = `tools/${name}`;
const file = 'show/card.mjs';
const path = `${folder}/${file}`;
const request = 'trillion-workshop/tools/ui/show/controls.mjs';
const placed = '../../ui/show/controls.mjs';
const list = 'tools/published-tools.json';
const raw = [
  `import { mount } from '${request}';`, '', '', '',
  'const sourceLabel = "First owner";', '', '', '',
  'export const render = () => mount(sourceLabel, "Open");', '',
].join('\n');
const inCopy = (text: string) => text.replace(request, placed);
const manifest = JSON.stringify({
  repository: 'https://example.test/workshop.git', revision: '0'.repeat(40),
  package: 'trillion-workshop', paths: ['tools/ui/show/controls.mjs'], test_paths: [],
});
const published = JSON.stringify({
  projection: 'tools/notice-when-something-shows-up/source-projection/workshop.mjs',
  kinds: ['.mjs'], source_only: ['source-projection'], test_folders: ['test'], tools: [{ folder }],
});

/** A source publishing one tool, and a Workshop holding its projected copy with a record line that names the projection. */
function copies() {
  const source = makeUpstream({ [path]: raw, [`${folder}/workshop-imports.json`]: manifest,
    [`${folder}/source-projection/only-here.mjs`]: 'export const kept = 1;\n', [list]: published });
  const files = { [file]: fileDigest(Buffer.from(inCopy(raw))) };
  const line = { at: folder, from: { repo: source.bare, path: folder, commit: source.commit }, synced: true,
    projection: { list }, source: { repo: source.bare, path: folder }, copied_at_commit: source.commit,
    copied_at_files_blake3: identityOfDigests(files), files, needs_tools: [], executable_files: [] };
  const record = `${JSON.stringify({ _what: 'Where each copied tool folder of this project lives.', tools: { [name]: line } }, null, 2)}\n`;
  const workshop = makeUpstream({ [path]: inCopy(raw), 'tools/where-each-tool-comes-from.json': record,
    'tools/ui/show/controls.mjs': 'export const mount = (...words) => words.join(" ");\n' });
  return { source, workshop, state: scratch('published-copy') };
}

test('a source change reaches the published copy in its own words, and its record line advances', async () => {
  const { source, workshop, state } = copies();
  const next = commitUpstream(source, { [path]: raw.replace('First owner', 'New owner'),
    [`${folder}/source-projection/only-here.mjs`]: 'export const kept = 2;\n' });
  const planned = await plan({ state, repo: workshop.bare });
  assert.equal(planned.tools[name].state, 'upstream-only', JSON.stringify(planned));
  assert.deepEqual(planned.tools[name].files, { [file]: 'upstream-only' });
  const done = await apply({ state, repo: workshop.bare, plan: planned });
  assert.equal(done.waiting.length, 1, JSON.stringify(done));
  const [waiting] = done.waiting;
  assert.equal(waiting.branch, `sync/upstream/${name}/${next}`);
  assert.equal(git(workshop.bare, 'show', `${waiting.commit}:${path}`), inCopy(raw.replace('First owner', 'New owner')).trim());
  assert.equal(git(workshop.bare, 'ls-tree', '-r', '--name-only', waiting.commit, '--', folder), path);
  const line = JSON.parse(git(workshop.bare, 'show', `${waiting.commit}:tools/where-each-tool-comes-from.json`)).tools[name];
  assert.equal(line.copied_at_commit, next);
  assert.deepEqual(line.projection, { list });
  assert.deepEqual(line.files, { [file]: fileDigest(Buffer.from(inCopy(raw.replace('First owner', 'New owner')))) });
  assert.equal(refsOf(workshop.bare)['refs/heads/main'], workshop.commit);
});

test('an edit made in the published copy is offered to its source in the source\'s words', async () => {
  const { source, workshop, state } = copies();
  const edited = commitUpstream(workshop, { [path]: inCopy(raw).replace('Open', 'Show balance') });
  const planned = await plan({ state, repo: workshop.bare });
  assert.equal(planned.tools[name].state, 'project-only', JSON.stringify(planned));
  const sourceTip = commitUpstream(source, { [path]: raw.replace('First owner', 'New owner') });
  const proposal = await propose({ state, repo: workshop.bare, tool: name, project_commit: edited,
    source_repo: source.bare, source_branch: 'main', paths: [file] });
  assert.equal(proposal.state, 'proposed', JSON.stringify(proposal));
  if (proposal.state !== 'proposed') return;
  assert.equal(proposal.base, sourceTip);
  assert.equal(git(source.bare, 'show', `${proposal.commit}:${path}`), raw.replace('First owner', 'New owner').replace('Open', 'Show balance').trim());
  assert.equal(refsOf(source.bare)['refs/heads/main'], sourceTip);
  assert.deepEqual(await propose({ state, repo: workshop.bare, tool: name, project_commit: edited,
    source_repo: source.bare, source_branch: 'main', paths: [file] }), { ...proposal, created: false });
});

test('an edit made on the line after a request the projection wrote goes back to the source with the source\'s request', async () => {
  const { source, workshop, state } = copies();
  const beside = (text: string, request: string) => text.replace(`'${request}';\n`, `'${request}';\n// The controls are the shared screen parts.\n`);
  const edited = commitUpstream(workshop, { [path]: beside(inCopy(raw), placed) });
  const proposal = await propose({ state, repo: workshop.bare, tool: name, project_commit: edited,
    source_repo: source.bare, source_branch: 'main', paths: [file] });
  assert.equal(proposal.state, 'proposed', JSON.stringify(proposal));
  if (proposal.state !== 'proposed') return;
  assert.equal(git(source.bare, 'show', `${proposal.commit}:${path}`), beside(raw, request).trim());
});

test('a copy\'s new request of another Workshop file goes back as the source\'s import name, declared in its manifest', async () => {
  // Dec 4 2026: a Workshop edit to add-a-tool's runtime-closure.test.ts added `../../content-identity/read-data/manifest.mjs`,
  // and the proposal carried the relative request to a source that holds no such file.
  const { source, workshop, state } = copies();
  const added = `import { other } from '../../ui/show/other.mjs';\n`;
  const testFile = 'test/card.test.mjs';
  const edited = commitUpstream(workshop, { [path]: added + inCopy(raw),
    [`${folder}/${testFile}`]: `import { identityOfDigests } from '../../content-identity/read-data/manifest.mjs';\nexport const named = identityOfDigests;\n` });
  const proposal = await propose({ state, repo: workshop.bare, tool: name, project_commit: edited,
    source_repo: source.bare, source_branch: 'main', paths: [file, testFile] });
  assert.equal(proposal.state, 'proposed', JSON.stringify(proposal));
  if (proposal.state !== 'proposed') return;
  const named = (target: string) => `${'trillion-workshop'}/${target}`;
  assert.equal(git(source.bare, 'show', `${proposal.commit}:${path}`), (`import { other } from '${named('tools/ui/show/other.mjs')}';\n` + raw).trim());
  assert.match(git(source.bare, 'show', `${proposal.commit}:${folder}/${testFile}`), /from 'trillion-workshop\/tools\/content-identity\/read-data\/manifest\.mjs'/u);
  const declared = JSON.parse(git(source.bare, 'show', `${proposal.commit}:${folder}/workshop-imports.json`));
  assert.deepEqual([declared.paths, declared.test_paths], [['tools/ui/show/controls.mjs', 'tools/ui/show/other.mjs'], ['tools/content-identity/read-data/manifest.mjs']]);
});

test('one line changed in both copies is refused on both roads and moves no branch', async () => {
  const { source, workshop, state } = copies();
  commitUpstream(source, { [path]: raw.replace('"Open"', '"Source title"') });
  const edited = commitUpstream(workshop, { [path]: inCopy(raw).replace('"Open"', '"Workshop title"') });
  const before = { source: refsOf(source.bare), workshop: refsOf(workshop.bare) };
  const planned = await plan({ state, repo: workshop.bare });
  assert.equal(planned.tools[name].state, 'both-conflict', JSON.stringify(planned));
  const done = await apply({ state, repo: workshop.bare, plan: planned });
  assert.deepEqual(done.waiting, []);
  assert.deepEqual(done.conflicts.map(one => [one.tool, one.path]), [[name, file]]);
  assert.match(done.conflicts[0].diff, /Workshop title/);
  assert.deepEqual(await propose({ state, repo: workshop.bare, tool: name, project_commit: edited,
    source_repo: source.bare, source_branch: 'main', paths: [file] }), { state: 'conflict', paths: [file] });
  assert.deepEqual({ source: refsOf(source.bare), workshop: refsOf(workshop.bare) }, before);
});

test('a file the projection makes, and a line whose source stops publishing the tool, are never carried', async () => {
  const { source, workshop, state } = copies();
  writeFileSync(join(source.work, list), published.replace(`{"folder":"${folder}"}`, '{"folder":"tools/another"}'));
  commitUpstream(source, {});
  const planned = await plan({ state, repo: workshop.bare });
  assert.equal(planned.tools[name].state, 'refused');
  assert.equal(planned.tools[name].why, 'fetch-refused');
  assert.match(planned.tools[name].said ?? '', /does not publish/);
  const edited = commitUpstream(workshop, { [`${folder}/workshop-imports.json`]: manifest });
  assert.equal((await propose({ state, repo: workshop.bare, tool: name, project_commit: edited,
    source_repo: source.bare, source_branch: 'main', paths: ['workshop-imports.json'] })).state, 'refused');
});
