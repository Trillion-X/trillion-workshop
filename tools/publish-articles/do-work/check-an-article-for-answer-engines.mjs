// tools/publish-articles/do-work/check-an-article-for-answer-engines.mjs
//
// PURPOSE
//   Before an article is published, read it the way a search or answer engine reads the served page: draw the article's
//   own fields as plain HTML (its search title from the owner's template, its description, one H1, each section's heading
//   and paragraphs, the short version as a list, the sources as links) and run the owner's chosen check rows over it with
//   the ai-readiness audit (tools/ai-readiness, the same engine tool:check-a-page-for-search-and-answer-engines runs on
//   the live page). Every chosen check must pass; one that fails exits 1, so the workflow stops before publish.
//
// USE
//   node check-an-article-for-answer-engines.mjs ARTICLE_JSON CHECKS_ROW_JSON BRAND_NAME ORIGIN
//   ARTICLE_JSON: the write step's article ({slug, title, description, sections[{heading, paragraphs[{text}]}] or body_markdown,
//   short_version[{text}], sources[{title, href}], course_slug}). CHECKS_ROW_JSON: the owner's row of checks:
//   { check_ids: [ids of the shipped ai-readiness check rows], extra_checks: [check rows in the same shape],
//     title_template: "{title} | {brand}", title_max_characters, description_min_characters, description_max_characters }.
//   BRAND_NAME: the site's brand name (its look row). ORIGIN: the site's address.
//   Prints {"passed", "failed": [{id, says, fix}], "advisory": [{id, says, fix}] (misses of the row's advisory_ids), "ran": [ids], "search_title", "words"}.
//
// NON-NEGOTIABLE INVARIANTS
//   1. No check, threshold or word list lives here: the check rows are the ai-readiness DATA and the owner's row.
//   2. The HTML holds only the article's own words, so what passes here is what the live page serves.
//   3. A check the audit could not run (it needs robots.txt or links resolved) is reported in not_checked, never a pass.
//   4. An article stored as body_markdown with no sections is drawn from the sections articles.ts toSections makes of it, the
//      same function the read the live page draws from uses (readArticle), and a section with no heading draws no h2, as
//      show/Article.tsx draws it; the body is never empty because the words are in markdown (Dec 9 2026: an article kept as
//      markdown failed has-faq and answer-in-first-60-words on an empty body).
import shipped from '../../ai-readiness/read-data/ai-readiness-checks.json' with { type: 'json' };
import { auditServedHtml } from '../../ai-readiness/do-work/audit-served-html.mjs';
import { toSections } from './articles.ts';

const [, , articleText, rowText, brand, origin] = process.argv;
const article = JSON.parse(articleText);
const row = JSON.parse(rowText);
const escape = text => String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

const searchTitle = String(row.title_template ?? '{title}').replace('{title}', article.title ?? '').replace('{brand}', brand ?? '');
const faults = [];
if (row.title_max_characters && searchTitle.length > row.title_max_characters) faults.push({ id: 'search-title-length', says: `The search title "${searchTitle}" is ${searchTitle.length} characters, over ${row.title_max_characters}`, fix: 'Shorten the article title.' });
const description = String(article.description ?? '');
if (row.description_min_characters && description.length < row.description_min_characters) faults.push({ id: 'meta-description-length', says: `The description is ${description.length} characters, under ${row.description_min_characters}`, fix: 'Lengthen the description.' });
if (row.description_max_characters && description.length > row.description_max_characters) faults.push({ id: 'meta-description-length', says: `The description is ${description.length} characters, over ${row.description_max_characters}`, fix: 'Shorten the description.' });

// A paragraph is words ({text}), a list ({items}) or a quote ({quote}), as the live page draws them (articles.ts Paragraph): each is drawn
// as its own words here, never as an object's name.
const paragraphHtml = p => (typeof p === 'string' ? `<p>${escape(p)}</p>`
  : Array.isArray(p?.items) ? `<ul>${p.items.map(item => `<li>${escape(item)}</li>`).join('')}</ul>`
    : typeof p?.quote === 'string' ? `<blockquote><p>${escape(p.quote)}</p></blockquote>` : `<p>${escape(p?.text ?? '')}</p>`);
const drawn = Array.isArray(article.sections) && article.sections.length ? article.sections : toSections(String(article.body_markdown ?? ''));
const sections = drawn.map(s => `${s.heading ? `<h2>${escape(s.heading)}</h2>` : ''}${(s.paragraphs ?? []).map(paragraphHtml).join('')}`).join('');
const short = (article.short_version ?? []).length ? `<h2>The short version</h2><ul>${article.short_version.map(l => `<li>${escape(l.text ?? l)}</li>`).join('')}</ul>` : '';
const sources = (article.sources ?? []).length ? `<h2>Sources</h2><ul>${article.sources.map(s => `<li><a href="${escape(s.href)}">${escape(s.title)}</a></li>`).join('')}</ul>` : '';
const course = article.course_slug ? `<p><a href="${escape(origin)}/courses/${escape(article.course_slug)}">${escape(article.course_title ?? article.course_slug)}</a></p>` : '';
const html = `<!doctype html><html lang="en"><head><title>${escape(searchTitle)}</title><meta name="description" content="${escape(description)}">`
  + `<link rel="canonical" href="${escape(origin)}/articles/${escape(article.slug)}"></head><body><main><h1>${escape(article.title)}</h1>`
  + `${sections}${short}${sources}${course}</main></body></html>`;

// advisory_ids are checks the owner wants read, never obeyed as refusals (the owner's correction of Dec 4 2026: the sentences that force a page to say
// who it is for or to carry an "as of" date sound robotic): they run, and a miss is reported in `advisory`, not in `failed`.
const advisoryIds = new Set(row.advisory_ids ?? []);
const wanted = new Set([...(row.check_ids ?? []), ...advisoryIds]);
const advisory = [];
const checks = [...shipped.checks.filter(c => wanted.has(c.id)), ...(row.extra_checks ?? [])];
const missingIds = [...wanted].filter(id => !shipped.checks.some(c => c.id === id));
for (const id of missingIds) faults.push({ id, says: 'The owner names a check the ai-readiness rows do not have', fix: 'Fix the check row.' });
const audit = await auditServedHtml({ html, pageUrl: `${origin}/articles/${article.slug}`, checks });
const results = audit.results ?? [];
for (const r of results) if (r.status === 'fail') (advisoryIds.has(r.id) ? advisory : faults).push({ id: r.id, says: r.says, fix: r.fix });
const words = String(html.replace(/<[^>]+>/g, ' ')).split(/\s+/).filter(Boolean).length;
const out = { passed: faults.length === 0, failed: faults, advisory, ran: checks.map(c => c.id), not_checked: audit.not_checked ?? [], search_title: searchTitle, words };
console.log(JSON.stringify(out));
process.exitCode = out.passed ? 0 : 1;
