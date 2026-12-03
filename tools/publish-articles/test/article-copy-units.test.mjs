import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const program = fileURLToPath(new URL('../do-work/units-of-an-article.py', import.meta.url));
const units = article => JSON.parse(execFileSync('python3', ['-I', program, JSON.stringify(article)])).units;

test('article voice rules can select the lede and CTA without replacing the article kind', () => {
  const checked = units({
    slug: 'example',
    title: 'Title',
    description: 'Description',
    course_cta: 'Join this course',
    sections: [{
      heading: 'Heading',
      paragraphs: [{ quote: 'Someone else' }, { text: 'Opening' }, { text: 'Detail' }, { items: ['List item'] }],
    }],
    short_version: [{ text: 'Summary' }],
    sources: [{ title: 'Source title', label: 'Source label', excerpt: 'Source quotation' }],
  });
  assert.deepEqual(checked.map(unit => unit.field), [
    'title', 'description', 'cta', 'heading', 'lede', 'body', 'list_item', 'summary', 'source_label', 'source_title',
  ]);
  assert.equal(checked.find(unit => unit.text === 'Opening').id, 'example|sections[0].paragraphs[1]');
  assert.ok(checked.every(unit => unit.kind === 'article'));
});

test('markdown fallback preserves heading and lede distinctions and excludes quotations', () => {
  assert.deepEqual(units({ body_markdown: '## Heading\n\n> Someone else\n\nOpening\n\nDetail' })
    .map(({ field, text }) => [field, text]), [
    ['heading', 'Heading'], ['lede', 'Opening'], ['body', 'Detail'],
  ]);
});
