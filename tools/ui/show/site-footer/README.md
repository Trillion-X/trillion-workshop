# site-footer

One site footer from DATA, for every page: a brand block (mark or name, lines, one sign-up link) beside link columns, then a bottom bar of copyright words and legal links.

## Files

| File | Purpose |
|---|---|
| `site-footer-look.mjs` | `siteFooterEntries(footer)` (the one reading of the footer DATA) and `SITE_FOOTER_CSS` (the look, theme role tokens only) |
| `SiteFooter.tsx` | The React drawer, made of the shared Text part, for pages drawn in React |

The server-sent drawer is `footerHtml` in `../document-page/document-page-html.mjs` (the HTML sink): it reads the same entries and writes the same classes, so a site's React pages and its server-sent pages show one footer. `tools/ui/test/site-footer.test.mjs` compares the two drawers' words, addresses and classes and measures the layout in a browser.

## Footer DATA

`{ label, brand: { name, image, href, width, height }, lines: [words], signup: { line, label, href }, links: [{ label, href }], columns: [{ heading, links }], legal: { text, links } }`. `links` is one column with no heading; `lines` sit under the brand; a part with no words is not drawn.

## Layout

One look for every site (Dec 3 2026): an island on the look's `--ground-island` in `--words-on-island`. From 1001px the first column, a row of short links, sits beside the brand block and every other column runs in one row under a rule, each under a small mono heading; below that the brand block is above them, and under 640px they run two across. The bottom bar runs under both. A site differs only by its rows and two look tokens: `--site-footer-watermark` (a picture, such as `url(/brand/wordmark.svg)`, whose shape is laid faint under the columns in the footer's ink; nothing by default) and `--site-footer-watermark-room` (the room kept for it, 40px by default); no site keeps a footer sheet of its own. Colours are theme role tokens; every rule is scoped under `.site-footer` so it outranks the Text part's own utilities.
