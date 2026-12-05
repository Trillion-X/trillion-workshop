// The price card with plans in a real browser: choosing a plan changes the price, the button's words and the fields the
// post carries, and an amount picked under one plan is not carried into another. The receiving page is a stub on loopback.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launchChromium } from '../../../test-helpers/chromium.mjs';

const require = createRequire(import.meta.url);
const esbuild = require('esbuild');
const ROOT = new URL('../../../', import.meta.url).pathname;

const props = {
  id: 'o1', name: 'Plan', cta: { label: 'Checkout' }, action: '/buy',
  highlight: { badge: 'Most popular' }, savingPlacement: 'top-right',
  plans: {
    label: 'How you pay',
    options: [
      { id: 'monthly', label: 'Monthly', price: '$99', cadence: '/month', saving: 'Save 59%', cta: { label: 'Checkout · {price}/month' }, hiddenFields: { offerId: 'o1', priceOptionId: 'o1:monthly', amountCents: '9900' },
        more: { toggle: 'Pay more?', field: 'amountCents', options: [{ cents: 9900, label: '$99' }, { cents: 19800, label: '$198' }] } },
      { id: 'lifetime', label: 'Lifetime', price: '$999', cadence: 'once', saving: 'Save 58%', cta: { label: 'Checkout · $999 once' }, hiddenFields: { offerId: 'o1', priceOptionId: 'o1:lifetime' } },
    ],
  },
};

test('choosing a plan changes what the card shows and posts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'price-plans-'));
  const entry = join(dir, 'entry.ts');
  writeFileSync(entry, [
    "import { createElement } from 'react';",
    "import { createRoot } from 'react-dom/client';",
    `import { PricingCard } from ${JSON.stringify(`${ROOT}tools/ui/show/pricing/PricingCard.tsx`)};`,
    "const host = document.createElement('div');",
    'document.body.append(host);',
    `createRoot(host).render(createElement(PricingCard, ${JSON.stringify(props)}));`,
  ].join('\n'));
  const script = (await esbuild.build({ entryPoints: [entry], bundle: true, write: false, format: 'iife', jsx: 'automatic', loader: { '.css': 'empty' }, define: { 'process.env.NODE_ENV': '"production"' }, logLevel: 'error', absWorkingDir: ROOT, nodePaths: [`${ROOT}node_modules`] })).outputFiles[0].text;
  const posts = [];
  const server = http.createServer(async (request, response) => {
    let body = '';
    for await (const chunk of request) body += chunk;
    if (request.method === 'POST') posts.push(Object.fromEntries(new URLSearchParams(body)));
    response.writeHead(200, { 'Content-Type': 'text/html' });
    response.end('');
  }).listen(0);
  const browser = await launchChromium();
  const seen = {};
  try {
    const open = async () => {
      const page = await browser.newPage();
      await page.goto(`http://127.0.0.1:${server.address().port}/`);
      await page.addScriptTag({ content: script });
      return page;
    };
    // Monthly, with a larger amount picked, then Lifetime: the lifetime post carries no amount.
    let page = await open();
    seen.monthlySaving = await page.locator('[data-pricing-saving]').textContent();
    seen.savingPlacement = await page.locator('[data-pricing-saving]').getAttribute('data-pricing-saving-placement');
    await page.getByRole('button', { name: 'Pay more?' }).click();
    await page.getByRole('button', { name: '$198' }).click();
    seen.monthlyCta = await page.getByRole('button', { name: /^Checkout/ }).first().textContent();
    await page.getByRole('radio', { name: 'Lifetime' }).click();
    await page.getByRole('radio', { name: 'Monthly' }).click();
    seen.backCta = await page.getByRole('button', { name: /^Checkout/ }).first().textContent();
    seen.backSaving = await page.locator('[data-pricing-saving]').textContent();
    await page.getByRole('radio', { name: 'Lifetime' }).click();
    seen.lifetimeChecked = await page.getByRole('radio', { name: 'Lifetime' }).getAttribute('aria-checked');
    seen.lifetimeCta = await page.getByRole('button', { name: /^Checkout/ }).first().textContent();
    seen.lifetimeSaving = await page.locator('[data-pricing-saving]').textContent();
    seen.highlight = await page.locator('[data-pricing-badge]').textContent();
    seen.moreGone = await page.getByRole('button', { name: 'Pay more?' }).count();
    await Promise.all([page.waitForNavigation(), page.getByRole('button', { name: /^Checkout/ }).first().click()]);
    await page.close();
    // Back to Monthly: the amount picked before is gone, the plan's own amount is posted.
    page = await open();
    await page.getByRole('radio', { name: 'Lifetime' }).click();
    await page.getByRole('radio', { name: 'Monthly' }).click();
    await Promise.all([page.waitForNavigation(), page.getByRole('button', { name: /^Checkout/ }).first().click()]);
    await page.close();
  } finally {
    await browser.close();
    server.close();
  }
  assert.equal(seen.monthlyCta, 'Checkout · $198/month');
  assert.equal(seen.monthlySaving, 'Save 59%');
  assert.equal(seen.savingPlacement, 'top-right');
  assert.equal(seen.backCta, 'Checkout · $99/month');
  assert.equal(seen.backSaving, 'Save 59%');
  assert.equal(seen.lifetimeChecked, 'true');
  assert.equal(seen.lifetimeCta, 'Checkout · $999 once');
  assert.equal(seen.lifetimeSaving, 'Save 58%');
  assert.equal(seen.highlight, 'Most popular');
  assert.equal(seen.moreGone, 0);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[0], { offerId: 'o1', priceOptionId: 'o1:lifetime' });
  assert.deepEqual(posts[1], { offerId: 'o1', priceOptionId: 'o1:monthly', amountCents: '9900' });
});
