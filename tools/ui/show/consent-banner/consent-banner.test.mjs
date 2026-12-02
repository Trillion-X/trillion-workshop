// tools/ui/show/consent-banner/consent-banner.test.mjs: the consent default, the bar and its cookie, and the stylesheet's focus and motion rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import { copyFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { consentBannerScript, consentBannerStyle, consentDefaultScript } from './consent-banner.mjs';
import { styleModuleOf } from './build-style.mjs';

const consent = {
  default: 'denied',
  storage_types: ['ad_storage', 'ad_user_data', 'ad_personalization', 'analytics_storage'],
  cookie: { name: 'ethos_consent', max_age_seconds: 15552000 },
  banner: { label: 'Cookie choice', message: 'We measure visits only if you accept.', accept: 'Accept', decline: 'Decline' },
};

test('the consent default denies every storage type before any tag, and grants again only from a kept granted cookie', () => {
  const out = consentDefaultScript(consent);
  assert.ok(out.startsWith('<script>') && out.endsWith('</script>'));
  assert.ok(out.includes('"ad_storage":"denied"') && out.includes('"analytics_storage":"denied"'));
  assert.ok(out.includes("(?:^|; )ethos_consent=([^;]*)"));
  assert.ok(out.includes("m[1]==='granted'"));
  const defaultCall = out.slice(out.indexOf("gtag('consent','default',"), out.indexOf('});', out.indexOf("gtag('consent','default',")) + 1);
  assert.ok(!defaultCall.includes('granted'), 'the default call itself grants nothing');
});

test('the bar writes the cookie first-party, Lax and Secure, with the site max age, and grants only on Accept', () => {
  const out = consentBannerScript(consent);
  assert.ok(out.includes("'; Max-Age='+MAX+'; Path=/; SameSite=Lax; Secure'"));
  assert.ok(out.includes('MAX=15552000'));
  assert.ok(out.includes("[['accept','granted'],['decline','denied']]"));
  assert.ok(out.includes("if(value==='granted')gtag('consent','update',GRANTED)"));
});

// Answering moves focus to the page's main part so a keyboard is not stranded, without scrolling: a focus that scrolled
// would carry main's top to the top of the window and hide the site nav above it (an article page lost its nav this way).
test('answering moves focus to the main part without scrolling the page', () => {
  const out = consentBannerScript(consent);
  assert.ok(out.includes('main.focus({preventScroll:true})'));
  assert.ok(!/\.focus\(\)/.test(out), 'no focus call may scroll');
});

test('Accept and Decline are one class with the same button element, so neither is easier', () => {
  const out = consentBannerScript(consent);
  assert.ok(out.includes("b.className='consent-banner-button'"));
  assert.equal(out.match(/createElement\('button'\)/g).length, 1);
});

test('a kept answer is never asked for again', () => {
  const out = consentBannerScript(consent);
  assert.ok(out.includes("if(saved()==='granted'||saved()==='denied')return;"));
});

test('the bar draws with classes only, never inline styles', () => {
  const out = consentBannerScript(consent);
  assert.ok(!out.includes('bar.style'), 'the bar takes no inline style');
  assert.ok(out.includes("root.style.setProperty('--consent-banner-reserve'"), 'the only style write is the page reserve property');
  assert.ok(!out.includes('cssText'));
  assert.ok(out.includes("bar.className='consent-banner'"));
});

test('words and names that could close the script are escaped', () => {
  const hostile = { ...consent, banner: { ...consent.banner, message: '</script><img src=x onerror=alert(1)>' } };
  const out = consentBannerScript(hostile);
  assert.ok(!out.includes('</script><img'));
  assert.ok(out.includes('\\u003c/script\\u003e'));
});

test('a bad consent block is refused with the field named', () => {
  assert.throws(() => consentBannerScript({ ...consent, cookie: { name: 'bad name', max_age_seconds: 1 } }), /cookie\.name/);
  assert.throws(() => consentBannerScript({ ...consent, cookie: { name: 'ok', max_age_seconds: 34128001 } }), /395 days/);
  assert.throws(() => consentDefaultScript({ ...consent, banner: { ...consent.banner, accept: '' } }), /storage_types|accept/);
});

test('the stylesheet shows a visible focus ring and drops motion under reduced motion', () => {
  const css = consentBannerStyle();
  assert.ok(css.includes('.consent-banner-button:focus-visible'));
  assert.ok(css.includes('var(--focus-ring-color'));
  assert.ok(css.includes('@media (prefers-reduced-motion: no-preference)'));
  assert.ok(!css.includes('transition: all'));
});

test('the generated stylesheet module is the .css, byte for byte, and the part returns it', () => {
  const css = readFileSync(new URL('./consent-banner.css', import.meta.url), 'utf8');
  assert.equal(readFileSync(new URL('./consent-banner-style.mjs', import.meta.url), 'utf8'), styleModuleOf(css));
  assert.equal(consentBannerStyle(), css);
});

test('a bundle of the part with no .css beside it returns the same stylesheet', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'consent-banner-bundle-'));
  try {
    for (const file of ['consent-banner.mjs', 'consent-banner-style.mjs']) copyFileSync(new URL(`./${file}`, import.meta.url), path.join(dir, file));
    const built = await esbuild.build({ entryPoints: [path.join(dir, 'consent-banner.mjs')], bundle: true, format: 'esm', platform: 'node', write: false });
    const bundled = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`);
    assert.equal(bundled.consentBannerStyle(), readFileSync(new URL('./consent-banner.css', import.meta.url), 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
