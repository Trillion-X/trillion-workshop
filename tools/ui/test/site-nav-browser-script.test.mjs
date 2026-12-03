import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const entry = fileURLToPath(new URL('../show/site-nav/site-nav-look.mjs', import.meta.url));

for (const minify of [false, true]) {
  test(`the document navigation runs independently of the server bundle (minify: ${minify})`, async () => {
    const result = await build({ entryPoints: [entry], bundle: true, format: 'esm', write: false, keepNames: true, minify });
    const moduleUrl = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
    const { SITE_NAV_SCRIPT } = await import(moduleUrl);
    const attributes = new Map([['aria-expanded', 'false']]);
    const document = new EventTarget();
    const menu = Object.assign(new EventTarget(), { ownerDocument: document, contains: () => false });
    const button = Object.assign(new EventTarget(), {
      closest: () => menu,
      getAttribute: name => attributes.get(name),
      hasAttribute: name => attributes.has(name),
      removeAttribute: name => attributes.delete(name),
      setAttribute: (name, value) => attributes.set(name, value),
    });
    document.querySelectorAll = () => [{ querySelectorAll: () => [button], setAttribute() {} }];

    runInNewContext(SITE_NAV_SCRIPT, { document, setTimeout, clearTimeout });
    button.dispatchEvent(new Event('click'));
    assert.equal(attributes.get('aria-expanded'), 'true');
    document.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }));
    assert.equal(attributes.get('aria-expanded'), 'false');
  });
}
