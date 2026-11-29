import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { build } from 'esbuild';
import { importSource } from '../../../test-helpers/import-source-for-tests.mjs';
import { makeHashCodeHexFromBytes } from '../../content-identity/read-data/identity.mjs';
import { screenModulesOf } from '../web/members-page/registry.mjs';

const workshop = fileURLToPath(new URL('../../../', import.meta.url));
const members = 'tools/workspace-screens/web/members-page';
const { outputFiles } = await build({
  stdin: {
    contents: `export { memberArrangements } from './${members}/arrangements.ts';
      export { defaultLayoutState } from './tools/arrange-screens-in-panes/read-data/read-screen-arrangement.ts';
      export { recordArrangementChange } from './tools/arrange-screens-in-panes/read-data/arrangement-history.ts';
      export { starterLayoutState } from './tools/arrange-screens-in-panes/read-data/starter-layouts.ts';
      export { readPlaceableSurfaces } from './tools/ui/show/placeable-surface-intent/placeable-surface-record.ts';`,
    resolveDir: workshop,
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  packages: 'external',
  write: false,
  plugins: [{ name: 'workspace-source', setup(builder) {
    builder.onResolve({ filter: /^trillion-workshop\// }, args => ({ path: resolve(workshop, args.path.slice('trillion-workshop/'.length)) }));
    builder.onResolve({ filter: /^#workspace-records$/ }, () => ({ path: resolve(workshop, 'tools/workspace-screens/web/src/workspace/records.ts') }));
  } }],
});
const { memberArrangements, defaultLayoutState, recordArrangementChange, starterLayoutState, readPlaceableSurfaces } = await importSource(outputFiles[0].text);

const windowLabel = 'screen-arrangement-layout-state';
const packages = ['lessons-and-learning-paths'];
const modules = screenModulesOf(resolve(workshop, 'tools'), packages);
const catalog = ['course-list', 'course-lesson'].map((key, index) => ({
  record: { address: key },
  payload: {
    id: key,
    kind: 'placeable-surface',
    label: index === 0 ? 'Courses' : 'Lesson',
    material_target: key,
    package_entry: { package_name: packages[0], entry_name: `${key}-screen-mount` },
  },
}));
const rowsFor = owner => owner === 'learner-a' ? catalog : catalog.slice(0, 1);
const layoutFor = (owner, id) => starterLayoutState({
  id: 'my-layout',
  name: 'My layout',
  arrangement: { kind: 'pane', surfaces: [id] },
}, readPlaceableSurfaces(rowsFor(owner)));
const hash = value => makeHashCodeHexFromBytes(new TextEncoder().encode(JSON.stringify(value)));

test('the app can list, save and reopen available parts from its own Postgres records', async () => {
  const database = new PGlite();
  try {
    await database.exec(await readFile(new URL('../web/members-page/screen-arrangements.sql', import.meta.url), 'utf8'));
    // An app supplies its own records route and the actor resolved by its sign-in. A new request builds a fresh host object.
    const open = () => memberArrangements({ query: database.query.bind(database), modules, offered: async owner => rowsFor(owner) });
    const a = 'learner-a';
    const b = 'learner-b';
    assert.deepEqual((await open().listScreenParts(a)).parts.map(part => part.id), ['course-list', 'course-lesson']);
    assert.deepEqual((await open().listScreenParts(b)).parts.map(part => part.id), ['course-list']);
    const personalLayout = layoutFor(a, 'course-lesson');
    assert.ok(personalLayout);
    assert.deepEqual(await open().saveMyLayout(a, { layout: personalLayout, expected_identity: null }), { written: 1, conflicts: [] });
    assert.deepEqual(await open().readLayouts(a, [windowLabel]), { records: { [windowLabel]: personalLayout } });
    assert.deepEqual(await open().readLayouts(b, [windowLabel]), { records: {} });
    await assert.rejects(open().saveMyLayout(b, { layout: personalLayout }), /app offers/);
    const writeAs = (owner, payload, address_label = windowLabel) => open().writeLayouts(owner, { writes: [{ address_label, payload }] });
    await assert.rejects(writeAs(b, personalLayout), /app offers/);
    await assert.rejects(writeAs(b, null, 'screen-arrangement-of::course-lesson'), /app offers/);
    await assert.rejects(writeAs(b, recordArrangementChange(personalLayout, defaultLayoutState(), 'Close a pane')), /app offers/);
    const forged = structuredClone(personalLayout);
    Object.values(forged.tabs)[0].metadata.surfaceInput = { subject_email: 'someone-else@example.test' };
    await assert.rejects(writeAs(a, forged), /app offers/);
    await assert.rejects(open().saveMyLayout(a, { layout: forged }), /app offers/);
    await assert.rejects(open().saveMyLayout(a, { layout: { ...personalLayout, html: '<p>new screen</p>' } }), /canonical LayoutState/);
    await assert.rejects(open().saveMyLayout('', { layout: personalLayout }), /signed-in owner/);
    assert.equal(JSON.stringify((await open().readLayouts(a, [windowLabel])).records[windowLabel]), JSON.stringify(personalLayout));

    const changed = layoutFor(a, 'course-list');
    const write = payload => open().writeLayouts(a, { writes: [{ address_label: windowLabel, payload, expected_identity: hash(personalLayout) }] });
    const [left, right] = await Promise.all([write(changed), write(defaultLayoutState())]);
    assert.equal(left.written + right.written, 1);
    const winner = left.written ? changed : defaultLayoutState();
    assert.deepEqual((left.written ? right : left).conflicts, [{ address: windowLabel, current: { found: true, value: winner } }]);
    assert.deepEqual(await open().readLayouts(a, [windowLabel]), { records: { [windowLabel]: winner } });

    const nestedLabel = 'screen-arrangement-of::course-list';
    assert.deepEqual(await open().saveMyLayout(a, { surface: 'course-list', layout: personalLayout }), { written: 1, conflicts: [] });
    assert.deepEqual(await open().readLayouts(a, [nestedLabel]), { records: { [nestedLabel]: personalLayout } });
    assert.deepEqual(await open().writeLayouts(a, { writes: [{ address_label: nestedLabel, payload: null }] }), { written: 1, conflicts: [] });
    assert.deepEqual(await open().readLayouts(a, [nestedLabel]), { records: { [nestedLabel]: null } });
  } finally {
    await database.close();
  }
});
