import assert from 'node:assert/strict';
import test from 'node:test';
import { declaredModuleAddress } from '../web/src/workspace/screen-module-address.mjs';
import { linkSharedStyles, loadScreen } from '../show/load-screen.mjs';

test('one grant controls discovery, direct descriptors and the exact compiled offer', async () => {
  const {build} = await import('esbuild');
  const {outputFiles:[bundle]} = await build({
    stdin: { contents: "export * from './offered-rows'; export { offeredScreens } from './offered-screens';",
      resolveDir: new URL('../web/src/workspace/', import.meta.url).pathname, loader:'ts' },
    bundle:true, write:false, platform:'node', format:'esm', logLevel:'silent',
    define:{'process.env.NODE_ENV':'"production"'},
  });
  const {offeredScreens, setOfferedRows, offeredModule, offeredRow, allowsDescriptor, readOfferedAccess} =
    await import('data:text/javascript;base64,' + Buffer.from(bundle.text).toString('base64'));
  const declares = (path, ref) => ({screen:{surface:{access_source:path, required_access_ref:ref}}});
  const reads = [];
  const declared = [declares('/provider/access','one'), declares('/provider/access','two'),
    declares('/elsewhere/access','other'),declares('//foreign/access','foreign')];
  const grants = await readOfferedAccess(declared, async (path, options) => {
    reads.push(path);
    assert.equal(options.mode,'same-origin');
    assert.equal(options.redirect,'error');
    if (path === '/elsewhere/access') return new Response(null, {status:403});
    return Response.json({access_refs:['one','other','foreign','audience:members']});
  });
  assert.deepEqual(grants,{access_refs:['one'], refused:[{refs:['other'], words:null}]});
  assert.deepEqual(reads,['/provider/access','/elsewhere/access']);
  // A signed-in person a source refuses (403) keeps its own plain words for the address that names its screen; a source that
  // says the person is not signed in (401) or has no such page (404) is no refusal (Dec 16 2026: the proof account on a review link).
  const refusedBy = status => readOfferedAccess(declared, async path => path === '/elsewhere/access'
    ? Response.json({error:'This piece is not shared with you.'}, {status}) : Response.json({access_refs:['one']}));
  assert.deepEqual(await refusedBy(403), {access_refs:['one'], refused:[{refs:['other'], words:'This piece is not shared with you.'}]});
  for (const status of [401, 404]) assert.deepEqual(await refusedBy(status), {access_refs:['one'], refused:[]});
  await assert.rejects(readOfferedAccess(declared,async () => Response.json({})),/Invalid screen access/);
  const surface = {id:'example', required_access_refs:['one','two'], audience:'members'};
  const row = {id:'tool:example', screen:{kind:'module',surface}};
  const load = async () => ({});
  for (const [refs, allowed] of [
    [[],false], [['one'],false], [['audience:members'],false],
    [['two','audience:members'],true], [['one','audience:members'],true], [[],false],
  ]) {
    setOfferedRows([row], {[row.id]:load}, refs);
    assert.equal(offeredScreens({access_refs:refs},[surface]).some(item => item.id === surface.id), allowed);
    assert.equal(allowsDescriptor(row), allowed);
    assert.equal(allowsDescriptor({id:row.id}), allowed);
    assert.equal(offeredRow(row.id), allowed ? row : undefined);
    assert.equal(offeredModule(row), allowed ? load : undefined);
    assert.equal(offeredModule({...row}), undefined);
  }
  const restricted = {id:'other',required_access_ref:'other'};
  assert.equal(allowsDescriptor({id:'tool:other', screen:{surface:restricted}}),false);
  assert.ok(offeredScreens({access_refs:['other']},[restricted]).some(item => item.id === restricted.id));
});

function openDocument() {
  const document = {
    location: new URL('http://127.0.0.1:8788/pages/tool:invoices/index.html'),
    links: [],
    styleSheets: [],
    createElement() {
      return Object.assign(new EventTarget(), {
        remove: () => document.links.pop(),
      });
    },
    head: { append(link) { document.links.push(link); } },
  };
  return document;
}

const look = { tool: 'tool:screen-look', address: '/pages/tool:screen-look/look.css' };

test('a screen reuses the shared stylesheet already loaded by its window', async () => {
  const document = openDocument();
  document.styleSheets.push({ href: new URL(look.address, document.location).href, disabled: false, media: { mediaText: '' } });
  const loading = linkSharedStyles(document, [look]);
  assert.equal(document.links.length, 0);
  await loading;
});

test('C14: separately loaded screens use one linked stylesheet from its owner per document', async () => {
  const document = openDocument();
  const first = linkSharedStyles(document, [look]);
  const second = linkSharedStyles(document, [look]);
  assert.equal(document.links.length, 1);
  assert.equal(document.links[0].rel, 'stylesheet');
  assert.equal(document.links[0].href, new URL(look.address, document.location).href);
  document.links[0].dispatchEvent(new Event('load'));
  await Promise.all([first, second]);
  await linkSharedStyles(document, [look]);
  assert.equal(document.links.length, 1);
});

test('shared styles refuse other tools and hosts before adding any links', async () => {
  const document = openDocument();
  for (const address of [
    '/pages/tool:invoices/look.css',
    '//example.invalid/pages/tool:screen-look/look.css',
    '/pages/tool:screen-look/../tool:invoices/look.css',
    '/pages/tool:screen-look/look%2fhidden.css',
    '/pages/tool:screen-look/script.js',
  ]) {
    await assert.rejects(linkSharedStyles(document, [look, { ...look, address }]), /own tool/);
    assert.deepEqual(document.links, []);
  }
});

test('an unavailable shared sheet can be linked again when its owner returns', async () => {
  const document = openDocument();
  const first = linkSharedStyles(document, [look]);
  document.links[0].dispatchEvent(new Event('error'));
  await assert.rejects(first, /could not load/);
  assert.deepEqual(document.links, []);
  const retry = linkSharedStyles(document, [look]);
  document.links[0].dispatchEvent(new Event('load'));
  await retry;
});

test('disabled and print-only sheets do not count as an applied look', async () => {
  for (const [disabled, mediaText] of [[true, 'all'], [false, 'print']]) {
    const document = openDocument();
    document.styleSheets.push({ href: new URL(look.address, document.location).href, disabled, media: { mediaText } });
    const pending = linkSharedStyles(document, [look]);
    assert.equal(document.links.length, 1);
    document.links[0].dispatchEvent(new Event('load'));
    await pending;
  }
});

test('a direct address is checked against its declared screen owner before importing', async () => {
  const origin = 'http://127.0.0.1:8788';
  for (const address of ['/pages/tool:ledger/open.mjs', 'https://example.invalid/pages/tool:invoices/open.mjs']) {
    await assert.rejects(loadScreen({ tool: 'tool:invoices', origin, address }), /own tool/);
  }
});

test('installed modules belong to the declared tool and isolated bundles stay isolated', () => {
  const owner = {id:'tool:sample',pages:{package:'sample',folder:'show'}};
  const screen = {kind:'module',module:{file:'built/read.mjs'}};
  assert.equal(declaredModuleAddress(owner,screen),'/pages/tool:sample/built/read.mjs');
  for (const file of ['../other.js','/other.js','//other.js','a%2fb.js','a.js?other','bad.html']) {
    assert.equal(declaredModuleAddress(owner,{module:{file}}),'');
  }
  assert.equal(declaredModuleAddress({id:owner.id},screen),'');
  assert.equal(declaredModuleAddress(owner,{...screen,runtime:'isolated'}),'');
  assert.equal(declaredModuleAddress(owner,{module:{file:'read.js',bundle:'saved'}}),'');
});
