// The site nav's links take their place from the look token --site-nav-links-align (start | center | end), measured in a
// real browser: start puts the first link beside the logo, center puts the group in the middle of the free room, end puts
// the last link next to the actions. Under the fold width the token changes nothing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { launchChromium } from '../../../test-helpers/chromium.mjs';
import { SITE_NAV_CSS } from '../show/site-nav/site-nav-look.mjs';

const MARKUP = `<style>${SITE_NAV_CSS} body{margin:0}</style>
<header class="site-nav" data-nav-ready><div class="site-nav__bar">
<a class="site-nav__brand" href="/" style="width:44px;height:44px"></a>
<nav class="site-nav__panel"><ul class="site-nav__list">
<li class="site-nav__item"><a class="site-nav__link" href="/courses">Courses</a></li>
<li class="site-nav__item"><a class="site-nav__link" href="/articles">Articles</a></li>
<li class="site-nav__item"><a class="site-nav__link" href="/#pricing">Pricing</a></li></ul>
<div class="site-nav__actions"><a class="site-nav__action" href="/in">Log in</a></div></nav></div></header>`;

async function measure(page, width, align) {
  await page.setViewportSize({ width, height: 800 });
  await page.setContent(MARKUP);
  if (align) await page.addStyleTag({ content: `:root{--site-nav-links-align:${align}}` });
  return page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const links = [...document.querySelectorAll('.site-nav__link')].map(link => link.getBoundingClientRect());
    return { brandRight: box('.site-nav__brand').right, actionsLeft: box('.site-nav__actions').left, first: links[0].left, last: links[links.length - 1].right };
  });
}

test('the links start beside the logo by default and when the token says start', async () => {
  const browser = await launchChromium();
  try {
    const page = await browser.newPage();
    for (const align of [undefined, 'start']) {
      const m = await measure(page, 1600, align);
      assert.ok(m.first - m.brandRight < 60, `${align}: first link ${m.first} beside the logo ${m.brandRight}`);
      assert.ok(m.actionsLeft - m.last > 200, `${align}: room left before the actions`);
    }
  } finally { await browser.close(); }
});

test('the token center puts the links in the middle of the room between the logo and the actions', async () => {
  const browser = await launchChromium();
  try {
    const m = await measure(await browser.newPage(), 1600, 'center');
    const left = m.first - m.brandRight;
    const right = m.actionsLeft - m.last;
    assert.ok(Math.abs(left - right) < 30, `room left ${left}, room right ${right}`);
    assert.ok(left > 100);
  } finally { await browser.close(); }
});

test('the token end puts the links at the right, next to the actions', async () => {
  const browser = await launchChromium();
  try {
    const m = await measure(await browser.newPage(), 1600, 'end');
    assert.ok(m.actionsLeft - m.last < 60, `last link ${m.last} beside the actions ${m.actionsLeft}`);
    assert.ok(m.first - m.brandRight > 200);
  } finally { await browser.close(); }
});
