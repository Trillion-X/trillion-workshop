import assert from 'node:assert/strict';
import test from 'node:test';
import { linkSharedStyles, loadScreen } from '../show/load-screen.mjs';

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
