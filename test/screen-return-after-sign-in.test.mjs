import test from 'node:test';
import assert from 'node:assert/strict';
import { signInAddress } from '../tools/hand-off-jobs-between-agents/src/workspace/addresses.mjs';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';

test('an expired screen session goes to sign-in with the exact requested address', () => {
  assert.equal(signInAddress(), '/sign-in');
  for (const next of ['/', '/?screen=one&item=a%2Fb%2Bc#nested', '/pages/tool:example/view.html?item=%E2%9C%93&item=2#detail']) {
    const url = new URL(signInAddress(next), 'https://example.test');
    assert.equal(url.pathname, '/sign-in');
    assert.deepEqual([...url.searchParams], [['next', next]]);
    assert.equal(url.hash, '');
  }
});

test('independent links round trip an unseen guide selection and keep its owner fields', async () => {
  const program = { surfaces: [{ id: 'fresh', package_entry: { entry_name: 'guide' }, surface_input: { screen: 'original' } }] };
  const sources = ['show/owned-screen-links.ts', 'web/src/workspace/guide-page.ts'];
  const context = { URLSearchParams, location: {}, window: {} };
  context.window.addEventListener = (_, listener) => { context.open = listener; };
  context.location.assign = path => { context.location.search = new URL(path, 'https://example.test').search; };
  const { outputFiles } = await build({
    entryPoints: sources.map(file => 'tools/screens/' + file), bundle: true, write: false,
    outdir: 'out', format: 'cjs', plugins: [{ name: 'fixture', setup(builder) {
      builder.onResolve({ filter: /native-screen-program\.json|placeable-surface-intent$|guide-screens$|screen-state$/ },
        args => ({ path: args.path, namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({
        contents: args.path.endsWith('.json') ? 'export default ' + JSON.stringify(program) :
          'export const PLACEABLE_SURFACE_MIME="open", mountGuideScreen=(_, options)=>options.surfaceInput, mountScreenState=()=>{}, releaseScreenState=()=>{}'
      }));
    }}]
  });
  const [links, guide] = sources.map((_, i) => {
    const module = { exports: {} };
    runInNewContext(outputFiles[i].text, { ...context, module });
    return module.exports;
  });
  links.installOwnedScreenLinks();
  const id = 'a/b + ✓';
  context.open({ detail: { id: 'fresh', surface_input: { row: 'other', screen: 'other', id } }, preventDefault() {} });
  const query = new URLSearchParams(context.location.search);
  assert.deepEqual([...query], [['row', 'fresh'], ['id', id]]);
  context.location.search += '&screen=other';
  assert.deepEqual({ ...guide.mount({}) }, { screen: 'original', id });
  query.append('row', 'other');
  assert.equal(guide.guideRowOf(query), undefined);
});
