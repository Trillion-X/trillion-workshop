// The Button's face wears the look's dark counterpart for a dark reader: every look name it carries is set again under
// prefers-color-scheme: dark from darkLookCss, and a look with no dark counterpart writes no dark block.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buttonFaceCss } from '../show/button/button-face-css.mjs';

test('a dark look sets the carried names again for a dark reader, and only those', async () => {
  const css = await buttonFaceCss({ lookCss: ':root{--bg-surface:#ffffff;--text-primary:#111;--unread-name:#123}', darkLookCss: '--bg-surface:#0d0d0d;--text-primary:#fff;--unread-name:#456' });
  const dark = css.match(/@media \(prefers-color-scheme: dark\)\{:where\(\[data-button-face\]\)\{([^}]*)\}\}/);
  assert.ok(dark, 'the dark block is written');
  assert.match(dark[1], /--bg-surface:#0d0d0d/);
  assert.match(dark[1], /--text-primary:#fff/);
  assert.doesNotMatch(dark[1], /--unread-name/, 'a name the face never reads is not carried');
});

test('a look with no dark counterpart writes no dark block', async () => {
  const css = await buttonFaceCss({ lookCss: ':root{--bg-surface:#ffffff}' });
  assert.doesNotMatch(css, /prefers-color-scheme/);
});
