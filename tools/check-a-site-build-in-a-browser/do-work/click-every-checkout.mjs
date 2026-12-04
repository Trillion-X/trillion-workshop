// tools/check-a-site-build-in-a-browser/do-work/click-every-checkout.mjs
//
// PURPOSE
//   Click every checkout button of each page in a real browser and say whether each one reaches the payment page, at what
//   amount, and never pay. A gate runs it on a live site (or a candidate) after a deploy or a page change: a button whose
//   press ends anywhere but the payment page (a 400 sent back as ?form_error=, an error page, a cart that cannot confirm) is
//   a refusal. A card that sells one offer at several prices draws a choice of plans (role=radio); every plan is pressed.
//   A press that lands on a page holding another checkout form (a cart before paying) presses that page's confirm too, up
//   to `max_steps`, so a cart is walked the way a buyer walks it.
//
//   node click-every-checkout.mjs --site https://HOST --out DIR [--settings FILE] PATH...
//     A path that redirects is followed; a path that ends on another path the run already checked is counted once, and a
//     path the site no longer serves (it redirects to an address on another page of the list) is not a failure.
//   Standard output: one JSON line per press {path, form, plan, plan_label, offer, option, button, steps, landed, amounts,
//   picture, refused, why}, then {clicked, reached_payment, failed}. Exit 1 when any press is refused, 0 when none is, 2 when
//   it could not run.
//
// NON-NEGOTIABLE INVARIANTS
//   1. It never pays: it stops on the payment page, reads its text and takes its picture. No field of the payment page is
//      filled and no payment button is pressed.
//   2. What a checkout form is, which hosts are the payment page, how long it waits and the words of each refusal are rows
//      of settings.json (`checkout`), never code.
//   3. A press is refused, never skipped, when it cannot be read: a missing button, a timeout and an error page are each a
//      refusal with its reason.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { readFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { launchChromium } from '../../headless-browser/launch.mjs';

const here = new URL('.', import.meta.url);

/** The checkout rows of the settings file. */
export function checkoutSettings(file = new URL('../settings.json', here)) {
  const settings = JSON.parse(readFileSync(file, 'utf8')).checkout;
  if (!settings || !Array.isArray(settings.payment_hosts) || !settings.payment_hosts.length) throw new Error('settings.json has no checkout.payment_hosts');
  return settings;
}

/** Whether one press reached the payment page, and why not: pure, so the verdict rules are tested without a browser. */
export function verdictOf(press, settings) {
  const words = settings.words;
  if (press.error) return { refused: true, why: words.did_not_finish.replace('{error}', press.error) };
  const landed = press.landed ? new URL(press.landed) : null;
  if (!landed) return { refused: true, why: words.no_landing };
  const marker = settings.form_error_query;
  if (landed.searchParams.has(marker)) return { refused: true, why: words.form_error.replace('{status}', landed.searchParams.get(marker) ?? '') };
  if (!settings.payment_hosts.includes(landed.host)) return { refused: true, why: words.not_payment.replace('{host}', landed.host).replace('{path}', landed.pathname) };
  if (!press.amounts?.length) return { refused: true, why: words.no_amount };
  return { refused: false, why: null };
}

/** The totals line of a run. */
export function totalsOf(rows) {
  const failed = rows.filter(row => row.refused).length;
  return { clicked: rows.length, reached_payment: rows.length - failed, failed };
}

function argsOf(argv) {
  const named = {};
  const paths = [];
  for (let at = 0; at < argv.length; at += 1) {
    if (argv[at].startsWith('--')) named[argv[at].slice(2)] = argv[++at];
    else paths.push(argv[at]);
  }
  return { named, paths };
}

async function run() {
  const { named, paths } = argsOf(process.argv.slice(2));
  if (!named.site || !named.out || !paths.length) {
    process.stderr.write('usage: click-every-checkout.mjs --site https://HOST --out DIR [--settings FILE] PATH...\n');
    process.exit(2);
  }
  const settings = checkoutSettings(named.settings ?? new URL('../settings.json', here));
  const require = createRequire(process.env.PLAYWRIGHT_FROM ?? fileURLToPath(new URL('../../../package.json', here)));
  const { chromium } = require('playwright');
  mkdirSync(named.out, { recursive: true });
  const site = new URL(named.site);
  const form = settings.form_selector;
  const browser = await launchChromium({ type: chromium });
  const rows = [];
  const seen = new Set();
  const viewport = settings.viewport;
  const open = async path => {
    const page = await browser.newPage({ viewport });
    await page.goto(new URL(path, site).href, { waitUntil: 'load', timeout: settings.navigation_timeout_ms });
    await page.waitForTimeout(settings.settle_ms);
    return page;
  };
  for (const path of paths) {
    const first = await open(path);
    const ended = new URL(first.url());
    const key = ended.host === site.host ? ended.pathname : ended.href;
    const forms = await first.locator(form).count();
    const plans = [];
    for (let f = 0; f < forms; f += 1) {
      const card = first.locator(form).nth(f).locator(`xpath=${settings.card_xpath}`);
      plans.push(Math.max(1, (await card.count()) ? await card.locator(settings.plan_selector).count() : 0));
    }
    await first.close();
    if (seen.has(key)) continue;
    seen.add(key);
    for (let f = 0; f < plans.length; f += 1) {
      for (let p = 0; p < plans[f]; p += 1) {
        const page = await open(path);
        const press = { path, landed_from: key, form: f, plan: p, steps: 0 };
        try {
          const chosen = page.locator(form).nth(f);
          if (plans[f] > 1) {
            const plan = chosen.locator(`xpath=${settings.card_xpath}`).locator(settings.plan_selector).nth(p);
            press.plan_label = (await plan.innerText()).trim();
            await plan.click();
          }
          press.offer = await chosen.locator(settings.offer_field).getAttribute('value').catch(() => null);
          press.option = await chosen.locator(settings.option_field).getAttribute('value').catch(() => null);
          let current = chosen;
          for (;;) {
            const button = current.locator(settings.submit_selector).first();
            if (press.steps === 0) press.button = (await button.innerText()).trim();
            await button.scrollIntoViewIfNeeded();
            await Promise.all([page.waitForNavigation({ timeout: settings.navigation_timeout_ms }), button.click()]);
            press.steps += 1;
            const at = new URL(page.url());
            if (settings.payment_hosts.includes(at.host) || at.searchParams.has(settings.form_error_query)) break;
            // A page between the press and paying (a cart): press its own checkout form, as a buyer confirms.
            await page.waitForTimeout(settings.settle_ms);
            if (press.steps >= settings.max_steps || !(await page.locator(form).count())) break;
            current = page.locator(form).last();
          }
          press.landed = page.url();
          if (settings.payment_hosts.includes(new URL(page.url()).host)) {
            await page.getByText(new RegExp(settings.amount_pattern)).first().waitFor({ timeout: settings.navigation_timeout_ms });
            await page.waitForTimeout(settings.settle_ms);
            press.amounts = [...new Set((await page.locator('body').innerText()).match(new RegExp(settings.amount_pattern, 'g')) ?? [])];
            press.picture = `${named.out}/${key.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'home'}-${f}-${p}.png`;
            await page.screenshot({ path: press.picture });
          }
        } catch (error) {
          press.error = String(error?.message ?? error).split('\n')[0];
          press.landed = page.url();
        }
        // The payment page's address names one unpaid session; only its host and path are kept.
        const row = { ...press, ...verdictOf(press, settings), ...(press.landed ? { landed: `${new URL(press.landed).host}${new URL(press.landed).pathname.replace(/cs_(live|test)_[A-Za-z0-9]+/, 'cs_$1_…')}${new URL(press.landed).search}` } : {}) };
        rows.push(row);
        process.stdout.write(`${JSON.stringify(row)}\n`);
        await page.close();
      }
    }
  }
  await browser.close();
  const totals = totalsOf(rows);
  process.stdout.write(`${JSON.stringify(totals)}\n`);
  process.exit(totals.failed ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run().catch(error => { process.stderr.write(`click-every-checkout could not run: ${error?.message ?? error}\n`); process.exit(2); });
}
