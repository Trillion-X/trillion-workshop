//
// ONE SITE FOOTER, FROM DATA, FOR EVERY PAGE.
//
// Purpose: what the two drawers of a site's footer share, so a page drawn by React (`SiteFooter.tsx`) and a page a server
// sends ready to read (`footerHtml` in `../document-page/document-page-html.mjs`, the HTML sink) show the same words in
// the same places with the same look:
//   - `siteFooterEntries(footer)`: the one reading of the footer DATA both drawers use;
//   - `SITE_FOOTER_CSS`: the look, reading theme role tokens only.
//
// The footer, top to bottom: a brand block (the mark or the name, its lines, one optional link to sign up) beside link
// columns that wrap into a grid (two across on a phone, three beside the brand block from 900px), then a bottom bar (the
// copyright words and the legal links).
//
// Footer DATA: {
//   label,                                          the columns' accessible name ("Footer" when left out)
//   brand: { name, image, href, width, height },    the mark (an image) or the name
//   lines: [words],                                 under the brand
//   signup: { line, label, href },                  one link to sign up, with the line above it
//   links: [{ label, href }],                       the site's own links: one column with no heading
//   columns: [{ heading, links: [{ label, href }] }],
//   legal: { text, links: [{ label, href }] }       the bottom bar
// }
//
// Non-negotiable invariants:
//   1. Every word is the caller's: nothing about a site, a person or a product is written here, and a part with no words
//      (no column links, no lines, no legal words) is not drawn.
//   2. No colour value is written here; every colour is a theme role token (`--ink`, `--grey-strong`, `--grey-soft`,
//      `--surface-base`, `--words-primary`, `--words-secondary`, `--ground-surface`, `--focus-ring`).
//   3. A link is drawn only for an address `safeHref` accepts; any other is drawn as its words.
//   4. The markup of `footerHtml` and of `SiteFooter.tsx` is the same text for the same DATA (a test compares them).
//   5. One look for every site: the footer is an island on the look's --ground-island in --words-on-island, the first column
//      a headless row of short links beside the brand and every other column under a rule with a small mono heading. A
//      site differs only by its rows and its look tokens: --site-footer-watermark (a picture whose shape is laid faint
//      under the columns in the footer's ink, none by default) and --site-footer-watermark-room (the room kept for it, 40px by default).
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.
import { safeHref } from '../server-rendered-page/safe-href.mjs';

const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : null);
const rows = (value) => (Array.isArray(value) ? value : []);

function linksOf(value) {
  return rows(value).flatMap((link) => {
    const label = text(link?.label);
    return label ? [{ label, href: safeHref(link?.href) }] : [];
  });
}

/**
 * footer DATA -> { label, brand, lines, signup, columns, legal }, each part null or empty when the DATA holds no words for it.
 * `brand` is { name, image, href, width, height } or null; `columns` is [{ heading, links }] with no empty column.
 */
export function siteFooterEntries(footer) {
  const name = text(footer?.brand?.name);
  const image = safeHref(footer?.brand?.image);
  const brand = name || image
    ? { name: name ?? '', image, href: safeHref(footer.brand.href) ?? '/', width: Number(footer.brand.width) || 120, height: Number(footer.brand.height) || 28 }
    : null;
  const signupLabel = text(footer?.signup?.label);
  const signupHref = safeHref(footer?.signup?.href);
  const signup = signupLabel && signupHref ? { line: text(footer.signup.line), label: signupLabel, href: signupHref } : null;
  const own = linksOf(footer?.links);
  const columns = [
    ...(own.length ? [{ heading: null, links: own }] : []),
    ...rows(footer?.columns).map((column) => ({ heading: text(column?.heading), links: linksOf(column?.links) })),
  ].filter((column) => column.links.length > 0);
  const legalLinks = linksOf(footer?.legal?.links);
  const legal = text(footer?.legal?.text) || legalLinks.length ? { text: text(footer?.legal?.text), links: legalLinks } : null;
  return {
    label: text(footer?.label) ?? 'Footer',
    brand,
    lines: rows(footer?.lines).flatMap((line) => text(line) ?? []),
    signup,
    columns,
    legal,
  };
}

// Both drawers use the same type scale. Document palettes can supply their role names and Screen Look supplies the fallbacks.
export const SITE_FOOTER_CSS = `
footer.site-footer{--site-footer-ink:var(--words-on-island, var(--text-primary));--site-footer-muted:color-mix(in oklab,var(--site-footer-ink) 64%,transparent);--site-footer-line:color-mix(in oklab,var(--site-footer-ink) 12%,transparent);--site-footer-accent:var(--site-footer-ink);position:relative;box-sizing:border-box;width:100%;margin-top:var(--site-footer-gap,64px);border-top:none;background:var(--ground-island, var(--surface-base));color:var(--site-footer-muted);font-family:var(--font-body, inherit);font-size:14px;line-height:1.5}
.site-footer *{box-sizing:border-box}
.site-footer .site-footer__inner{position:relative;isolation:isolate;max-width:1240px;margin:0 auto;padding:56px 28px var(--site-footer-watermark-room,40px);border-top:1px solid var(--site-footer-line);display:grid;grid-template-columns:minmax(0,1fr);gap:48px}
.site-footer .site-footer__inner::after{content:"";position:absolute;inset:auto 7% 0;height:clamp(140px,28vw,350px);z-index:-1;background:var(--site-footer-ink);-webkit-mask:var(--site-footer-watermark, linear-gradient(transparent,transparent)) center / contain no-repeat;mask:var(--site-footer-watermark, linear-gradient(transparent,transparent)) center / contain no-repeat;opacity:.08;pointer-events:none}
.site-footer .site-footer__brand{display:grid;gap:14px;align-content:start;min-width:0;max-width:340px}
.site-footer .site-footer__brand-link{display:inline-flex;align-items:center;justify-self:start;color:var(--site-footer-ink);text-decoration:none;font-weight:600;font-size:18px}
.site-footer .site-footer__mark{display:block;max-width:100%;height:auto}
.site-footer .site-footer__line{margin:0;font-size:13px;line-height:1.6;text-wrap:pretty}
.site-footer .site-footer__signup{margin:4px 0 0;display:grid;gap:6px;justify-items:start}
.site-footer .site-footer__signup-line{color:var(--site-footer-muted)}
.site-footer .site-footer__cta{color:var(--site-footer-ink);font-weight:600;text-decoration:underline;text-underline-offset:.2em}
.site-footer .site-footer__columns{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:36px 32px;min-width:0}
.site-footer .site-footer__column{min-width:0;font-size:13px}
.site-footer .site-footer__column:first-child{grid-column:1 / -1;grid-row:1;font-size:14px}
.site-footer .site-footer__columns:has(.site-footer__column:nth-child(2))::after{content:"";grid-area:2 / 1 / auto / -1;border-top:1px solid var(--site-footer-line);margin-top:24px}
.site-footer .site-footer__heading{margin:0 0 12px;color:var(--site-footer-ink);font:400 11px/1.55 var(--font-mono, ui-monospace, monospace);letter-spacing:.1em;text-transform:uppercase}
.site-footer .site-footer__list,.site-footer .site-footer__legal-links{list-style:none;margin:0;padding:0}
.site-footer .site-footer__list{display:grid;gap:8px}
.site-footer .site-footer__column:first-child .site-footer__list{grid-template-columns:repeat(3,minmax(130px,auto));gap:10px 36px}
.site-footer .site-footer__link{color:var(--site-footer-muted);text-decoration:none;overflow-wrap:anywhere}
.site-footer .site-footer__link:hover,.site-footer .site-footer__cta:hover,.site-footer .site-footer__brand-link:hover{color:var(--site-footer-accent)}
.site-footer .site-footer__link:focus-visible,.site-footer .site-footer__cta:focus-visible,.site-footer .site-footer__brand-link:focus-visible{outline:var(--focus-ring-width,2px) solid var(--focus-ring-color,currentColor);outline-offset:var(--focus-ring-offset,2px);border-radius:4px}
.site-footer .site-footer__bar{border-top:1px solid var(--site-footer-line)}
.site-footer .site-footer__bar-inner{max-width:1240px;margin:0 auto;padding:20px 28px 28px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px 24px;font-size:13px}
.site-footer .site-footer__legal-text{margin:0}
.site-footer .site-footer__legal-links{display:flex;flex-wrap:wrap;gap:8px 20px}
@media (min-width:1001px){
.site-footer .site-footer__inner{grid-template-columns:repeat(auto-fill,minmax(170px,1fr));column-gap:32px}
.site-footer .site-footer__brand{grid-area:1 / 1 / auto / span 2;align-self:start;z-index:1}
.site-footer .site-footer__columns{grid-area:1 / 1 / auto / -1;grid-template-columns:subgrid}
.site-footer .site-footer__column:first-child{grid-column:3 / -1;justify-self:end}
.site-footer .site-footer__columns::before{content:"";grid-area:1 / 1 / auto / span 2;pointer-events:none}
.site-footer .site-footer__columns:not(:has(.site-footer__column:nth-child(5))) .site-footer__column:not(:first-child){grid-column:span 2}
}
@media (max-width:640px){
.site-footer .site-footer__inner,.site-footer .site-footer__bar-inner{padding-inline:20px}
.site-footer .site-footer__columns,.site-footer .site-footer__column:first-child .site-footer__list{grid-template-columns:repeat(2,minmax(0,1fr));column-gap:20px}
}
`;
