// A copy is imported by the name of the source it came from (read-data/record.ts importRootOf): the source repository's name
// and its tools folder, never a fixed one. A tool of the Workshop is trillion-workshop/tools/<folder>, a tool of trillion-rust
// is trillion-rust/tools/<folder>, and one project can hold copies of both, each reached by its own name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { add } from '../do-work/add.ts';
import { NoImportName, importMapOf, importRootOf, sourceNameOf, type RecordFile } from '../read-data/record.ts';
import { emptyProject, makeRegistry, makeRepo, standInTool } from './fixtures.ts';

/** A relative request as a file's text spells it, built so this test holds no relative request beside from. */
const q = (specifier: string): string => `'${specifier}'`;

const booking = (name: string): Record<string, string> => ({
  ...standInTool(name),
  [`tools/${name}/show/page.ts`]: `import { all } from ${q('../../ui/show/all.ts')};\nexport const page = all;\n`,
});

for (const source of ['trillion-workshop', 'trillion-rust']) {
  test(`copies from ${source} are imported by ${source}/tools/<folder>, in the files and in the import map`, async () => {
    const { repo, commit } = makeRepo({ ...standInTool('ui'), ...booking('booking'), 'tools/ui/show/all.ts': 'export const all = 1;\n' }, source);
    const registry = makeRegistry(repo, commit, ['ui', 'booking']);
    const project = emptyProject();
    const added = await add({ project, tool: 'booking', from: registry, prepare: false });
    assert.deepEqual(added.refused, []);
    assert.equal(readFileSync(join(project, 'booking', 'show', 'page.ts'), 'utf8'),
      `import { all } from '${source}/tools/ui/show/all.ts';\nexport const page = all;\n`);
    assert.deepEqual(added.import_map, {
      [`${source}/tools/booking`]: ['./booking'], [`${source}/tools/booking/*`]: ['./booking/*'],
      [`${source}/tools/ui`]: ['./ui'], [`${source}/tools/ui/*`]: ['./ui/*'],
    });
  });
}

test('copies of two sources in one project are each reached by their own source name', async () => {
  const workshop = makeRepo(standInTool('ui'), 'trillion-workshop');
  const engine = makeRepo(standInTool('formula-engine'), 'trillion-rust');
  const project = emptyProject();
  await add({ project, tool: 'ui', from: makeRegistry(workshop.repo, workshop.commit, ['ui']), prepare: false });
  const second = await add({ project, tool: 'formula-engine', from: makeRegistry(engine.repo, engine.commit, ['formula-engine']), prepare: false });
  assert.deepEqual(second.refused, []);
  assert.deepEqual(Object.keys(second.import_map!).sort(), ['trillion-rust/tools/formula-engine', 'trillion-rust/tools/formula-engine/*',
    'trillion-workshop/tools/ui', 'trillion-workshop/tools/ui/*']);
});

test('the name of a source is the last word of its address without .git, and an address with none is refused', () => {
  assert.equal(sourceNameOf('https://github.com/team/trillion-workshop.git'), 'trillion-workshop');
  assert.equal(sourceNameOf('git@example.invalid:team/trillion-rust.git'), 'trillion-rust');
  assert.equal(sourceNameOf('ssh://git@example.invalid/team/engine/'), 'engine');
  assert.equal(importRootOf({ repo: 'https://github.com/team/trillion-rust.git', path: 'tools/formula-engine' }), 'trillion-rust/tools/');
  assert.equal(importRootOf({ repo: 'https://example.invalid/x.git', path: 'packages/ui/show' }), 'x/packages/ui/');
  assert.throws(() => sourceNameOf('https://example.invalid/'), NoImportName);
  assert.throws(() => sourceNameOf('git@example.invalid:'), NoImportName);
});

test('a record line with no source address has no import name, and the lines of a recorded Workshop copy keep theirs', () => {
  const line = (source?: { repo: string; path: string }) => ({ at: `x`, from: 'made-here' as const, synced: false, ...(source ? { source } : {}) });
  const record: RecordFile = { _what: 'a record', tools: {
    ui: line({ repo: 'https://github.com/team/trillion-workshop.git', path: 'tools/ui' }),
    mine: line(),
  } };
  assert.deepEqual(importMapOf(record), { 'trillion-workshop/tools/ui': ['./x'], 'trillion-workshop/tools/ui/*': ['./x/*'] });
});
