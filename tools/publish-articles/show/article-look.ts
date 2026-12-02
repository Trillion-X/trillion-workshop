// tools/publish-articles/show/article-look.ts
//
// PURPOSE
//   How an article reads: one column of about 70 characters (680 px), the title, its description and a line naming the
//   category, the date and the reading minutes, the picture a little wider than the words, headings sized above the words
//   with room before them, room between paragraphs, a quote set apart on a tinted card in larger words, lists, the short
//   version in a card and the sources in small type. The articles list uses the same column. The reference is a published
//   Substack article (Mobbin screen ead3cbe7-4562-452b-a96c-69c20066bae7): a left-aligned head, the description under the
//   title, a line of facts between two rules, then the words.
//
// NON-NEGOTIABLE INVARIANTS
//   1. Every colour, corner and type size is a Screen Look variable (--text-primary, --text-secondary, --text-muted,
//      --border-primary, --surface-2, --surface-3, --radius-3xl, --type-*), each with the value it has in the default look
//      as its fallback, so a site's look rows paint the article and no colour is decided here.
//   2. Every rule is scoped under .article-reading, so nothing outside an article or the articles list changes.
//   3. Nothing is wider than the screen: the picture is min(960 px, the screen less 32 px), centred on the column, and
//      every word may wrap (overflow-wrap: anywhere on the column).
//   4. Words keep the case they were written in, and the title is the first line of the head (the screen-look checker's
//      rules).
//   5. It is drawn by the View that uses it, in one <style> element, as the marketing page's PageShell draws its sheet.
//
// AI DIRECTIVE: You are forbidden from simplifying or removing this documentation.

// The title's size in the reading column, for the article and the list: the site's statement face (StatementText's
// display family and tracking), smaller than a landing page's statement and a little looser, so a long title stays a few
// readable lines.
export const ARTICLE_TITLE_STYLE = { fontSize: 'clamp(2.125rem, 4.6vw, 3.25rem)', lineHeight: 1.04 } as const;

export const ARTICLE_LOOK_CSS = `
  .article-reading-page { background: var(--surface-3, #ffffff); }
  .article-reading {
    color: var(--text-primary, #0f172a);
    margin: 0 auto;
    max-width: 680px;
    overflow-wrap: anywhere;
    padding: 40px 16px 72px;
  }
  .article-reading__head { display: grid; gap: 14px; }
  .article-reading__title { margin: 0; }
  .article-reading__dek {
    color: var(--text-secondary, rgba(15,23,42,.68));
    font-size: 1.125rem; line-height: 1.5; margin: 0;
  }
  .article-reading__meta {
    border-bottom: 1px solid var(--border-primary, rgba(15,23,42,.1));
    border-top: 1px solid var(--border-primary, rgba(15,23,42,.1));
    color: var(--text-muted, rgba(15,23,42,.55));
    display: flex; flex-wrap: wrap; font-size: .875rem; gap: 4px 8px; margin: 10px 0 0; padding: 12px 0;
  }
  .article-reading__figure {
    margin: 32px 0 0 50%;
    transform: translateX(-50%);
    width: min(960px, calc(100vw - 32px));
  }
  .article-reading__figure img {
    aspect-ratio: 16 / 9; border-radius: var(--radius-3xl, 16px); display: block; height: auto; object-fit: cover; width: 100%;
  }
  .article-reading__body { font-size: 1.0625rem; line-height: 1.7; margin-top: 32px; }
  .article-reading__body p { margin: 0 0 1.25em; }
  .article-reading__body h2 {
    font-size: var(--type-title-2-size, 1.5rem); font-weight: 700; letter-spacing: var(--type-title-2-tracking, -0.017em);
    line-height: var(--type-title-2-leading, 1.25); margin: 2em 0 .6em;
  }
  .article-reading__body h3 {
    font-size: var(--type-title-3-size, 1.125rem); font-weight: 650; line-height: var(--type-title-3-leading, 1.35); margin: 1.6em 0 .5em;
  }
  .article-reading__body > section:first-child > h2:first-child { margin-top: 0; }
  .article-reading__body ul, .article-reading__body ol { margin: 0 0 1.25em; padding-left: 1.4em; }
  .article-reading__body ul { list-style: disc; }
  .article-reading__body ol { list-style: decimal; }
  .article-reading__body li { margin: 0 0 .5em; padding-left: .2em; }
  .article-reading__body li::marker { color: var(--text-muted, rgba(15,23,42,.55)); }
  .article-reading__body strong { font-weight: 650; }
  .article-reading__body blockquote {
    background: var(--surface-2, #f7f7f7);
    border-radius: var(--radius-3xl, 16px);
    font-size: 1.125rem; line-height: 1.55; margin: 1.6em 0; padding: 20px 24px;
  }
  .article-reading__body blockquote p { margin: 0; }
  .article-reading__summary {
    background: var(--surface-2, #f7f7f7);
    border: 1px solid var(--border-primary, rgba(15,23,42,.1));
    border-radius: var(--radius-3xl, 16px);
    margin: 2.25em 0 0; padding: 20px 24px 4px;
  }
  .article-reading__body .article-reading__summary h2 { font-size: var(--type-title-3-size, 1.125rem); margin: 0 0 .6em; }
  .article-reading__sources { color: var(--text-secondary, rgba(15,23,42,.68)); font-size: .875rem; line-height: 1.6; margin-top: 2.5em; }
  .article-reading__body .article-reading__sources h2 { font-size: 1rem; margin: 0 0 .8em; }
  .article-reading__sources li { margin-bottom: .75em; }
  .article-reading__label { font-size: var(--type-title-3-size, 1.125rem); font-weight: 700; margin: 56px 0 16px; }
  .article-reading__course { display: grid; gap: 12px; margin-top: 56px; }
  .article-reading__course p { color: var(--text-secondary, rgba(15,23,42,.68)); margin: 0; }
  .article-reading__card-meta { color: var(--text-muted, rgba(15,23,42,.55)); font-size: .8125rem; margin: 0; }
  .article-reading__list-head { display: grid; gap: 12px; margin-bottom: 32px; }
  .article-reading__list-head p { color: var(--text-secondary, rgba(15,23,42,.68)); font-size: 1.125rem; line-height: 1.5; margin: 0; }
  @media (min-width: 768px) {
    .article-reading { padding: 64px 24px 96px; }
    .article-reading__dek { font-size: 1.25rem; }
    .article-reading__figure { margin-top: 40px; }
    .article-reading__body { font-size: 1.1875rem; margin-top: 48px; }
    .article-reading__body h2 { font-size: var(--type-title-1-size, 1.875rem); letter-spacing: var(--type-title-1-tracking, -0.02em); }
    .article-reading__body h3 { font-size: var(--type-title-2-size, 1.5rem); }
    .article-reading__body blockquote { font-size: 1.25rem; padding: 24px 28px; }
    .article-reading__list-head { margin-bottom: 40px; }
  }
`;
