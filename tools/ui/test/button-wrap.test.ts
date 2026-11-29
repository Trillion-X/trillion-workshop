// A button keeps its label on one line unless it is given `wrap`: then a long label wraps inside the pill instead of running
// past the screen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderAView } from '../../compare-two-movements-side-by-side/tests/render-a-view.ts';

const entry = new URL('./button-as-view.tsx', import.meta.url).pathname;

test('a button never wraps its label unless it is given wrap', async () => {
  const plain = await renderAView(entry, { children: 'A long label' });
  assert.match(plain, /whitespace-nowrap/);
  assert.doesNotMatch(plain, /whitespace-normal/);
  const wrapped = await renderAView(entry, { children: 'A long label', wrap: true });
  assert.match(wrapped, /whitespace-normal/);
  assert.doesNotMatch(wrapped, /wrap="/);
});

// A call to action weighs what the look's --cta-font-weight says (else --button-font-weight), and a plain button's weight
// is not the call to action's: the face comes from the Button's own emphasis, in any container.
test('a button with emphasis cta takes its weight from the look\'s cta weight', async () => {
  const cta = await renderAView(entry, { children: 'See pricing', variant: 'primary', emphasis: 'cta' });
  assert.match(cta, /var\(--cta-font-weight,var\(--button-font-weight,600\)\)/);
  const plain = await renderAView(entry, { children: 'See pricing', variant: 'primary' });
  assert.doesNotMatch(plain, /--cta-font-weight/);
});

// `arrow` draws a trailing arrow after the label.
test('an arrow follows a button label only when asked', async () => {
  const arrowed = await renderAView(entry, { children: 'Checkout', variant: 'primary', arrow: true });
  assert.match(arrowed, /<svg/);
  const plain = await renderAView(entry, { children: 'Checkout', variant: 'primary' });
  assert.doesNotMatch(plain, /<svg/);
});

// One system, two fills: the secondary wears the primary's sheen, edge, top light and drop on its light fill, and the
// coss kit's outline is that secondary. No face is flat.
test('the secondary and the outline wear the primary face on a light fill', async () => {
  for (const variant of ['primary', 'secondary', 'outline']) {
    const html = await renderAView(entry, { children: 'Book a call', variant });
    assert.match(html, /bg-\[image:var\(--button-sheen\)\]/, `${variant} wears the sheen`);
    assert.match(html, /shadow-\[var\(--button-highlight\),var\(--button-shadow\)\]/, `${variant} wears the edge, top light and drop`);
  }
  const secondary = await renderAView(entry, { children: 'Book a call', variant: 'outline' });
  assert.match(secondary, /data-button-face="secondary"/);
  assert.match(secondary, /--button-secondary-bg,var\(--bg-surface\)/);
});
